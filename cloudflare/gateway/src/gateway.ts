// Gateway: the one Durable Object that is KEVOS CAD's server (Option B). One object for everyone keeps the
// computers' long polls and the AI apps' waiting calls in one object, whose wall time (billed while awake) can never
// exceed 30 days a month, inside Workers Paid's included 400,000 GB-s (docs/COST-OPTIMISATION.md, section 7).
//
// Phase B1: SQLite schema and the routing skeleton. Sign-in and OAuth (B2), the computers and the relay tools (B3),
// the kernel tools (B4), files and pages (B5) are added in their phases.

import { DurableObject } from 'cloudflare:workers';
import { durableSql, migrate, type Sql } from './db';
import type { Env } from './index';

export class Gateway extends DurableObject<Env> {
  readonly db: Sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = durableSql(ctx.storage.sql);
    ctx.blockConcurrencyWhile(async () => { migrate(this.db); });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/mcp' || url.pathname === '/solidworks/mcp' || url.pathname.startsWith('/mcp/') || url.pathname.startsWith('/solidworks/mcp/')) {
      // B2 signs the caller in (Bearer from OAuth, or the private address); until then every call is refused
      const base = this.env.KEVOS_PUBLIC_URL ?? url.origin;
      return new Response('Unauthorized', {
        status: 401,
        headers: { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="opensketch"` },
      });
    }
    return new Response('Not found', { status: 404 });
  }
}
