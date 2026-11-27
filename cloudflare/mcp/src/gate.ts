// The on-demand gate in front of JOGIN CAD's server (the Container).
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
//   (no work request in flight, none finished in that time) the next poll or heartbeat stops the server (SIGTERM: it
//   copies its last changes to R2 first). Polls cut off by the stop are answered 204 here.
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
}

export interface GateOptions {
  idleMs: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export class Gate {
  private lastWork: number;
  private working = 0;
  private stopping: Promise<void> | null = null;
  private readonly held = new Set<() => void>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(private readonly server: Server, private readonly opts: GateOptions) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.lastWork = this.now();
  }

  get heldCount(): number { return this.held.size; }
  get workInFlight(): number { return this.working; }

  /** True when the server has had no work for idleMs and none is in flight. */
  idle(): boolean {
    return this.working === 0 && this.now() - this.lastWork >= this.opts.idleMs;
  }

  async handle(request: Request, kind: Kind, start: () => Promise<Response | null>): Promise<Response> {
    if (kind === 'work') return this.work(request, start);
    if (this.server.running() && !this.stopping && this.idle()) this.beginStop();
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
        console.error('JOGIN CAD: the idle server did not stop', e);
      } finally {
        this.stopping = null;
      }
    })();
    this.stopping = p;
    this.server.waitUntil(p);
  }

  private async work(request: Request, start: () => Promise<Response | null>): Promise<Response> {
    this.working++;
    this.lastWork = this.now();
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
