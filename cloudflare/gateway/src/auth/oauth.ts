// OAuth 2.1 for the MCP endpoint: opensketch/mcpauth.py in TypeScript (Option B). The same metadata, registration
// (RFC 7591), client metadata documents, authorize checks, PKCE S256, access tokens (1 hour) and rotating refresh
// tokens (90 days, a 120 s grace for a retried refresh), revocation (RFC 7009), one connection per person and app, and
// the same error texts.
//
// Stored like mcp_oauth.json ({clients, grants, access}, secrets and tokens as SHA-256) in the Durable Object's SQLite
// (meta "oauth"), parsed once and kept in memory: the object is single-threaded, so a write is never lost. Codes live
// in memory for 10 minutes, as in the Python server.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { getMeta, setMeta, type Sql } from '../db';

export const SCOPE = 'opensketch';
export const ACCESS_TTL = 3600;
export const REFRESH_TTL = 90 * 86400;
export const REFRESH_GRACE = 120;
export const CODE_TTL = 600;
export const CONSENT_TTL = 900;
const MAX_CLIENTS = 2000;
const UNUSED_CLIENT_DAYS = 30;
const REGISTER_LIMIT = 30;
const MAX_REDIRECTS = 5;
const MAX_REDIRECT_LEN = 512;
const TOKEN_LIMIT = 120;
const TOUCH_EVERY = 300;
const CIMD_TTL = 3600;
const CIMD_FAIL_TTL = 60;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_DEADLINE_MS = 5000;

export const RESOURCES: Record<string, string> = { '/mcp': 'KEVOS CAD', '/solidworks/mcp': 'KEVOS CAD' };

export class OAuthError extends Error {
  constructor(readonly error: string, readonly description: string, readonly status = 400) { super(description); }
  body() { return { error: this.error, error_description: this.description }; }
}

type Client = { name: string; redirect_uris: string[]; auth: string; created: number; uri?: string; secret?: string; cimd?: boolean; host?: string };
type Grant = {
  user: string; client_id: string; name: string; host: string; resource: string; created: number; last_used: number;
  refresh?: string; refresh_exp?: number; refresh_prev?: string | null; refresh_prev_until?: number;
};
type Store = { clients: Record<string, Client>; grants: Record<string, Grant>; access: Record<string, { grant: string; exp: number }> };
type Code = { client_id: string; redirect_uri: string; state: string; code_challenge: string; resource: string; scope: string; user: string; exp: number };

const h = (t: string) => createHash('sha256').update(t).digest('hex');
const nowS = () => Date.now() / 1000;
const urlsafe = (n: number) => randomBytes(n).toString('base64url');

