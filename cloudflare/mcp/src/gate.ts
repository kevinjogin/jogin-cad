// The on-demand gate in front of KEVOS CAD's server (the Container).
//
// The computers keep one long poll open all the time (the Companion's GET /v2/device/next, the add-in's direct-link GET
// /mcp/sw/next, each held 25 s) and post a heartbeat every minute (POST /v2/device/status). Forwarded to the server,
// they would keep the container running around the clock: the library counts every request in flight as activity.
// The gate answers them itself while the server sleeps, so a computer stays "connected" at no container cost, and it
// starts the server only for real work: an AI app's MCP call, a page, a sign-in, a pairing, a computer's hello.
//
// - Server asleep: a poll is held here up to its wait (25 s at most) and answered 204 "nothing to do", exactly what
//   the server answers when it has no command; a heartbeat is answered 200 {}. Nothing else is decided here: no
//   command can exist while the server sleeps, because commands are made by the server.
// - Work arrives: the server starts; held polls are answered 204 at once, so each computer polls again right away,
//   reaches the new server, is told its session ended ("restarted", 409) and says hello again within about a second.
//   The server's wake grace (OPENSKETCH_WAKE_GRACE) lets the first tool call wait for that.
// - Server running: polls and heartbeats go through, but they do not count as activity. After `idleMs` without work
//   (no work request in flight, none finished in that time) the next poll, heartbeat or idle check (an alarm) asks the
//   server whether a CAD command is still running on a computer (`busy`); only when none is, it stops the server
//   (SIGTERM: it copies its last changes to R2 first). Polls cut off by the stop are answered 204 here.
// - The time of the last work is kept with `save` and read back with `load` (the Durable Object's storage), so an
//   evicted and re-created Durable Object does not count the idle time again from zero.
//
// Kept free of the Workers runtime so the tests run on Node (test/gate.test.ts).

export type Kind = 'poll' | 'heartbeat' | 'work';

/** Paths the computers call all the time. Everything else is work. */
const POLLS = new Set(['/v2/device/next', '/mcp/sw/next']);
const HEARTBEATS = new Set(['/v2/device/status']);
export const MAX_WAIT_S = 25;
/** Polls held at once while the server sleeps (more answer 204 at once and come back in a second). */
export const MAX_HELD = 500;

export function classify(method: string, pathname: string): Kind {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (method === 'GET' && POLLS.has(path)) return 'poll';
  if (method === 'POST' && HEARTBEATS.has(path)) return 'heartbeat';
  return 'work';
}

