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
  private exited: Promise<void> | null = null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (msg: string, data?: unknown) => void;

  constructor(private readonly c: ContainerLike, private readonly o: LifecycleOptions) {
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((m, d) => console.log(m, d ?? ''));
  }

  get running(): boolean { return this.c.running; }

  /** After the Durable Object was made again while its server runs: route the data store and watch it again. */
  async adopt(): Promise<void> {
    if (!this.c.running) return;
    await this.o.intercept();
    await this.c.setInactivityTimeout(this.o.inactivityMs);
    this.watch();
  }

  /** Starts the server (once, however many requests ask at the same time) and waits until it answers. */
  start(): Promise<void> {
    if (!this.starting) {
      this.starting = (async () => {
        if (!this.c.running) {
          await this.o.intercept();
          this.c.start({ image: this.o.image, instance: { ...this.o.instance }, enableInternet: true, env: this.o.env() });
          this.watch();
          await this.c.setInactivityTimeout(this.o.inactivityMs);
          await this.o.onStarted?.();
        }
        await this.ready();
      })().finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  private watch(): void {
    this.exited = this.c.monitor().then(
      () => this.log('JOGIN CAD stopped', { exitCode: 0 }),
      (e: { exitCode?: number }) => this.log('JOGIN CAD stopped', { exitCode: e?.exitCode ?? null, error: String(e) }),
    );
  }

  /** The exit of the running server (for the Durable Object's waitUntil). */
  get exit(): Promise<void> | null { return this.exited; }

  private async ready(): Promise<void> {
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
    if (!this.c.running) return;
    this.c.signal(SIGTERM);
    const done = this.exited ?? this.c.monitor().catch(() => {});
    await Promise.race([done, this.sleep(this.o.stopGraceMs)]);
    if (this.c.running) await this.c.destroy(new Error('did not stop within the grace time after SIGTERM'));
  }
}
