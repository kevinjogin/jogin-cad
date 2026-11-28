// kevos-cad: the Cloudflare Worker in front of KEVOS CAD's server (https://kevos.com).
//
// The server (the Python app in this repository: MCP over Streamable HTTP with OAuth 2.1, the pages, the SOLIDWORKS
// computers' link) needs an OpenCascade CAD kernel, worker processes and files on disk, so it runs unchanged as a
// Cloudflare Container built from the repository's Dockerfile. This Worker hands every request to the one instance,
// through its Durable Object, and gives the container its data store on R2 (src/persist.ts).
//
// One instance only ("main"): the server keeps live sessions with the computers in memory and is the only writer of
// its data. On demand (src/gate.ts): the Durable Object answers the computers' long polls and heartbeats itself while
// the server sleeps, starts it for real work, and stops it after CAD_IDLE_MINUTES (default 20) without work and with no
// CAD command running.
//
// Two hosts for the Container, one per Cloudflare scheduling policy (the policy cannot change after the first deploy):
// CadHost (src/host.ts, `durable_object`, wrangler.jsonc) and CadServer (src/legacy.ts, `default`, deprecated,
// wrangler.default-policy.jsonc). Both use the same gate, settings and data store.

import { ContainerProxy } from '@cloudflare/containers';
import { handleDownload } from './downloads';
import { guardSetup } from './setup';
import { forServer, isPaused, PAUSED_DETAIL, unavailable, WORKER_HEALTH, workerName, type ServerState } from './settings';
import type { CadHost } from './host';
import type { CadServer } from './legacy';

export { CadHost, PersistProxy } from './host';
export { CadServer } from './legacy';
export { ContainerProxy }; // the legacy class's outbound interception needs it exported

export interface Env {
  CAD: DurableObjectNamespace<CadHost | CadServer>;
  DATA: R2Bucket;
  OPENSKETCH_PUBLIC_URL?: string;
  OPENSKETCH_MCP_URL?: string;
  OPENSKETCH_REDIRECT_HOSTS?: string;
  OPENSKETCH_ALIAS_HOSTS?: string;
  OPENSKETCH_ACCESS_CODE?: string;
  OPENSKETCH_INSTALLER_URL?: string;
  OPENSKETCH_VERSION?: string;
  KEVOS_DOWNLOADS_URL?: string;
  /** "1": paused for maintenance (settings.ts isPaused). A secret, so it changes without a new image. */
  CAD_PAUSED?: string;
  /** Minutes without work before the server is stopped (default 20). */
  CAD_IDLE_MINUTES?: string;
  /** A one-time key for setting up a fresh store (src/setup.ts). Delete it once the owner account exists. */
  SETUP_KEY?: string;
  /** "kevos-cad-staging" in the staging configuration (the health answer names the Worker). */
  CAD_WORKER_NAME?: string;
}

/** The one instance: the server keeps live sessions in memory and is its data's only writer. */
function main(env: Env): DurableObjectStub<CadHost | CadServer> {
  return env.CAD.get(env.CAD.idFromName('main'));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === WORKER_HEALTH) {
      const body: Record<string, unknown> = { ok: true, worker: workerName(env as unknown as Record<string, unknown>),
        version: env.OPENSKETCH_VERSION ?? 'dev', paused: isPaused(env) };
      if (url.searchParams.get('server') === '1') {
        try {
          body.server = (await main(env).serverState()) as ServerState;
        } catch (e) {
          body.server = null;
          console.error('kevos-cad could not read the server state', e);
        }
      }
      return Response.json(body, { headers: { 'cache-control': 'no-store' } });
    }
    const download = await handleDownload(request, env.DATA);
    if (download) return download;
    if (isPaused(env)) {
      try {
        if (await main(env).pause()) console.log('KEVOS CAD paused: the server was stopped');
      } catch (e) {
        console.error('kevos-cad could not stop the container', e);
      }
      return unavailable(PAUSED_DETAIL);
    }
    const setup = await guardSetup(request, env.SETUP_KEY);
    if (setup.refuse) return setup.refuse;
    try {
      const r = await main(env).fetch(forServer(request));
      if (!setup.setCookie) return r;
      const out = new Response(r.body, r);
      out.headers.append('set-cookie', setup.setCookie);
      return out;
    } catch (e) {
      console.error('kevos-cad could not reach the container', e);
      return unavailable('the container could not be reached');
    }
  },
} satisfies ExportedHandler<Env>;