function eq(a: unknown, b: unknown): boolean {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

function split(uri: string): URL | null {
  try { return new URL(uri); } catch { return null; }
}

function hostname(u: URL): string {
  return u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

const BAD_SCHEMES = new Set(['javascript', 'data', 'file', 'vbscript', 'about', 'blob', 'ftp', 'ws', 'wss', 'chrome', 'view-source']);

/** https anywhere; http only to this computer; or an app's own scheme. Never a fragment or credentials. */
export function redirectOk(uri: unknown): boolean {
  if (typeof uri !== 'string' || !uri || uri.length > MAX_REDIRECT_LEN || [...uri].some((c) => c.charCodeAt(0) < 0x21)) return false;
  if (uri.includes('#')) return false;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(uri);
  if (!m) return false;
  const scheme = m[1].toLowerCase();
  const u = split(uri);
  if (!u || u.username || u.password) return false;
  if (scheme === 'https') return !!u.hostname;
  if (scheme === 'http') return ['localhost', '127.0.0.1', '::1'].includes(hostname(u));
  return !BAD_SCHEMES.has(scheme) && /^[\x00-\x7f]+$/.test(scheme);
}

/** mcpauth._canon: scheme://host/path without a trailing slash, lower-case scheme and host. */
export function canon(uri: string): string {
  const u = split(uri || '');
  if (!u) return '';
  return `${u.protocol.replace(':', '').toLowerCase()}://${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
}

function origin(uri: string): string {
  const u = split(uri || '');
  return u ? `${u.protocol}//${u.host}` : '';
}

/** Where the server is, as the caller knows it: its public address, or another address it also answers on. */
export interface Addresses {
  /** The address of this request (the public address unless the caller used one of the other ones). */
  base: string;
  /** Every address sign-ins are answered for: this request's, the public one, the others. */
  all: string[];
}

export interface OAuthHooks {
  /** accounts.get (active) is not null. */
  userExists(id: string): boolean;
  /** accounts.get_any(id).suspended */
  suspended(id: string): boolean;
  /** The consent and code signatures' key (auth.data_secret("mcp-oauth-consent")). */
  consentKey(): Buffer;
  fetch?: typeof fetch;
}

export class OAuth {
  private store: Store;
  private readonly codes = new Map<string, Code>();
  private readonly regHits = new Map<string, number[]>();
  private readonly tokenHits = new Map<string, number[]>();
  private readonly touched = new Map<string, number>();
  private readonly cimd = new Map<string, [number, Client | null]>();

  constructor(private readonly db: Sql, private readonly hooks: OAuthHooks) {
    const raw = getMeta(db, 'oauth');
    const d = raw ? JSON.parse(raw) : {};
    this.store = { clients: d.clients ?? {}, grants: d.grants ?? {}, access: d.access ?? {} };
  }

  private save(): void {
    const now = nowS();
    const d = this.store;
    d.access = Object.fromEntries(Object.entries(d.access).filter(([, v]) => (v.exp ?? 0) > now && v.grant in d.grants));
    d.grants = Object.fromEntries(Object.entries(d.grants).filter(([, g]) => (g.refresh_exp ?? 0) > now));
    const used = new Set(Object.values(d.grants).map((g) => g.client_id));
    d.clients = Object.fromEntries(Object.entries(d.clients).filter(([k, v]) => used.has(k) || now - (v.created ?? now) < UNUSED_CLIENT_DAYS * 86400));
    setMeta(this.db, 'oauth', JSON.stringify(d));
  }

  /** For an import of a data folder's mcp_oauth.json. */
  importStore(d: Store): void {
    this.store = { clients: d.clients ?? {}, grants: d.grants ?? {}, access: d.access ?? {} };
    this.save();
  }

  // ------------------------------------------------------------------ metadata

  static resourceMetadataUrl(base: string, path = '/mcp'): string {
    const u = new URL(base);
    return `${u.protocol}//${u.host}/.well-known/oauth-protected-resource${u.pathname.replace(/\/+$/, '')}${path}`;
  }

  static protectedResource(base: string, path = '/mcp') {
    return { resource: base + path, authorization_servers: [base], scopes_supported: [SCOPE], bearer_methods_supported: ['header'],
      resource_name: RESOURCES[path], resource_documentation: base + '/privacy' };
  }

  static serverMetadata(b: string) {
    return {
      issuer: b, authorization_endpoint: b + '/oauth/authorize', token_endpoint: b + '/oauth/token',
      registration_endpoint: b + '/oauth/register', revocation_endpoint: b + '/oauth/revoke',
      scopes_supported: [SCOPE], response_types_supported: ['code'], response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
      service_documentation: b + '/privacy',
    };
  }

  static challenge(base: string, error = '', path = '/mcp'): string {
    return `Bearer resource_metadata="${OAuth.resourceMetadataUrl(base, path)}", scope="${SCOPE}"${error ? `, error="${error}"` : ''}`;
  }

  /** RFC 9207 iss: the server's own address the asked-for resource lives under. */
  static issuerFor(resource: string, a: Addresses): string {
    const r = canon(resource || '');
    const mine = a.all.filter((b) => r === canon(b) || r.startsWith(canon(b) + '/'));
    return mine.length ? mine.reduce((x, y) => (y.length > x.length ? y : x)) : a.base;
  }

  // ------------------------------------------------------------------ rate limits

  private rateOk(key: string, limit: number, windowS: number, table: Map<string, number[]>): boolean {
    const now = nowS();
    if (table.size > 5000) for (const [k, v] of table) if (!v.length || now - v[v.length - 1] >= windowS) table.delete(k);
    const hits = (table.get(key) ?? []).filter((t) => now - t < windowS);
    table.set(key, hits);
    if (hits.length >= limit) return false;
    hits.push(now);
    return true;
  }

  tokenRateOk(ip: string): boolean { return this.rateOk(ip || '?', TOKEN_LIMIT, 60, this.tokenHits); }

  // ------------------------------------------------------------------ clients

  register(meta: unknown, ip = ''): Record<string, unknown> {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new OAuthError('invalid_client_metadata', 'Send the client metadata as a JSON object.');
    const m = meta as Record<string, unknown>;
    const uris = m.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECTS || !uris.every(redirectOk)) {
      throw new OAuthError('invalid_redirect_uri', `redirect_uris must be 1 to ${MAX_REDIRECTS} https addresses, http://localhost or an app's own scheme.`);
    }
    const method = (m.token_endpoint_auth_method as string) || 'none';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
      throw new OAuthError('invalid_client_metadata', 'token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.');
    }
    const grants = (m.grant_types as unknown) || ['authorization_code', 'refresh_token'];
    if (!Array.isArray(grants) || !grants.includes('authorization_code')) throw new OAuthError('invalid_client_metadata', 'grant_types must include authorization_code.');
    const name = String(m.client_name || 'An AI app').trim().slice(0, 80) || 'An AI app';
    if (!this.rateOk(ip || '?', REGISTER_LIMIT, 3600, this.regHits)) {
      throw new OAuthError('temporarily_unavailable', 'Too many registrations from this address. Try again later.', 429);
    }
    const clientId = 'osc_' + urlsafe(18);
    const created = Math.floor(nowS());
    const uri = String(m.client_uri || '');
    const rec: Client = { name, redirect_uris: uris as string[], auth: method, created, uri: redirectOk(uri) ? uri.slice(0, 300) : '' };
    const out: Record<string, unknown> = {
      client_id: clientId, client_id_issued_at: created, client_name: name, redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method, scope: SCOPE,
    };
    if (method !== 'none') {
      const secret = 'oss_' + urlsafe(32);
      rec.secret = h(secret);
      out.client_secret = secret;
      out.client_secret_expires_at = 0;
    }
    const d = this.store;
    if (Object.keys(d.clients).length >= MAX_CLIENTS) {
      const used = new Set(Object.values(d.grants).map((g) => g.client_id));
      const unused = Object.entries(d.clients).filter(([k]) => !used.has(k)).sort((a, b) => (a[1].created ?? 0) - (b[1].created ?? 0));
      if (!unused.length) throw new OAuthError('temporarily_unavailable', 'This server has too many connected apps.', 503);
      for (const [k] of unused.slice(0, Object.keys(d.clients).length - MAX_CLIENTS + 1)) delete d.clients[k];
    }
    d.clients[clientId] = rec;
    this.save();
    return out;
  }

  /** A registered client, or (https client_id) a metadata document already read by ensureClient. */
  client(clientId: unknown): Client | null {
    if (typeof clientId !== 'string') return null;
    if (clientId.startsWith('https://')) {
      const hit = this.cimd.get(clientId);
      return hit && hit[0] > nowS() ? hit[1] : null;
    }
    if (!clientId.startsWith('osc_')) return null;
    return this.store.clients[clientId] ?? null;
  }

  static cimdUrlOk(url: string): boolean {
    const u = split(url);
    if (!u) return false;
    return url.length <= 500 && u.protocol === 'https:' && !!u.hostname && !['', '/'].includes(u.pathname) && !u.hash
      && !u.username && !u.password && !url.includes('#') && !u.pathname.includes('/./') && !u.pathname.includes('/../');
  }

  /** Reads an app's metadata document (when its client_id is one) and keeps it for an hour (a failure for a minute). */
  async ensureClient(clientId: unknown): Promise<void> {
    if (typeof clientId !== 'string' || !clientId.startsWith('https://') || !OAuth.cimdUrlOk(clientId)) return;
    const hit = this.cimd.get(clientId);
    if (hit && hit[0] > nowS()) return;
    let rec: Client | null = null;
    try { rec = await this.readMetadata(clientId); } catch { rec = null; }
    if (this.cimd.size > 500) for (const [k, v] of this.cimd) if (v[0] <= nowS()) this.cimd.delete(k);
    this.cimd.set(clientId, [nowS() + (rec ? CIMD_TTL : CIMD_FAIL_TTL), rec]);
  }

  private async readMetadata(url: string): Promise<Client> {
    const host = new URL(url).hostname;
    const f = this.hooks.fetch ?? fetch;
    let body: string;
    try {
      const r = await f(url, { headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(CIMD_DEADLINE_MS) });
      if (r.status !== 200) throw new OAuthError('invalid_client', `The app's details at ${host} could not be read (${r.status}).`);
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.length > CIMD_MAX_BYTES) throw new OAuthError('invalid_client', "The app's details document is too large.");
      body = new TextDecoder().decode(buf);
    } catch (e) {
      if (e instanceof OAuthError) throw e;
      throw new OAuthError('invalid_client', `Could not reach ${host} to read the app's details.`);
    }
    let doc: Record<string, unknown>;
    try { doc = JSON.parse(body); } catch { throw new OAuthError('invalid_client', "The app's details document is not JSON."); }
    const uris = doc && typeof doc === 'object' ? doc.redirect_uris : undefined;
    if (!doc || typeof doc !== 'object' || doc.client_id !== url) throw new OAuthError('invalid_client', "The app's details document names a different client.");
    if (!Array.isArray(uris) || !uris.length || uris.length > 20 || !uris.every(redirectOk)) throw new OAuthError('invalid_client', "The app's details document has no usable return address.");
    if ((doc.token_endpoint_auth_method || 'none') !== 'none') throw new OAuthError('invalid_client', 'Only public apps (token_endpoint_auth_method none) are supported.');
    return { name: String(doc.client_name || host).trim().slice(0, 80) || host, redirect_uris: uris as string[], auth: 'none',
      created: Math.floor(nowS()), cimd: true, host };
  }

  private clientAuth(form: Record<string, string>, basic: string): [string, Client] {
    let cid = form.client_id ?? '', secret = form.client_secret ?? '';
    if (basic.toLowerCase().startsWith('basic ')) {
      try {
        const raw = Buffer.from(basic.slice(6).trim(), 'base64').toString('utf8');
        const i = raw.indexOf(':');
        const [a, b] = i < 0 ? [raw, ''] : [raw.slice(0, i), raw.slice(i + 1)];
        cid = decodeURIComponent(a);
        secret = decodeURIComponent(b);
      } catch { throw new OAuthError('invalid_client', 'The client credentials could not be read.', 401); }
    }
    const rec = this.client(cid);
    if (!rec) throw new OAuthError('invalid_client', 'This app is not registered here (any more). Connect it again.', 401);
    if (rec.secret && !eq(h(secret || ''), rec.secret)) throw new OAuthError('invalid_client', 'The client secret is wrong.', 401);
    return [cid, rec];
  }

  // ------------------------------------------------------------------ authorize

  /** Every problem is an OAuthError shown as a page, never sent to the return address (mcpauth.check_authorize). */
  checkAuthorize(params: Record<string, string>, a: Addresses): [Client, Record<string, string>] {
    const rec = this.client(params.client_id ?? '');
    if (!rec) throw new OAuthError('invalid_client', 'KEVOS CAD does not know this app, or could not read its details. Remove the connector in your AI app and add it again.');
    const redirect = params.redirect_uri || (rec.redirect_uris.length === 1 ? rec.redirect_uris[0] : '');
    if (!rec.redirect_uris.includes(redirect)) throw new OAuthError('invalid_request', 'The app sent a return address it did not register.');
    const state = params.state ?? '';
    if (params.response_type !== 'code') throw new OAuthError('unsupported_response_type', 'The app asked for something other than a sign-in code (response_type=code).');
    const challenge = params.code_challenge ?? '';
    if (params.code_challenge_method !== 'S256' || !(challenge.length >= 43 && challenge.length <= 128)) {
      throw new OAuthError('invalid_request', 'The app did not protect the sign-in with PKCE (S256).');
    }
    const known = new Map<string, string>();
    for (const b of a.all) {
      for (const p of Object.keys(RESOURCES)) if (!known.has(canon(b + p))) known.set(canon(b + p), b + p);
      if (!known.has(canon(b))) known.set(canon(b), b + '/mcp');
    }
    const res = params.resource;
    if (res && !known.has(canon(res))) throw new OAuthError('invalid_target', 'The app asked to sign in to a different server.');
    const target = known.get(canon(res || '')) ?? a.base + '/mcp';
    const scope = params.scope || SCOPE;
    if (scope.split(/\s+/).filter(Boolean).some((s) => !['opensketch', 'openid', 'profile', 'email', 'offline_access'].includes(s))) {
      throw new OAuthError('invalid_scope', `The app asked for more than KEVOS CAD offers (scope ${SCOPE}).`);
    }
    return [rec, { client_id: params.client_id, redirect_uri: redirect, state, code_challenge: challenge, resource: target, scope: SCOPE }];
  }

  signRequest(req: Record<string, string>, userId: string): string {
    // the Python server's compact json.dumps of the request, u and exp, base64url without padding, then HMAC-SHA256 hex
    const payload = { ...req, u: userId, exp: Math.floor(nowS()) + CONSENT_TTL };
    const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return raw + '.' + createHmac('sha256', this.hooks.consentKey()).update(raw).digest('hex');
  }

  readRequest(blob: string, userId: string): Record<string, string> | null {
    const i = (blob || '').lastIndexOf('.');
    if (i < 0) return null;
    const raw = blob.slice(0, i), mac = blob.slice(i + 1);
    if (!eq(mac, createHmac('sha256', this.hooks.consentKey()).update(raw).digest('hex'))) return null;
    let d: Record<string, unknown>;
    try { d = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { return null; }
    if (Number(d.exp ?? 0) < nowS() || !eq(d.u ?? '', userId)) return null;
    return d as Record<string, string>;
  }

  issueCode(req: Record<string, string>, userId: string): string {
    const code = 'osk_' + urlsafe(32);
    const now = nowS();
    for (const [k, v] of this.codes) if (v.exp < now) this.codes.delete(k);
    this.codes.set(h(code), { ...(req as unknown as Code), user: userId, exp: now + CODE_TTL });
    return code;
  }

  // ------------------------------------------------------------------ tokens

  private newTokens(grantId: string) {
    const access = 'osa_' + urlsafe(32), refresh = 'osr_' + urlsafe(32);
    const now = Math.floor(nowS());
    const g = this.store.grants[grantId];
    g.refresh_prev = g.refresh ?? null;
    g.refresh_prev_until = now + REFRESH_GRACE;
    g.refresh = h(refresh);
    g.refresh_exp = now + REFRESH_TTL;
    this.store.access[h(access)] = { grant: grantId, exp: now + ACCESS_TTL };
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE };
  }

  token(form: Record<string, string>, basic = ''): Record<string, unknown> {
    const grantType = form.grant_type ?? '';
    const [cid, rec] = this.clientAuth(form, basic);
    if (grantType === 'authorization_code') {
      const key = h(form.code ?? '');
      const c = this.codes.get(key);
      this.codes.delete(key);
      if (!c || c.exp < nowS() || c.client_id !== cid) throw new OAuthError('invalid_grant', 'The sign-in code is wrong, used or expired. Connect again.');
      if (form.redirect_uri && form.redirect_uri !== c.redirect_uri) throw new OAuthError('invalid_grant', 'The return address does not match the sign-in.');
      const verifier = form.code_verifier ?? '';
      const calc = createHash('sha256').update(verifier).digest('base64url');
      if (!verifier || !eq(calc, c.code_challenge)) throw new OAuthError('invalid_grant', 'The PKCE code_verifier does not match.');
      if (form.resource && ![canon(c.resource), canon(c.resource.replace(/\/mcp$/, '')), canon(origin(c.resource))].includes(canon(form.resource))) {
        throw new OAuthError('invalid_target', 'This server only issues tokens for its own MCP endpoint.');
      }
      if (this.hooks.suspended(c.user)) throw new OAuthError('invalid_grant', 'This KEVOS CAD account is suspended. Ask your administrator.');
      if (!this.hooks.userExists(c.user)) throw new OAuthError('invalid_grant', 'That KEVOS CAD account no longer exists.');
      const d = this.store;
      const gid = 'osg_' + urlsafe(12);
      const now = Math.floor(nowS());
      const r = new URL(c.redirect_uri);
      const scheme = r.protocol.replace(':', '');
      const host = hostname(r) || scheme;
      for (const [k, g] of Object.entries(d.grants)) {
        if (g.user === c.user && (g.client_id === cid || (scheme === 'https' && !['localhost', '127.0.0.1', '::1'].includes(host)
            && g.name === rec.name && g.host === host))) delete d.grants[k];
      }
      d.grants[gid] = { user: c.user, client_id: cid, name: rec.name, host, resource: c.resource, created: now, last_used: now };
      const out = this.newTokens(gid);
      this.save();
      return out;
    }
    if (grantType === 'refresh_token') {
      const hh = h(form.refresh_token ?? ''), now = nowS();
      const d = this.store;
      let gid = Object.keys(d.grants).find((k) => d.grants[k].refresh && eq(d.grants[k].refresh, hh));
      if (!gid) gid = Object.keys(d.grants).find((k) => d.grants[k].refresh_prev && eq(d.grants[k].refresh_prev, hh) && (d.grants[k].refresh_prev_until ?? 0) > now);
      const g = gid ? d.grants[gid] : undefined;
      if (!g || g.client_id !== cid || (g.refresh_exp ?? 0) < now) throw new OAuthError('invalid_grant', 'This connection was ended or has expired. Connect again.');
      if (this.hooks.suspended(g.user)) throw new OAuthError('invalid_grant', 'This KEVOS CAD account is suspended. Ask your administrator.');
      if (!this.hooks.userExists(g.user)) {
        delete d.grants[gid!];
        this.save();
        throw new OAuthError('invalid_grant', 'That KEVOS CAD account no longer exists.');
      }
      const out = this.newTokens(gid!);
      g.last_used = Math.floor(now);
      this.save();
      return out;
    }
    throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }

  revoke(form: Record<string, string>, basic = ''): void {
    const [cid] = this.clientAuth(form, basic);
    const hh = h(form.token ?? '');
    const d = this.store;
    const gid = d.access[hh]?.grant ?? Object.keys(d.grants).find((k) => d.grants[k].refresh === hh || d.grants[k].refresh_prev === hh);
    if (gid && d.grants[gid]?.client_id === cid) {
      delete d.grants[gid];
      this.save();
    }
  }

  /** (valid, person id) for a Bearer token on the MCP endpoint (grants of "local"/"server" act as the owner). */
  userForAccess(tok: string): string | null {
    if (!tok || !tok.startsWith('osa_') || tok.length > 100) return null;
    const a = this.store.access[h(tok)];
    const now = nowS();
    if (!a || a.exp < now) return null;
    const g = this.store.grants[a.grant];
    if (!g || !this.hooks.userExists(g.user)) return null;
    if (now - (this.touched.get(a.grant) ?? 0) > TOUCH_EVERY) {
      this.touched.set(a.grant, now);
      g.last_used = Math.floor(now);
      this.save();
    }
    return g.user;
  }

  grantInfo(tok: string): { id: string; name: string } | null {
    if (!tok || !tok.startsWith('osa_') || tok.length > 100) return null;
    const a = this.store.access[h(tok)];
    const g = a ? this.store.grants[a.grant] : undefined;
    return g ? { id: a.grant, name: g.name || 'AI app' } : null;
  }

  grantsFor(userId: string) {
    return Object.entries(this.store.grants).filter(([, g]) => g.user === userId)
      .map(([k, g]) => ({ id: k, name: g.name, host: g.host ?? '', created: g.created, last_used: g.last_used ?? null }))
      .sort((x, y) => (y.last_used ?? 0) - (x.last_used ?? 0));
  }

  dropGrant(userId: string, grantId: string): boolean {
    const g = this.store.grants[grantId];
    if (!g || g.user !== userId) return false;
    delete this.store.grants[grantId];
    this.save();
    return true;
  }

  dropUser(userId: string): void {
    for (const [k, g] of Object.entries(this.store.grants)) if (g.user === userId) delete this.store.grants[k];
    this.save();
  }
}
