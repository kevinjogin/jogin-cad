// Gateway: the one Durable Object that is KEVOS CAD's server (Option B). One object for everyone keeps the
// computers' long polls and the AI apps' waiting calls in one object, whose wall time (billed while awake) can never
// exceed 30 days a month, inside Workers Paid's included 400,000 GB-s (docs/COST-OPTIMISATION.md, section 7).
//
// B1: SQLite and the MCP endpoint. B2: accounts, the sign-in gate and pages, OAuth, the MCP endpoint's sign-in (Bearer
// token from OAuth, or a person's private address /mcp/<key>). B3: the computers (pairing, signed long polls, commands;
// src/bridge/devices.ts), the add-in's direct link (src/bridge/swlink.ts) and the tools that relay SOLIDWORKS commands.
// B4: the kernel tools run in the KEVOS CAD Engine on the computer. B5: files in and out (src/files.ts): upload links,
// downloads of exports and pictures, in R2, each person's own, removed when they expire (the alarm).

import { DurableObject } from 'cloudflare:workers';
import { Accounts, type PublicUser } from './auth/accounts';
import { OAuth, OAuthError, type Addresses } from './auth/oauth';
import { client, Web } from './auth/web';
import { durableSql, getMeta, migrate, setMeta, type Sql } from './db';
import { Bridge, BridgeError, memoryFiles, r2Files, ulid } from './bridge/devices';
import { SigningKey } from './bridge/jws';
import { bridgeRoutes } from './bridge/routes';
import { Link } from './bridge/swlink';
import { handleMcp } from './mcp/protocol';
import { dumps } from './pyjson';
import { Files, memoryStore, r2Store, MAX_IMPORT_BYTES } from './files';
import { addinPublished, appApi, appPages, notFoundPage, type AppContext } from './app';
import { makeTools, RelayError, type EngineRoute, type Services } from './tools';
import type { Env } from './index';

