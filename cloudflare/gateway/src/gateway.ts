// Gateway: the one Durable Object that is KEVOS CAD's server (Option B). One object for everyone keeps the
// computers' long polls and the AI apps' waiting calls in one object, whose wall time (billed while awake) can never
// exceed 30 days a month, inside Workers Paid's included 400,000 GB-s (docs/COST-OPTIMISATION.md, section 7).
//
// B1: SQLite and the MCP endpoint. B2: accounts, the sign-in gate and pages, OAuth, the MCP endpoint's sign-in (Bearer
// token from OAuth, or a person's private address /mcp/<key>). B3 (the computers), B4 (the engine) and B5 (files and
// pages) are added in their phases.

import { DurableObject } from 'cloudflare:workers';
import { Accounts, type PublicUser } from './auth/accounts';
import { OAuth, OAuthError, type Addresses } from './auth/oauth';
import { client, Web } from './auth/web';
import { durableSql, migrate, type Sql } from './db';
import { handleMcp } from './mcp/protocol';
import { dumps } from './pyjson';
import { makeTools, type Services } from './tools';
import type { Env } from './index';

const OAUTH_CORS = {
  'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, MCP-Protocol-Version', 'cache-control': 'no-store',
};
const MCP_CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version, www-authenticate' };
const MCP_PATHS = ['/mcp', '/solidworks/mcp'];

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function formOf(text: string): Record<string, string> {
  if (text.length > 20000) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(text)) if (!(k in out)) out[k] = v;
  return out;
}

export class Gateway extends DurableObject<Env> {
  readonly db: Sql;
  readonly accounts: Accounts;
  readonly oauth: OAuth;
  readonly web: Web;
  readonly base: string;
  private readonly alt: string[];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = durableSql(ctx.storage.sql);
    migrate(this.db);
    const e = env as unknown as Record<string, string | undefined>;
    this.base = (env.KEVOS_PUBLIC_URL ?? 'http://127.0.0.1:8790').replace(/\/+$/, '');
    this.alt = (e.KEVOS_ALT_URLS ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    let oauth: OAuth | null = null;
    this.accounts = new Accounts(this.db, { dropApps: (id) => oauth?.dropUser(id) }, e);
    this.web = new Web(this.db, this.accounts, this.base, { SETUP_KEY: e.SETUP_KEY, OPENSKETCH_MCP_TOKEN: e.OPENSKETCH_MCP_TOKEN });
    oauth = this.oauth = new OAuth(this.db, {
      userExists: (id) => this.accounts.get(id) !== null,
      suspended: (id) => !!this.accounts.getAny(id)?.suspended,
      consentKey: () => this.web.dataSecret('mcp-oauth-consent'),
    });
  }

  /** The caller's own address of this server (the public one unless it used another one this server has). */
  addresses(request: Request): Addresses {
    const origin = new URL(request.url).origin;
    const mine = this.alt.find((a) => new URL(a).origin === origin);
    const base = mine ?? this.base;
    return { base, all: [...new Set([base, this.base, ...this.alt])] };
  }

  override async fetch(request: Request): Promise<Response> {
    const answer = await this.route(request);
    // an early answer (a refusal, a redirect) left the body unread: close it before the answer goes out (closing it
    // later is itself a read after the response, which the runtime reports)
    if (request.body && !request.bodyUsed) await request.body.cancel().catch(() => {});
    return answer;
  }