/** The server's own answer to a poll with nothing to do (opensketch/devicebridge.py device_next, swbridge.py). */
export function nothingToDo(now: number): Response {
  return new Response(null, {
    status: 204,
    headers: { 'cache-control': 'no-store', 'kevos-server-time': new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z') },
  });
}

/** A heartbeat taken while the server sleeps. The Companion only acts on a 409 here (CompanionEngine.PostStatus). */
export function heartbeatTaken(now: number): Response {
  return new Response('{}', {
    status: 200,
    headers: {
      'content-type': 'application/json', 'cache-control': 'no-store',
      'kevos-server-time': new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    },
  });
}

export interface Server {
  running(): boolean;
  forward(request: Request): Promise<Response>;
  /** Stops the server with SIGTERM. */
  stop(): Promise<void>;
  /** Keeps a promise alive after the response (the Durable Object's waitUntil). */
  waitUntil(p: Promise<unknown>): void;
  /** True while a CAD command still runs on a computer (the server's /healthz `busy`). Unknown counts as busy. */
  busy?(): Promise<boolean>;
}

export interface GateOptions {
  idleMs: number;
  now?: () => number;
  /** The last work's time kept across Durable Object evictions. */
  load?: () => number | undefined;
  save?: (t: number) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export class Gate {
  private lastWork: number;
  private working = 0;
  private stopping: Promise<void> | null = null;
  private checking = false;
  private savedAt = 0;
  private readonly held = new Set<() => void>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(private readonly server: Server, private readonly opts: GateOptions) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    const kept = opts.load?.();
    this.lastWork = typeof kept === 'number' && Number.isFinite(kept) ? kept : this.now();
  }

  get heldCount(): number { return this.held.size; }
  get workInFlight(): number { return this.working; }

  /** True when the server has had no work for idleMs and none is in flight. */
  idle(): boolean {
    return this.working === 0 && this.now() - this.lastWork >= this.opts.idleMs;
  }

  /** The time of the last work (for tests and the alarm). */
  get lastWorkAt(): number { return this.lastWork; }

  private touch(): void {
    this.lastWork = this.now();
    // kept at most every 30 s (and always at the end of work, done())
    if (this.opts.save && this.lastWork - this.savedAt >= 30_000) this.persist();
  }

  private persist(): void {
    this.savedAt = this.lastWork;
    try { this.opts.save?.(this.lastWork); } catch (e) { console.error('KEVOS CAD: could not keep the last work time', e); }
  }

  /**
   * Stops the server when it is idle and no CAD command runs (called by polls, heartbeats and the alarm). Returns
   * true when it began a stop. The busy check runs beside the request: polls keep going through meanwhile.
   */
  async idleCheck(): Promise<boolean> {
    if (!this.server.running() || this.stopping || this.checking || !this.idle()) return false;
    this.checking = true;
    try {
      let busy = true;
      try { busy = this.server.busy ? await this.server.busy() : false; } catch { busy = true; }
      if (busy) {
        // a command still runs on a computer: count from now, so the next check comes a full idle time later
        this.touch();
        this.persist();
        return false;
      }
      if (!this.idle() || this.stopping) return false;  // work arrived while asking
      this.beginStop();
      return true;
    } finally {
      this.checking = false;
    }
  }

  async handle(request: Request, kind: Kind, start: () => Promise<Response | null>): Promise<Response> {
    if (kind === 'work') return this.work(request, start);
    if (this.server.running() && !this.stopping && this.idle() && !this.checking) this.server.waitUntil(this.idleCheck());
    if (!this.server.running() || this.stopping) return kind === 'poll' ? this.hold(request) : heartbeatTaken(this.now());
    try {
      const r = await this.server.forward(request);
      // the server went away under the poll (stopped, restarted): nothing to do here, poll again
      if (r.status >= 500 && (!this.server.running() || this.stopping)) return this.quiet(kind);
      return r;
    } catch {
      return this.quiet(kind);
    }
  }

  private quiet(kind: Kind): Response {
    return kind === 'poll' ? nothingToDo(this.now()) : heartbeatTaken(this.now());
  }

  private beginStop(): void {
    const p = (async () => {
      try {
        await this.server.stop();
      } catch (e) {
        console.error('KEVOS CAD: the idle server did not stop', e);
      } finally {
        this.stopping = null;
      }
    })();
    this.stopping = p;
    this.server.waitUntil(p);
  }

  private async work(request: Request, start: () => Promise<Response | null>): Promise<Response> {
    this.working++;
    this.touch();
    let passed = false;
    try {
      if (this.stopping) await this.stopping;
      if (!this.server.running()) {
        const failed = await start();
        if (failed) return failed;
      }
      this.releaseHeld();
      const r = await this.server.forward(request);
      if (!r.body) return r;
      // count the work as running until its body has gone out (an MCP answer is an event stream that can last
      // minutes while SOLIDWORKS works)
      const { readable, writable } = new TransformStream();
      passed = true;
      this.server.waitUntil(r.body.pipeTo(writable).catch(() => {}).finally(() => this.done()));
      return new Response(readable, r);
    } finally {
      if (!passed) this.done();
    }
  }

  private done(): void {
    this.working = Math.max(0, this.working - 1);
    this.lastWork = this.now();
    this.persist();
  }

  /** Answers every held poll at once (the server has just started: the computers should reach it now). */
  releaseHeld(): void {
    for (const answer of [...this.held]) answer();
  }

  private hold(request: Request): Promise<Response> {
    if (this.held.size >= MAX_HELD) return Promise.resolve(nothingToDo(this.now()));
    const asked = Number(new URL(request.url).searchParams.get('wait') ?? MAX_WAIT_S);
    const waitS = Number.isFinite(asked) ? Math.min(Math.max(asked, 0), MAX_WAIT_S) : MAX_WAIT_S;
    return new Promise((resolve) => {
      let timer: unknown = null;
      const answer = () => {
        if (!this.held.delete(answer)) return;
        if (timer !== null) this.clearTimer(timer);
        resolve(nothingToDo(this.now()));
      };
      this.held.add(answer);
      timer = this.setTimer(answer, waitS * 1000);
      request.signal?.addEventListener?.('abort', answer);
    });
  }
}
