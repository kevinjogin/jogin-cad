// What the Worker tells KEVOS CAD's server when it starts the container, and how it hands requests on.
// Kept apart from index.ts (which needs the Workers runtime) so the tests run on Node.

import { PERSIST_HOST } from './persist';
import { CAD_LANES, WORKER_MAX_MB } from './sizing';

/**
 * Worker variables and secrets passed to the server as they are (wrangler.jsonc "vars", --var at deploy, and
 * `wrangler secret put`). All optional; a fresh KEVOS CAD store needs none of the secrets:
 * - OPENSKETCH_PASSWORD (no page asks for it any more) or OPENSKETCH_MCP_TOKEN: the seed of the owner's server-wide
 *   private address and of the upload and download link signatures (opensketch/auth.py _base_secret, mcp_token);
 * - OPENSKETCH_KEY_SECRET: the key of the stored Google client secret (opensketch/secretbox.py);
 * - GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET: Google sign-in set on the server rather than on the Admin page;
 * - KEVOS_SUPPORT_URL, KEVOS_DOWNLOADS_URL: where Support and the published installer are (opensketch/brand.py);
 * - OPENSKETCH_ADDIN_URL: where the add-in update message points.
 * The workflow kevos-deploy.yml sets the ones held as repository secrets.
 */
export const PASSED = [
  'OPENSKETCH_PUBLIC_URL',
  'OPENSKETCH_MCP_URL',
  'OPENSKETCH_REDIRECT_HOSTS',
  'OPENSKETCH_ALIAS_HOSTS',
  'OPENSKETCH_ACCESS_CODE',
  'OPENSKETCH_INSTALLER_URL',
  'OPENSKETCH_VERSION',
  'OPENSKETCH_ADDIN_URL',
  'OPENSKETCH_PASSWORD',
  'OPENSKETCH_MCP_TOKEN',
  'OPENSKETCH_KEY_SECRET',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'KEVOS_SUPPORT_URL',
  'KEVOS_DOWNLOADS_URL',
] as const;

/** The optional server secrets the deploy workflows set when the repository holds them (never SETUP_KEY). */
export const SECRETS = ['OPENSKETCH_PASSWORD', 'OPENSKETCH_MCP_TOKEN', 'OPENSKETCH_KEY_SECRET', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'OPENSKETCH_ACCESS_CODE'] as const;

/** Minutes without work before the server is stopped (CAD_IDLE_MINUTES, 5 to 240; default 20). */
export function idleMinutes(env: Record<string, unknown>): number {
  const n = Number(typeof env.CAD_IDLE_MINUTES === 'string' ? env.CAD_IDLE_MINUTES.trim() : NaN);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.max(Math.round(n), 5), 240) : 20;
}

/** The server's environment inside the container. */
export function serverEnv(env: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {
    OPENSKETCH_DATA: '/data',
    // the data folder lives in R2 (opensketch/persist.py); the server does not start without its accounts there
    OPENSKETCH_PERSIST_URL: `http://${PERSIST_HOST}`,
    // only this Worker reaches the container, and Cloudflare's edge sets CF-Connecting-IP on every request
    OPENSKETCH_CLIENT_IP_HEADER: 'cf-connecting-ip',
    // the server sleeps when idle (src/gate.ts): after a start, a tool call waits this long for the computers to say
    // hello again before it says none is connected
    OPENSKETCH_WAKE_GRACE: '30',
    // the memory budget of the instance (src/sizing.ts): at most this many CAD workers, each replaced above this size
    OPENSKETCH_CAD_LANES: String(CAD_LANES),
    OPENSKETCH_WORKER_MAX_MB: String(WORKER_MAX_MB),
  };
  // a fresh store, set up by its owner through the Worker's guarded /setup (src/setup.ts)
  if (typeof env.SETUP_KEY === 'string' && env.SETUP_KEY.trim().length >= 16) out.OPENSKETCH_PERSIST_EMPTY_OK = '1';
  for (const k of PASSED) {
    const v = env[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
}

/**
 * The request as the server should see it. The Worker states the scheme and host the visitor used (the request's own
 * URL: https://kevos.com/...), replacing whatever a client
 * sent, because the server builds its OAuth addresses, cookie flags and same-site checks from them (opensketch/auth.py
 * public_url, _secure, _request_base, the Origin check; mcpauth.py base_url).
 */
export function forServer(request: Request): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.set('x-forwarded-proto', url.protocol === 'https:' ? 'https' : 'http');
  headers.set('x-forwarded-host', url.host);
  return new Request(request, { headers });
}

/**
 * CAD_PAUSED=1 (a Worker secret: `wrangler secret put CAD_PAUSED`, removed with `wrangler secret delete CAD_PAUSED`):
 * every path but the Worker's health answers 503 and a running server is stopped (SIGTERM, so it copies its last
 * changes to R2 first). Nothing writes to R2 meanwhile (maintenance, a restore from a backup, a staging restart test).
 */
export const isPaused = (env: { CAD_PAUSED?: unknown }): boolean => typeof env.CAD_PAUSED === 'string' && env.CAD_PAUSED.trim() === '1';
export const PAUSED_DETAIL = 'paused for maintenance';

/** The Worker's own health answer, without starting the container (monitoring and the live checks). With
 * `?server=1` it also says whether the server runs (ServerState), still without starting or touching it. */
export const WORKER_HEALTH = '/__worker/health';

/** This Worker's name in its health answer: kevos-cad, or kevos-cad-staging (CAD_WORKER_NAME in the staging config). */
export function workerName(env: Record<string, unknown>): string {
  const v = typeof env.CAD_WORKER_NAME === 'string' ? env.CAD_WORKER_NAME.trim() : '';
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(v) ? v : 'kevos-cad';
}

/** What the Durable Object says about the server, read only (CadHost.serverState, CadServer.serverState). */
export interface ServerState {
  running: boolean;
  /** Starts since the Durable Object was made (CadHost keeps the count in its storage; null on the default policy). */
  starts: number | null;
  lastWorkAt: number;
  workInFlight: number;
  heldPolls: number;
  /** The server answers (CadHost only). */
  ready?: boolean;
  /** What the idle gate is doing (CadHost only). */
  gate?: { checking: boolean; stopping: boolean; replace: boolean; idle: boolean };
  /** The running server is from the current deploy's image (null: not running; CadHost only). */
  current?: boolean | null;
}

/** What a visitor gets while the container cannot be started (a deploy in progress, or no data in R2 yet). */
export function unavailable(detail: string): Response {
  return new Response(
    JSON.stringify({ error: 'KEVOS CAD is starting or unavailable. Try again in a minute.', detail }),
    { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '30', 'cache-control': 'no-store' } },
  );
}
