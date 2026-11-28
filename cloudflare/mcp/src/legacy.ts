// CadServer: the same server on the `@cloudflare/containers` Container class, which only supports Cloudflare's
// `default` scheduling policy (deprecated in Nov 2026). Kept as a fallback: wrangler.default-policy.jsonc deploys it.
// The production configuration (wrangler.jsonc) uses CadHost (src/host.ts) on the `durable_object` policy.

import { Container } from '@cloudflare/containers';
import { classifyRequest, Gate, refreshCopies, storedCopies } from './gate';
import { handlePersist, PERSIST_HOST } from './persist';
import { forServer, idleMinutes, serverEnv, unavailable, type ServerState } from './settings';
import type { Env } from './index';

const PORT = 8080;
// Restoring the data folder from R2 and starting Python with the CAD kernel takes longer than the class's default
// 20 s port wait.
const START_WAIT_MS = 180_000;

export class CadServer extends Container<Env> {
  defaultPort = PORT;
  sleepAfter = '20m';
  enableInternet = true; // Google sign-in, AI apps' client metadata documents, sign-in providers
  pingEndpoint = 'localhost/healthz';
  private readonly gate: Gate;
  /** The server answered since its container started: requests during a start wait for that start. */
  private serving = false;

  constructor(ctx: ConstructorParameters<typeof Container>[0], env: Env) {
    super(ctx, env);
    this.envVars = serverEnv(env as unknown as Record<string, unknown>);
    const minutes = idleMinutes(env as unknown as Record<string, unknown>);
    this.sleepAfter = `${minutes}m`;
    this.gate = new Gate({
      running: () => Boolean(this.ctx.container?.running) && this.serving,
      forward: (request) => this.containerFetch(request, PORT),
      stop: async () => { this.serving = false; await this.stop(); },
      waitUntil: (p) => this.ctx.waitUntil(p),
      busy: async () => {
        const r = await this.containerFetch('http://container/healthz', PORT);
        const body = (await r.json()) as { busy?: number };
        return !r.ok || typeof body.busy !== 'number' || body.busy > 0;
      },
    }, { idleMs: minutes * 60_000, copies: this.copies() });
  }

  /** The visitors' copies (src/gate.ts), for this deploy's version. */
  private copies() {
    const kv = this.ctx.storage.kv as unknown as { get(k: string): unknown; put(k: string, v: unknown): void };
    return storedCopies(kv, String((this.env as unknown as Record<string, unknown>).OPENSKETCH_VERSION ?? ''));
  }

  override async fetch(request: Request): Promise<Response> {
    const kind = classifyRequest(request);
    return this.gate.handle(request, kind, async () => {
      try {
        await this.startAndWaitForPorts({ ports: PORT, cancellationOptions: { portReadyTimeoutMS: START_WAIT_MS } });
        this.serving = true;
        const origin = new URL(request.url).origin;
        this.ctx.waitUntil(refreshCopies((path) => this.containerFetch(forServer(new Request(origin + path, { headers: { accept: 'text/html,*/*' } })), PORT), this.copies())
          .catch((e) => console.error('KEVOS CAD: the public pages were not copied', e)));
        return null;
      } catch (e) {
        console.error('KEVOS CAD did not start', e);
        return unavailable('the server did not start; its log is in the Worker logs');
      }
    });
  }

  /** The library's own idle timer: it stops nothing while the gate still counts work (a long MCP answer). */
  override async onActivityExpired(): Promise<void> {
    if (!this.gate.idle() || !(await this.gate.idleCheck())) this.renewActivityTimeout();
  }

  /** Stops a running server (SIGTERM: it copies its last changes to R2 first) and starts nothing. */
  async pause(): Promise<boolean> {
    this.serving = false;
    if (!this.ctx.container?.running) return false;
    await this.stop();
    return true;
  }

  /** Whether the server runs (read only; this class keeps no start count). */
  async serverState(): Promise<ServerState> {
    return {
      running: Boolean(this.ctx.container?.running), starts: null, lastWorkAt: this.gate.lastWorkAt,
      workInFlight: this.gate.workInFlight, heldPolls: this.gate.heldCount,
    };
  }

  override onStop({ exitCode, reason }: { exitCode: number; reason: string }) {
    this.serving = false;
    // exit code 2: the supervisor refused to start without its data in R2 (opensketch/persist.py)
    console.log('KEVOS CAD stopped', { exitCode, reason });
  }
}

CadServer.outboundByHost = {
  [PERSIST_HOST]: (request: Request, env: Env) => handlePersist(request, env.DATA),
};