const OAUTH_CORS = {
  'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, MCP-Protocol-Version', 'cache-control': 'no-store',
};
const MCP_CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version, www-authenticate' };
const MCP_PATHS = ['/mcp', '/solidworks/mcp'];
const UPLOAD_HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
const WAKE_WINDOW_MS = 180_000;
/** swbridge.addin_download(): the add-in package (B5 serves it from R2). */
const a_download = (base: string) => base + '/api/sw/download';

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
  readonly bridge: Bridge;
  readonly link: Link;
  readonly files: Files;
  private readonly alt: string[];
  private readonly started = Date.now();
  private readonly waited = new Set<string>();
  private readonly hits = new Map<string, number[]>();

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
    const files = env.FILES ? r2Files(env.FILES) : memoryFiles();
    this.files = new Files(this.db, env.FILES ? r2Store(env.FILES) : memoryStore(), (label) => this.web.dataSecret(label),
      () => this.web.mcpToken(), (at) => this.wakeAt(at));
    const key = new SigningKey(() => getMeta(this.db, 'bridge-signing-key') ?? undefined, (j) => setMeta(this.db, 'bridge-signing-key', j));
    let bridge: Bridge | null = null;
    this.link = new Link(this.db, (label) => this.web.dataSecret(label), () => bridge!, files,
      () => this.accounts.listUsers().map((u) => ({ id: u.id, suspended: u.suspended })));
    bridge = this.bridge = new Bridge(this.db, key, files, this.link, {
      person: (id) => this.accounts.getAny(id),
      privateKey: (id) => { const u = this.accounts.getAny(id); return u ? this.web.mcpTokenFor(u) : null; },
      setupMode: () => this.web.mode() === 'setup',
    });
  }

  /** The alarm at `at` (ms) unless one is set earlier: files expire then (src/files.ts). */
  private wakeAt(at: number): void {
    this.ctx.waitUntil((async () => {
      const cur = await this.ctx.storage.getAlarm();
      if (cur === null || cur > at) await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1000));
    })().catch(() => {}));
  }

  /** Expired upload links, uploads and downloads are removed; R2 objects without a record once a day. */
  override async alarm(): Promise<void> {
    const next = await this.files.sweep();
    const day = Number(getMeta(this.db, 'files.leftovers') ?? '0');
    if (Date.now() - day > 86_400_000) {
      setMeta(this.db, 'files.leftovers', String(Date.now()));
      await this.files.sweepLeftovers().catch(() => 0);
    }
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
  }

  /** Commands waiting in SOLIDWORKS (the health check's busy). */
  busy(): number { return this.bridge.busyCount() + [...this.link.sessions.values()].filter((s) => s.busy).length; }

  /** A rolling-window rate limit kept in memory (as the Python server's). */
  rateOk(key: string, limit: number, windowS: number): boolean {
    const now = Date.now() / 1000;
    const hits = (this.hits.get(key) ?? []).filter((t) => now - t < windowS);
    if (hits.length >= limit) { this.hits.set(key, hits); return false; }
    hits.push(now);
    this.hits.set(key, hits);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.length || now - v[v.length - 1] > 3600) this.hits.delete(k);
    return true;
  }

  /**
   * swbridge.await_link: in the first WAKE_WINDOW after this object started (a deploy or an eviction forgets the
   * computers' sessions, and each says hello again on its next poll), the first SOLIDWORKS call of each person waits up
   * to KEVOS_WAKE_GRACE seconds (default 30) for one of their computers to be back.
   */
  async awaitLink(pid: string, device: string | null): Promise<void> {
    const e = this.env as unknown as Record<string, string | undefined>;
    const grace = Number(e.KEVOS_WAKE_GRACE ?? '30');
    if (!(grace > 0) || Date.now() - this.started > WAKE_WINDOW_MS || this.waited.has(pid)) return;
    this.waited.add(pid);
    const deadline = Math.min(Date.now() + grace * 1000, this.started + WAKE_WINDOW_MS);
    while (Date.now() < deadline) {
      if (this.link.status(pid, device).connected) return;
      await new Promise((r) => setTimeout(r, 250));
    }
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

    if (path === '/healthz') return json({ ok: true, version: (this.env as unknown as Record<string, string>).KEVOS_VERSION ?? 'dev', busy: this.busy() });

    // the computers (protocol 2), the add-in's direct link, the computers' API and pairing page
    const user = gate.user;
    const machine = await bridgeRoutes(request, path, {
      bridge: this.bridge, link: this.link, pages: this.web.pages, base: a.base, user, ip: client(request),
      setupMode: this.web.mode() === 'setup', version: (this.env as unknown as Record<string, string>).KEVOS_VERSION ?? 'dev',
      verifyPassword: (email, password, ip) => this.web.verifyLimited(email, password, ip),
      rateOk: (k, limit, w) => this.rateOk(k, limit, w),
      release: () => { const r = getMeta(this.db, 'bridge-release'); return r ? JSON.parse(r) : null; },
    });
    if (machine) return machine;
    const signedIn = (f: (u: PublicUser) => Response) => user ? f(user) : json({ detail: 'Sign in first.' }, 401);
    const download = await addinPublished(this.env.FILES ?? null);
    if (path === '/api/sw' && method === 'GET') {
      return signedIn((u) => json({ key: this.link.keyFor(u.id), server: a.base, status: this.link.status(u.id), download }));
    }
    if (path === '/api/sw/key' && method === 'POST') return signedIn((u) => json({ key: this.link.newKey(u.id) }));
    if (path === '/api/solidworks' && method === 'GET') {
      return signedIn((u) => json({
        server: a.base, key: this.link.keyFor(u.id), status: this.link.status(u.id), download, url: this.mcpBase(a.base),
        private_url: `${this.mcpBase(a.base)}/${this.web.mcpTokenFor(u)}`, signin: true, apps: this.oauth.grantsFor(u.id),
        user: { name: u.name, email: u.email, password_by: u.password_by },
      }));
    }

    // files: the one-time upload link (no sign-in: the link is the key) and the signed downloads
    const up = /^\/mcp\/uploads\/([^/]+)$/.exec(path);
    if (up && (method === 'PUT' || method === 'POST')) {
      const [status, body] = await this.files.receive(up[1], url.searchParams, request);
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...UPLOAD_HEADERS } });
    }
    const art = /^\/mcp\/artifacts\/([^/]+)\/([^/]+)$/.exec(path);
    if (art && (method === 'GET' || method === 'HEAD')) {
      const got = await this.files.open(art[1], art[2], url.searchParams.get('expires') ?? '', url.searchParams.get('signature') ?? '');
      if (!got) return json({ detail: 'No such artifact' }, 404);
      if (method === 'HEAD') await got.body.cancel().catch(() => {});
      return new Response(method === 'HEAD' ? null : got.body, { headers: {
        'content-type': got.a.media_type, 'content-length': String(got.size), 'content-disposition': `attachment; filename="${got.a.filename}"`,
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox',
      } });
    }
    // the person's files (the History page): what the service holds for them now, and removing one early
    if (path === '/api/files' && method === 'GET') return signedIn((u) => json({ files: this.files.list(u.id, a.base) }));
    const fileM = /^\/api\/files\/([0-9a-f]{32})$/.exec(path);
    if (fileM && method === 'DELETE') {
      if (!user) return json({ detail: 'Sign in first.' }, 401);
      return (await this.files.remove(user.id, fileM[1])) ? json({ ok: true }) : json({ detail: 'No such file of yours.' }, 404);
    }

    // the account, admin and download APIs and the pages (src/app.ts: server.py's routes, app_pages.py, site.py)
    const app = this.appContext(request, url, user, a.base);
    const api = await appApi(app);
    if (api) return api;
    const shown = appPages(app);
    if (shown) return shown;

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
    return notFoundPage(app) ?? json({ detail: 'Not Found' }, 404);
  }

  /** The connector address AI apps are given: KEVOS_MCP_URL (an https address ending in /mcp), else <base>/mcp. */
  mcpBase(base: string): string {
    const v = ((this.env as unknown as Record<string, string | undefined>).KEVOS_MCP_URL ?? '').trim().replace(/\/+$/, '');
    return v.startsWith('https://') && v.endsWith('/mcp') && !v.includes(' ') ? v : base + '/mcp';
  }

  private appContext(request: Request, url: URL, user: PublicUser | null, base: string): AppContext {
    const e = this.env as unknown as Record<string, string | undefined>;
    const downloads = (e.KEVOS_DOWNLOADS_URL ?? '').trim().replace(/\/+$/, '');
    return {
      request, url, path: url.pathname, method: request.method, user, base, mcpBase: this.mcpBase(base),
      accounts: this.accounts, oauth: this.oauth, web: this.web, pages: this.web.pages, bridge: this.bridge, link: this.link,
      files: this.files, bucket: this.env.FILES ?? null, installerUrl: e.KEVOS_INSTALLER_URL ?? null,
      // brand.downloads_url(): KEVOS_DOWNLOADS_URL, else the service's own (https://kevos.com/downloads)
      downloadsUrl: /^https?:\/\//.test(downloads) && !downloads.includes(' ') ? downloads : 'https://kevos.com/downloads',
      release: () => { const r = getMeta(this.db, 'bridge-release'); return r ? JSON.parse(r) : null; },
    };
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

  /** The MCP answer for a signed-in person: the tools work on that person's computers. */
  private mcp(request: Request, user: PublicUser, grant: { id: string; name: string } | null): Promise<Response> {
    // links (uploads, downloads) on the address the AI app used (canonical.machine_base on the Python server)
    const base = this.addresses(request).base;
    return handleMcp(request, { tools: makeTools(this.servicesFor(user, grant, base)), waitUntil: (p) => this.ctx.waitUntil(p) });
  }

  /** What the tools may do for one person in one MCP request (one correlation id, as mcp_server.py gives). */
  servicesFor(user: PublicUser, grant: { id: string; name: string } | null = null, base = this.base): Services {
    const pid = user.id;
    const caller = { pid, grant, correlation: ulid('cor') };
    return {
      listDevices: () => this.bridge.listDevices(pid),
      directLink: () => this.link.v1Status(pid) as ReturnType<Services['directLink']>,
      status: (device) => this.link.status(pid, device),
      commandRecord: (id) => this.bridge.commandRecord(pid, id),
      cancel: (id) => this.bridge.cancel(pid, id),
      awaitLink: (device) => this.awaitLink(pid, device),
      call: async (op, args, timeout, blobs, device, tool) => {
        try {
          return await this.link.call(caller, op, args, timeout, blobs, device, tool);
        } catch (e) {
          if (e instanceof BridgeError) throw new RelayError(e.message, e.code);
          throw e;
        }
      },
      addinTooOld: (needed, what, device) => this.link.addinTooOld(pid, needed, what, device, a_download(this.base)),
      engine: (device) => this.engineRoute(pid, device),
      files: {
        requestUpload: (filename, sizeBytes) => this.files.createUpload(pid, filename, MAX_IMPORT_BYTES, sizeBytes, base),
        take: (id) => this.files.take(id, pid),
        markImported: (id, docId) => this.files.markImported(id, docId),
        publish: (src, fmt, name) => this.files.publish(pid, { id: 'solidworks', version: 0, name: 'SOLIDWORKS' }, src, fmt, name, base),
        addBlob: (data, filename) => this.link.addBlob(pid, data, filename),
        dropBlob: (bid) => this.link.dropBlob(bid),
      },
    };
  }

  /** Can an `engine` command go to this person's computer (docs/BRIDGE-PROTOCOL.md, section 10)? Its context, or the
   * refusal the tool gives: SOLIDWORKS not reachable (the Python server's own words), or no engine there. */
  engineRoute(pid: string, device: string | null): EngineRoute {
    const r = this.link.route(pid, device);
    if (r.error) return { ok: false, message: r.error.message, code: r.error.code };
    if (r.v1 || !r.target) {
      return { ok: false, code: 'ENGINE_REQUIRED', message: 'This needs the KEVOS CAD Engine, which runs beside the KEVOS CAD Companion on the '
        + 'SOLIDWORKS computer. Install KEVOS CAD for SOLIDWORKS there and add the computer to your account; the add-in\'s direct link '
        + 'alone cannot run it.' };
    }
    const engine = this.bridge.engineOf(r.target.id);
    if (!engine) {
      return { ok: false, code: 'ENGINE_REQUIRED', message: `This needs the KEVOS CAD Engine on ${r.target.name}. Install the latest KEVOS `
        + 'CAD for SOLIDWORKS on that computer (the engine comes with it), then try again.' };
    }
    const inst = this.bridge.instanceFor(pid, device);
    return { ok: true, context: { status: this.link.status(pid, device), addin_version: inst?.addin_version ?? null, device_name: r.target.name } };
  }

  /** For tests and the import: Python-compatible JSON of anything. */
  static dumps = dumps;
}
