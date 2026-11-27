// msp: the Cloudflare Worker in front of JOGIN CAD's server (https://msp.kevinjogincom.workers.dev).
//
// The server (the Python app in this repository: MCP over Streamable HTTP with OAuth 2.1, the pages, the SOLIDWORKS
// computers' link) needs an OpenCascade CAD kernel, worker processes and files on disk, so it runs unchanged as a
// Cloudflare Container built from the repository's Dockerfile. This Worker hands every request to the one instance,
// through its Durable Object, and gives the container its data store on R2 (src/persist.ts).
//
// One instance only ("main"): the server keeps live sessions with the computers in memory and is the only writer of
// its data. On demand (src/gate.ts): the Durable Object answers the computers' long polls and heartbeats itself while
// the server sleeps, starts it for real work, and stops it after CAD_IDLE_MINUTES (default 20) without work.

import { Container, ContainerProxy, getContainer } from '@cloudflare/containers';
import { handlePersist, PERSIST_HOST } from './persist';
import { handleDownload } from './downloads';
import { classify, Gate } from './gate';
import { guardSetup } from './setup';
import { forServer, idleMinutes, isPaused, PAUSED_DETAIL, serverEnv, unavailable, WORKER_HEALTH } from './settings';

export { ContainerProxy }; // outbound interception (the data store) needs it exported

export interface Env {
  CAD: DurableObjectNamespace<CadServer>;
  DATA: R2Bucket;
  OPENSKETCH_PUBLIC_URL?: string;
  OPENSKETCH_MCP_URL?: string;
  OPENSKETCH_REDIRECT_HOSTS?: string;
  OPENSKETCH_ALIAS_HOSTS?: string;
  OPENSKETCH_ACCESS_CODE?: string;
  OPENSKETCH_INSTALLER_URL?: string;
  OPENSKETCH_VERSION?: string;
  JOGIN_DOWNLOADS_URL?: string;
  /** "1": paused for maintenance (settings.ts isPaused). A secret, so it changes without a new image. */
  CAD_PAUSED?: string;
  /** Minutes without work before the server is stopped (default 20). */
  CAD_IDLE_MINUTES?: string;
  /** A one-time key for setting up a fresh store (src/setup.ts). Delete it once the owner account exists. */
  SETUP_KEY?: string;
}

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

  constructor(ctx: ConstructorParameters<typeof Container>[0], env: Env) {
    super(ctx, env);
    this.envVars = serverEnv(env as unknown as Record<string, unknown>);
    const minutes = idleMinutes(env as unknown as Record<string, unknown>);
    this.sleepAfter = `${minutes}m`;
    this.gate = new Gate({
      running: () => Boolean(this.ctx.container?.running),
      forward: (request) => this.containerFetch(request, PORT),
      stop: () => this.stop(),
      waitUntil: (p) => this.ctx.waitUntil(p),
    }, { idleMs: minutes * 60_000 });
  }

  override async fetch(request: Request): Promise<Response> {
    const kind = classify(request.method, new URL(request.url).pathname);
    return this.gate.handle(request, kind, async () => {
      try {
        await this.startAndWaitForPorts({ ports: PORT, cancellationOptions: { portReadyTimeoutMS: START_WAIT_MS } });
        return null;
      } catch (e) {
        console.error('JOGIN CAD did not start', e);
        return unavailable('the server did not start; its log is in the Worker logs');
      }
    });
  }

  /** The library's own idle timer: it stops nothing while the gate still counts work (a long MCP answer). */
  override async onActivityExpired(): Promise<void> {
    if (!this.gate.idle()) {
      this.renewActivityTimeout();
      return;
    }
    await super.onActivityExpired();
  }

  /** Stops a running server (SIGTERM: it copies its last changes to R2 first) and starts nothing. */
  async pause(): Promise<boolean> {
    if (!this.ctx.container?.running) return false;
    await this.stop();
    return true;
  }

  override onStop({ exitCode, reason }: { exitCode: number; reason: string }) {
    // exit code 2: the supervisor refused to start without its data in R2 (opensketch/persist.py)
    console.log('JOGIN CAD stopped', { exitCode, reason });
  }
}

CadServer.outboundByHost = {
  [PERSIST_HOST]: (request: Request, env: Env) => handlePersist(request, env.DATA),
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === WORKER_HEALTH) {
      return Response.json({ ok: true, worker: 'msp', version: env.OPENSKETCH_VERSION ?? 'dev', paused: isPaused(env) },
        { headers: { 'cache-control': 'no-store' } });
    }
    const download = await handleDownload(request, env.DATA);
    if (download) return download;
    if (isPaused(env)) {
      try {
        if (await getContainer(env.CAD, 'main').pause()) console.log('JOGIN CAD paused: the server was stopped');
      } catch (e) {
        console.error('msp could not stop the container', e);
      }
      return unavailable(PAUSED_DETAIL);
    }
    const setup = await guardSetup(request, env.SETUP_KEY);
    if (setup.refuse) return setup.refuse;
    try {
      const r = await getContainer(env.CAD, 'main').fetch(forServer(request));
      if (!setup.setCookie) return r;
      const out = new Response(r.body, r);
      out.headers.append('set-cookie', setup.setCookie);
      return out;
    } catch (e) {
      console.error('msp could not reach the container', e);
      return unavailable('the container could not be reached');
    }
  },
} satisfies ExportedHandler<Env>;