  private async route(request: Request): Promise<Response> {
    const gate = await this.web.gate(request);
    if ('answer' in gate) return gate.answer;
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const a = this.addresses(request);

    if (path === '/healthz') return json({ ok: true, version: (this.env as unknown as Record<string, string>).KEVOS_VERSION ?? 'dev', busy: 0 });

    // OAuth (mcpauth.py and server.py's routes)
    if (method === 'OPTIONS' && (path.startsWith('/.well-known/') || path.startsWith('/oauth/'))) return new Response(null, { status: 204, headers: OAUTH_CORS });
    if (method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
      return json(OAuth.protectedResource(a.base), 200, OAUTH_CORS);
    }
    if (method === 'GET' && path === '/.well-known/oauth-protected-resource/solidworks/mcp') return json(OAuth.protectedResource(a.base, '/solidworks/mcp'), 200, OAUTH_CORS);
    if (method === 'GET' && ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/oauth-authorization-server/solidworks/mcp'].includes(path)) return json(OAuth.serverMetadata(a.base), 200, OAUTH_CORS);
    if (method === 'POST' && path === '/oauth/register') {
      let meta: unknown = null;
      try { meta = await request.json(); } catch { meta = null; }
      try { return json(this.oauth.register(meta, client(request)), 201, OAUTH_CORS); }
      catch (e) { if (e instanceof OAuthError) return json(e.body(), e.status, OAUTH_CORS); throw e; }
    }
    if (method === 'POST' && (path === '/oauth/token' || path === '/oauth/revoke')) {
      try {
        if (!this.oauth.tokenRateOk(client(request))) throw new OAuthError('temporarily_unavailable', 'Too many requests from this address. Try again in a minute.', 429);
        const f = formOf(await request.text());
        await this.oauth.ensureClient(f.client_id);
        const basic = request.headers.get('authorization') ?? '';
        if (path === '/oauth/token') return json(this.oauth.token(f, basic), 200, { ...OAUTH_CORS, pragma: 'no-cache' });
        this.oauth.revoke(f, basic);
        return json({}, 200, OAUTH_CORS);
      } catch (e) {
        if (!(e instanceof OAuthError)) throw e;
        const extra: Record<string, string> = e.status === 401 && path === '/oauth/token' ? { 'www-authenticate': 'Basic realm="KEVOS CAD"' } : {};
        return json(e.body(), e.status, { ...OAUTH_CORS, ...extra });
      }
    }
    if (path === '/oauth/authorize') return this.authorize(request, gate.user, a);

    // MCP: /mcp and /solidworks/mcp signed in by OAuth; /mcp/<key> and /solidworks/mcp/<key> the private address
    for (const p of MCP_PATHS) {
      if (path === p || path === p + '/') return this.mcpSignedIn(request, p, a);
      if (path.startsWith(p + '/')) {
        const key = path.slice(p.length + 1).replace(/\/$/, '');
        if (key && !key.includes('/')) {
          const user = this.web.resolveMcp(decodeURIComponent(key));
          if (!user) return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
          return this.mcp(request, user, null);
        }
      }
    }

    if (['/api/', '/mcp', '/solidworks/mcp', '/v2/', '/oauth/', '/.well-known/', '/healthz'].some((pre) => path.startsWith(pre))) {
      return json({ detail: 'Not Found' }, 404);
    }
    return new Response('Not found', { status: 404 });
  }

  private async authorize(request: Request, user: PublicUser | null, a: Addresses): Promise<Response> {
    const pages = this.web.pages;
    if (!user) return new Response(null, { status: 303, headers: { location: '/login?next=' + encodeURIComponent(new URL(request.url).pathname + new URL(request.url).search) } });
    if (request.method === 'GET') {
      const q = Object.fromEntries(new URL(request.url).searchParams);
      try {
        await this.oauth.ensureClient(q.client_id);
        const [rec, req] = this.oauth.checkAuthorize(q, a);
        return pages.html(pages.consent(rec.name, req.redirect_uri, user, this.oauth.signRequest(req, user.id), rec.cimd ? rec.host ?? '' : ''));
      } catch (e) {
        if (e instanceof OAuthError) return pages.html(pages.oauthProblem(e.description), 400);
        throw e;
      }
    }
    const f = formOf(await request.text());
    const req = this.oauth.readRequest(f.req ?? '', user.id);
    if (req) await this.oauth.ensureClient(req.client_id).catch(() => {});
    if (!req || !this.oauth.client(req.client_id)) return pages.html(pages.oauthProblem('This page has expired. Start connecting again from your AI app.'), 400);
    const iss = OAuth.issuerFor(req.resource ?? '', a);
    const back = (q: Record<string, string | undefined>) => {
      const u = req.redirect_uri;
      const s = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== '') as [string, string][]).toString();
      return new Response(null, { status: 303, headers: { location: u + (u.includes('?') ? '&' : '?') + s } });
    };
    if (f.action === 'deny') return back({ error: 'access_denied', state: req.state || undefined, iss });
    return back({ code: this.oauth.issueCode(req, user.id), state: req.state || undefined, iss });
  }

  private async mcpSignedIn(request: Request, path: string, a: Addresses): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...MCP_CORS, 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id', 'access-control-max-age': '600' } });
    }
    const authz = request.headers.get('authorization') ?? '';
    const tok = authz.slice(0, 7).toLowerCase() === 'bearer ' ? authz.slice(7).trim() : '';
    const uid = tok ? this.oauth.userForAccess(tok) : null;
    const user = uid ? this.accounts.get(uid) : null;
    if (!user) {
      return new Response(JSON.stringify({ error: tok ? 'invalid_token' : 'unauthorized', error_description: 'Sign in to KEVOS CAD to use it from this app.' }), {
        status: 401, headers: { ...MCP_CORS, 'content-type': 'application/json', 'www-authenticate': OAuth.challenge(a.base, tok ? 'invalid_token' : '', path) },
      });
    }
    const r = await this.mcp(request, user, this.oauth.grantInfo(tok));
    const h = new Headers(r.headers);
    for (const [k, v] of Object.entries(MCP_CORS)) h.set(k, v);
    return new Response(r.body, { status: r.status, headers: h });
  }

  /** The MCP answer for a signed-in person (B3 gives the tools the person's computers). */
  private mcp(request: Request, user: PublicUser, _grant: { id: string; name: string } | null): Promise<Response> {
    return handleMcp(request, { tools: makeTools(this.servicesFor(user)), waitUntil: (p) => this.ctx.waitUntil(p) });
  }

  servicesFor(_user: PublicUser): Services {
    return {
      listDevices: () => [],
      directLink: () => ({ connected: false }),
      status: () => ({ connected: false }),
      commandRecord: () => null,
      cancel: async () => null,
    };
  }

  /** For tests and the import: Python-compatible JSON of anything. */
  static dumps = dumps;
}
