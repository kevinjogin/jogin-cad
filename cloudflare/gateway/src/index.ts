// kevos-cad-gateway: KEVOS CAD without a Container (Option B, branch cost/kevos-free-cloudflare, 28 Nov 2026).
//
// The Worker answers its own health check and hands every other request to one Durable Object, Gateway "main", which
// holds the accounts, OAuth, MCP and the computers' link in its SQLite database (src/gateway.ts). Files (uploads,
// exports, the installer) are in R2. The CAD kernel runs on the SOLIDWORKS computer (the KEVOS CAD Engine).
//
// Development only: this Worker is run with `wrangler dev`. It is not deployed and has no route or domain.

export { Gateway } from './gateway';

export interface Env {
  GATEWAY: DurableObjectNamespace<import('./gateway').Gateway>;
  FILES?: R2Bucket;
  KEVOS_PUBLIC_URL?: string;
  KEVOS_VERSION?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/__gw/health') {
      return Response.json({ ok: true, worker: 'kevos-cad-gateway', version: env.KEVOS_VERSION ?? 'dev' });
    }
    return env.GATEWAY.get(env.GATEWAY.idFromName('main')).fetch(request);
  },
} satisfies ExportedHandler<Env>;
