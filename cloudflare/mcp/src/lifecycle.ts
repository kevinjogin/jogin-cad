// Start, readiness, busy check and stop of the server's Container, on Cloudflare's Durable Object Container API
// (`ctx.container`, the `durable_object` scheduling policy). Kept apart from the Durable Object (src/host.ts) so the
// tests drive it with a stand-in container on Node (test/lifecycle.test.ts).

/** The part of `ctx.container` used here. */
export interface ContainerLike {
  readonly running: boolean;
  start(options: {
    image: string;
    instance: { vcpu: number; memoryMib: number; diskMb: number };
    enableInternet: boolean;
    env: Record<string, string>;
  }): void;
  monitor(): Promise<void>;
  signal(signo: number): void;
  destroy(error?: unknown): Promise<void>;
  setInactivityTimeout(ms: number): Promise<void>;
  getTcpPort(port: number): { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
}

export interface LifecycleOptions {
  image: string;
  instance: { vcpu: number; memoryMib: number; diskMb: number };
  env: () => Record<string, string>;
  port: number;
  /** Routes the server's data store (R2) before the server runs: it restores its data first thing. */
  intercept: () => Promise<void>;
  /** Cloudflare stops the instance this long after the Durable Object goes quiet (a safety net). */
  inactivityMs: number;
  startWaitMs: number;
  stopGraceMs: number;
  /** Called once the server was started (the host sets its alarm). */
  onStarted?: () => Promise<void>;
  log?: (msg: string, data?: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const SIGTERM = 15;

export class ContainerLifecycle {
  private starting: Promise<void> | null = null;
  private startingSince = 0;
  private exited: Promise<void> | null = null;
  /** The running container's exit is watched (and its data store routed) by this object. */
  private watched = false;
  /** The server answered /healthz since its container started (or it was taken over running). */
  private serving = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (msg: string, data?: unknown) => void;

  constructor(private readonly c: ContainerLike, private readonly o: LifecycleOptions) {
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((m, d) => console.log(m, d ?? ''));
  }

  /** The container process exists (it may still be starting). */
  get running(): boolean { return this.c.running; }

  /** The server answers: only then are requests forwarded. A container that runs but does not listen yet is not
   * ready, so requests that arrive during a start wait for the same start instead of failing (found by the
   * end-to-end test: 16 requests at once on a cold server). */
  get ready(): boolean { return this.c.running && this.serving; }

  /** After the Durable Object was made again while its server runs: route the data store and watch it again. */
  async adopt(): Promise<void> {
    if (!this.c.running) return;
    await this.takeOver();
    this.serving = true;  // it was serving before the Durable Object was made again
  }

  /** A container this object did not start (made again, or a deploy while it ran): route its data store, set the
   * inactivity timeout and watch its exit, once. */
  private async takeOver(): Promise<void> {
    if (this.watched) return;
    await this.o.intercept();
    await this.c.setInactivityTimeout(this.o.inactivityMs);
    this.watch();
  }

  /** A running container not known to answer, with no start under way: one /healthz, and it counts as serving if it
   * answers (so the idle check sees it). */
  async recheck(): Promise<void> {
    if (!this.c.running || this.serving || this.starting) return;
    try {
      const r = await this.c.getTcpPort(this.o.port).fetch('http://container/healthz', { signal: AbortSignal.timeout(5_000) });
      if (r.ok && this.c.running) this.serving = true;
    } catch {
      // not answering: the next alarm asks again; Cloudflare's inactivity timeout is the last resort
    }
  }

  /** Starts the server (once, however many requests ask at the same time) and waits until it answers. */
  start(): Promise<void> {
    // a start that outlived its own time limit never finished (its request went away): begin again
    if (this.starting && this.now() - this.startingSince > this.o.startWaitMs + 30_000) this.starting = null;
    if (!this.starting) {
      this.startingSince = this.now();
      let p: Promise<void> | null = null;
      p = (async () => {
        if (!this.c.running) {
          this.serving = false;
          await this.o.intercept();
          this.c.start({ image: this.o.image, instance: { ...this.o.instance }, enableInternet: true, env: this.o.env() });
          this.watch();
          await this.c.setInactivityTimeout(this.o.inactivityMs);
          await this.o.onStarted?.();
        } else {
          // already running but not known to answer (staging, 28 Nov 2026: a deploy came while it ran): taken over,
          // not started; whether it is the current deploy's is the host's question (src/host.ts)
          await this.takeOver();
        }
        await this.waitUntilAnswering();
        this.serving = true;
      })().finally(() => { if (this.starting === p) this.starting = null; });
      this.starting = p;
    }
    return this.starting;
  }

  private watch(): void {
    this.watched = true;
    this.exited = this.c.monitor().then(
      () => { this.serving = false; this.watched = false; this.log('KEVOS CAD stopped', { exitCode: 0 }); },
      (e: { exitCode?: number }) => {
        this.serving = false;
        this.watched = false;
        this.log('KEVOS CAD stopped', { exitCode: e?.exitCode ?? null, error: String(e) });
      },
    );
  }

  /** The exit of the running server (for the Durable Object's waitUntil). */
  get exit(): Promise<void> | null { return this.exited; }

  private async waitUntilAnswering(): Promise<void> {
    const until = this.now() + this.o.startWaitMs;
    while (this.now() < until) {
      if (!this.c.running) throw new Error('the server exited while starting');
      try {
        const r = await this.c.getTcpPort(this.o.port).fetch('http://container/healthz', { signal: AbortSignal.timeout(5_000) });
        if (r.ok) return;
      } catch {
        // not listening yet
      }
      await this.sleep(500);
    }
    throw new Error(`the server did not answer within ${this.o.startWaitMs / 1000} s`);
  }

  forward(request: Request): Promise<Response> {
    const url = new URL(request.url);
    url.protocol = 'http:';
    return this.c.getTcpPort(this.o.port).fetch(new Request(url.toString(), request));
  }

  /** The version the running server itself reports (/healthz), or null when it does not answer. */
  async version(): Promise<string | null> {
    try {
      const r = await this.c.getTcpPort(this.o.port).fetch('http://container/healthz', { signal: AbortSignal.timeout(5_000) });
      if (!r.ok) return null;
      const body = (await r.json()) as { version?: unknown };
      return typeof body.version === 'string' ? body.version : null;
    } catch {
      return null;
    }
  }

  /** True while a CAD command still runs on a computer (the server's /healthz `busy`); unknown counts as busy. */
  async busy(): Promise<boolean> {
    try {
      const r = await this.c.getTcpPort(this.o.port).fetch('http://container/healthz', { signal: AbortSignal.timeout(5_000) });
      if (!r.ok) return true;
      const body = (await r.json()) as { busy?: unknown };
      return typeof body.busy !== 'number' || body.busy > 0;
    } catch {
      return true;
    }
  }

  /** SIGTERM (the server copies its last changes to R2 and exits); destroyed if it is still there after the grace. */
  async stop(): Promise<void> {
    this.serving = false;
    if (!this.c.running) return;
    this.c.signal(SIGTERM);
    const done = this.exited ?? this.c.monitor().catch(() => {});
    await Promise.race([done, this.sleep(this.o.stopGraceMs)]);
    if (this.c.running) await this.c.destroy(new Error('did not stop within the grace time after SIGTERM'));
  }
}
