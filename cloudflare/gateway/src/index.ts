// kevos-cad-gateway: KEVOS CAD without a Container (Option B, branch cost/kevos-free-cloudflare, 28 Nov 2026).
//
// The Worker answers its own health check and the public downloads (R2 downloads/), the static files are Workers static
// assets (wrangler.jsonc), and every other request goes to one Durable Object, Gateway "main", which
// holds the accounts, OAuth, MCP and the computers' link in its SQLite database (src/gateway.ts). Files (uploads,
// exports, the installer) are in R2. The CAD kernel runs on the SOLIDWORKS computer (the KEVOS CAD Engine).
//
// Development only: this Worker is run with `wrangler dev`. It is not deployed and has no route or domain.

export { Gateway } from './gateway';
import { handleDownload } from './downloads';

const SMALL_BODY = 1024 * 1024;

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
    // the published installer and its checksum (R2 downloads/): public, and never the Durable Object's work
    if (env.FILES) {
      const dl = await handleDownload(request, env.FILES);
      if (dl) return dl;
    }
    const stub = env.GATEWAY.get(env.GATEWAY.idFromName('main'));
    // a small body (forms, MCP calls, the computers' messages) is read here and handed over whole, so an early answer
    // of the Durable Object (a refusal) never leaves a stream half read; uploads stay streams
    const size = Number(request.headers.get('content-length') ?? NaN);
    if (request.body && Number.isFinite(size) && size <= SMALL_BODY) {
      return stub.fetch(new Request(request, { body: await request.arrayBuffer() }));
    }
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
