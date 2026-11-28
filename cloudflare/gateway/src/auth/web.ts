// The sign-in gate and its pages: auth.PasswordGate and its flows (login, logout, setup, sign-up, invites, early
// access), the private MCP address and the secrets behind it, in TypeScript (Option B).
//
// The gateway always runs where others can reach it, so it is never "open": without an account it is in setup mode,
// and /setup answers only the browser that opened /setup?key=<SETUP_KEY> (the Worker secret; cloudflare/mcp/src/setup.ts
// did the same in front of the Python server). Without SETUP_KEY an empty gateway stays closed.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getMeta, setMeta, type Sql } from '../db';
import { AccountError, type Accounts, type PublicUser } from './accounts';
import { esc, Pages } from './pages';

export const COOKIE = 'opensketch_session';
export const ACCOUNT_COOKIE = 'opensketch_user';
const SETUP_COOKIE = 'kevos_setup';
export const PUBLIC_FILES = ['/favicon.svg', '/favicon.ico'];
export const PUBLIC_DIRS = ['/fonts/', '/ui/'];
export const PUBLIC_PAGES = ['/overview', '/docs'];
const SUSPENDED = 'This account is suspended. Ask your administrator.';
const TOO_MANY = 'Too many tries. Wait a few minutes, then try again.';
const TOO_MANY_NEW = 'Too many new accounts from this network. Try again in an hour.';
const LIMIT = 8, WINDOW = 15 * 60, IP_WINDOW = 5 * 60, NEW_PER_HOUR = 30;
const NEW_PASSWORD_MINUTES = 30;
const OAUTH_PUBLIC = ['/oauth/register', '/oauth/token', '/oauth/revoke'];

export type Mode = 'accounts' | 'setup';

const sha = (t: string) => createHash('sha256').update(t).digest('hex');

function eq(a: unknown, b: unknown): boolean {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function cookie(request: Request, name: string): string {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim().replace(/^"(.*)"$/, '$1');
  }
  return '';
}

/** urllib.parse.quote(s) (safe "/"): every byte but letters, digits, _.-~ and / percent-encoded. */
export function pyQuote(s: string): string {
  return [...new TextEncoder().encode(s)].map((b) => {
    const c = String.fromCharCode(b);
    return /[A-Za-z0-9_.~\/-]/.test(c) ? c : '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }).join('');
}

/** auth._safe_next: only a path on this site. */
export function safeNext(n: string | null | undefined): string {
  n = n || '/';
  if ([...n].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) || n.includes('\\') || !n.startsWith('/') || n.startsWith('//')) return '/';
  return /^[a-z][a-z0-9+.-]*:/i.test(n) ? '/' : n;
}

/** auth._machine_path: paths AI apps and computers call (no cookies, their own keys). */
export function machinePath(path: string): boolean {
  return path === '/mcp' || path === '/mcp/' || path.startsWith('/mcp/') || OAUTH_PUBLIC.includes(path)
    || path === '/solidworks/mcp' || path === '/solidworks/mcp/' || path.startsWith('/solidworks/mcp/')
    || path.startsWith('/.well-known/oauth-') || path.startsWith('/v2/device/') || path.startsWith('/v2/devices/')
    || path.startsWith('/v2/bridge/') || path === '/v2/keys';
}

/** auth._same_origin: a browser request that changes something must come from this site's own pages. */
export function sameOrigin(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = request.headers.get('origin');
  if (origin && origin !== 'null') {
    try { return new URL(origin).host.toLowerCase() === (request.headers.get('host') ?? new URL(request.url).host).toLowerCase(); }
    catch { return false; }
  }
  return origin !== 'null';
}

/** auth._net: one client for the limits (an IPv6 address counts as its /64). */
export function net(ip: string): string {
  ip = (ip || '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4mapped) return v4mapped[1];
  if (!ip.includes(':')) return ip;
  // expand to 8 groups, keep the first 4
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [], t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const groups = tail !== undefined ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const g = groups.slice(0, 4).map((x) => parseInt(x || '0', 16).toString(16));
  return `${g.join(':')}::/64`;
}

/** The visitor's address: the Workers runtime sets CF-Connecting-IP on every request it receives. */
export function client(request: Request): string {
  return net(request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || '?');
}

function form(body: string): Record<string, string> {
  if (body.length > 20000) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(body)) if (!(k in out)) out[k] = v;
  return out;
}

export interface WebEnv {
  SETUP_KEY?: string;
  OPENSKETCH_MCP_TOKEN?: string;
}

export class Web {
  private readonly fails = new Map<string, number[]>();
  private readonly made = new Map<string, number[]>();
  private readonly newPasswords = new Map<string, [string, number]>();
  readonly pages: Pages;

  constructor(private readonly db: Sql, readonly accounts: Accounts, readonly base: string, private readonly env: WebEnv = {},
              googleOn: () => boolean = () => false) {
    this.pages = new Pages(base, googleOn);
  }

  // ------------------------------------------------------------------ secrets and the private address

  private secret(name: 'secret' | 'secret.keys'): string {
    let s = getMeta(this.db, name);
    if (!s) { s = randomBytes(32).toString('hex'); setMeta(this.db, name, s); }
    return s;
  }

  /** auth.data_secret(label) */
  dataSecret(label: string): Buffer {
    return createHmac('sha256', this.secret('secret.keys')).update(label).digest();
  }

  /** auth.mcp_token(): the server-wide private address key (the owner keeps it until asking for a new one). */
  mcpToken(): string {
    return this.env.OPENSKETCH_MCP_TOKEN || createHmac('sha256', this.secret('secret')).update('mcp').digest('hex').slice(0, 32);
  }

  private personToken(userId: string, n: number): string {
    return createHmac('sha256', this.dataSecret('mcp-address')).update(`${userId}:${n}`).digest('hex').slice(0, 32);
  }

  mcpTokenFor(user: PublicUser): string {
    const n = this.accounts.mcpCounter(user.id);
    return user.role === 'owner' && n === 0 ? this.mcpToken() : this.personToken(user.id, n);
  }

  /** auth.resolve_mcp: the person a private address key stands for, or null. */
  resolveMcp(token: string): PublicUser | null {
    if (!token || token.length > 200) return null;
    const owner = this.accounts.owner();
    if (!owner) return null;  // setup mode: no AI app until someone owns this server
    if (this.accounts.mcpCounter(owner.id) === 0 && eq(token, this.mcpToken())) return owner;
    const h = sha(token);
    for (const u of this.accounts.listUsers()) {
      const n = this.accounts.mcpCounter(u.id);
      if (u.role === 'owner' && n === 0) continue;
      if (eq(sha(this.personToken(u.id, n)), h)) return this.accounts.get(u.id);
    }
    return null;
  }

  // ------------------------------------------------------------------ mode, cookies

  mode(): Mode { return this.accounts.anyUsers() ? 'accounts' : 'setup'; }

  currentUser(request: Request): PublicUser | null {
    return this.mode() === 'accounts' ? this.accounts.sessionUser(cookie(request, ACCOUNT_COOKIE)) : null;
  }

  private secure(request: Request): string {
    return new URL(request.url).protocol === 'https:' || request.headers.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
  }

  accountCookie(request: Request, token: string): string {
    return `${ACCOUNT_COOKIE}=${token}; Path=/; Max-Age=${90 * 86400}; HttpOnly; SameSite=Lax${this.secure(request)}`;
  }

  private clear(name: string): string { return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`; }

  private passwordBy(f: Record<string, string>): string {
    const given = f.new_password ?? '', offered = f.suggested ?? '';
    return given && offered && eq(given, offered) ? 'suggested' : 'self';
  }

  private newAccountCookie(request: Request, u: PublicUser, f: Record<string, string>): string {
    const token = this.accounts.startSession(u.id);
    if (this.passwordBy(f) === 'suggested') this.holdNewPassword(token, f.new_password);
    return this.accountCookie(request, token);
  }

  holdNewPassword(session: string, pw: string): void {
    const now = Date.now() / 1000;
    for (const [k, [, until]] of this.newPasswords) if (until < now) this.newPasswords.delete(k);
    if (this.newPasswords.size < 1000) this.newPasswords.set(sha(session), [pw, now + NEW_PASSWORD_MINUTES * 60]);
  }

  newPasswordFor(request: Request, drop = false): string | null {
    const tok = cookie(request, ACCOUNT_COOKIE);
    if (!tok) return null;
    const k = sha(tok);
    const hit = this.newPasswords.get(k);
    if (drop || !hit || hit[1] < Date.now() / 1000) { this.newPasswords.delete(k); return null; }
    return hit[0];
  }

  // ------------------------------------------------------------------ limits

  private window(k: string): number { return k.startsWith('email:') ? WINDOW : IP_WINDOW; }

  private limited(...keys: string[]): boolean {
    const now = Date.now() / 1000;
    for (const k of keys) {
      const recent = (this.fails.get(k) ?? []).filter((t) => now - t < this.window(k));
      if (recent.length) this.fails.set(k, recent); else this.fails.delete(k);
      if (recent.length >= LIMIT) return true;
    }
    return false;
  }

  /** The Companion's password pairing: the sign-in page's limits, a wrong password slowed by a second. */
  async verifyLimited(email: string, password: string, ip: string): Promise<PublicUser | 'limited' | null> {
    const keys = ['ip:' + ip, 'email:' + email];
    if (this.limited(...keys)) return 'limited';
    const u = this.accounts.verify(email, password);
    if (u) return u;
    this.failed(...keys);
    await new Promise((r) => setTimeout(r, 1000));
    return null;
  }

  private failed(...keys: string[]): void {
    const now = Date.now() / 1000;
    if (this.fails.size > 5000) for (const [k, v] of this.fails) if (!v.length || now - v[v.length - 1] >= this.window(k)) this.fails.delete(k);
    for (const k of keys) this.fails.set(k, [...(this.fails.get(k) ?? []), now]);
  }

  private newAccountOk(request: Request): boolean {
    const now = Date.now() / 1000, k = client(request);
    const hits = (this.made.get(k) ?? []).filter((t) => now - t < 3600);
    if (hits.length >= NEW_PER_HOUR) { this.made.set(k, hits); return false; }
    this.made.set(k, [...hits, now]);
    return true;
  }

  // ------------------------------------------------------------------ the setup key

  private setupKey(): string | null {
    const k = (this.env.SETUP_KEY ?? '').trim();
    return k.length >= 16 ? k : null;
  }

  /** /setup only for the browser that opened /setup?key=<SETUP_KEY>; null to go on, with a cookie to set. */
  private guardSetup(request: Request): { refuse: Response | null; setCookie: string | null } {
    const key = this.setupKey();
    const refuse = () => new Response('KEVOS CAD is being set up by its owner. Open the setup address you were given.',
      { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
    if (!key) return { refuse: new Response('KEVOS CAD is not set up yet.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }), setCookie: null };
    const want = sha(key);
    const given = new URL(request.url).searchParams.get('key');
    if (given !== null) {
      if (!eq(sha(given), want)) return { refuse: refuse(), setCookie: null };
      return { refuse: null, setCookie: `${SETUP_COOKIE}=${want}; Path=/setup; Max-Age=1800; HttpOnly; SameSite=Strict${this.secure(request)}` };
    }
    return eq(cookie(request, SETUP_COOKIE), want) ? { refuse: null, setCookie: null } : { refuse: refuse(), setCookie: null };
  }

  // ------------------------------------------------------------------ the gate

  /**
   * auth.PasswordGate for one request: an answer of its own (a page, a redirect, a refusal), or null to let the app
   * answer, with the signed-in person (null for the public pages and machine paths).
   */
  async gate(request: Request): Promise<{ answer: Response } | { user: PublicUser | null }> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    if (path.split('/').some((s) => s === '.' || s === '..') || path.includes('//') || path.includes('\\')) {
      return { answer: Response.json({ error: 'Bad path.' }, { status: 400 }) };
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !machinePath(path) && !sameOrigin(request)) {
      return { answer: Response.json({ error: 'This request did not come from a KEVOS CAD page.' }, { status: 403 }) };
    }
    if (path === '/healthz' && (method === 'GET' || method === 'HEAD')) return { user: null };
    if (path === '/privacy' && (method === 'GET' || method === 'HEAD')) {
      return { answer: new Response(this.pages.privacy(this.signedInQuietly(request)), { headers: { ...this.pages.html('').headers, 'cache-control': 'no-cache' } }) };
    }
    const m = this.mode();
    if (['/login', '/setup', '/reset', '/logout', '/signup', '/access'].includes(path) || path.startsWith('/join/') || path.startsWith('/auth/google')) {
      return { answer: await this.page(path, request, m) };
    }
    if (machinePath(path)) return { user: null };
    if ((method === 'GET' || method === 'HEAD') && (PUBLIC_FILES.includes(path) || PUBLIC_DIRS.some((d) => path.startsWith(d)))) return { user: null };
    if (m === 'setup') {
      if ((method === 'GET' || method === 'HEAD') && (path === '/' || PUBLIC_PAGES.includes(path))) return { user: null };
      if (method === 'GET' && !path.startsWith('/api/')) return { answer: new Response(null, { status: 303, headers: { location: '/setup' } }) };
      return { answer: Response.json({ error: 'KEVOS CAD is not set up yet.' }, { status: 401 }) };
    }
    const user = this.currentUser(request);
    if (user) return { user };
    if ((method === 'GET' || method === 'HEAD') && (path === '/' || PUBLIC_PAGES.includes(path))) return { user: null };
    if (method === 'GET' && !path.startsWith('/api/')) {
      const nxt = path + url.search;
      return { answer: new Response(null, { status: 303, headers: { location: `/login?next=${pyQuote(nxt)}` } }) };
    }
    return { answer: Response.json({ error: 'Sign in to KEVOS CAD first.' }, { status: 401 }) };
  }

  signedInQuietly(request: Request): boolean {
    try { return this.currentUser(request) !== null; } catch { return false; }
  }

  private async page(path: string, request: Request, m: Mode): Promise<Response> {
    const url = new URL(request.url);
    const q = Object.fromEntries(url.searchParams);
    const post = request.method === 'POST';
    const f = post ? form(await request.text()) : {};
    const nxt = safeNext(f.next || q.next || '/');
    const html = (body: string, status = 200, extra: Record<string, string> = {}) => this.pages.html(body, status, extra);
    const go = (location: string, ...cookies: string[]) => {
      const h = new Headers({ location });
      for (const c of cookies) h.append('set-cookie', c);
      return new Response(null, { status: 303, headers: h });
    };

    if (path === '/logout') {
      const tok = cookie(request, ACCOUNT_COOKIE);
      if (tok) this.accounts.endSession(tok);
      return go('/login', this.clear(ACCOUNT_COOKIE), this.clear(COOKIE));
    }
    if (m === 'setup' && path !== '/setup') return go('/setup');
    if (path.startsWith('/auth/google')) return go('/login');  // Google sign-in: not in this build yet (optional)

    if (path === '/access') {
      if (!this.accounts.accessCode()) return html(this.pages.accessClosed(), 410);
      if (!post) {
        if (this.currentUser(request)) return go(nxt);
        return html(this.pages.access(nxt, '', (q.code ?? '').slice(0, 40)));
      }
      const ip = 'ip:' + client(request);
      if (this.limited(ip)) return html(this.pages.access(nxt, TOO_MANY), 429);
      if (!this.accounts.checkAccess(f.code ?? '')) {
        this.failed(ip);
        await new Promise((r) => setTimeout(r, 1000));
        return html(this.pages.access(nxt, 'That code is not right. Check it and try again.', (f.code ?? '').slice(0, 40)), 401);
      }
      if (!this.newAccountOk(request)) return html(this.pages.access(nxt, TOO_MANY_NEW), 429);
      try {
        const u = this.accounts.createTester();
        return go(nxt, this.accountCookie(request, this.accounts.startSession(u.id)));
      } catch (e) {
        return html(this.pages.access(nxt, (e as Error).message), 503);
      }
    }

    if (path === '/signup') {
      if (!this.accounts.settings().open_signup) return go('/login');
      if (!post) return html(this.pages.signup(nxt));
      if (!this.newAccountOk(request)) return html(this.pages.signup(nxt, TOO_MANY_NEW, f), 429);
      try {
        const u = this.accounts.signUp(f.email ?? '', f.name ?? '', f.new_password ?? '', undefined, this.passwordBy(f));
        return go(nxt, this.newAccountCookie(request, u, f));
      } catch (e) {
        if (!(e instanceof AccountError)) throw e;
        return html(this.pages.signup(nxt, e.message, f), 400);
      }
    }

    if (path.startsWith('/join/')) {
      const token = decodeURIComponent(path.slice('/join/'.length));
      if (!post) {
        if (!this.accounts.inviteValid(token)) return html(this.pages.join(token, 'This invite link has expired or was already used. Ask for a new one.'), 410);
        return html(this.pages.join(token));
      }
      try {
        const u = this.accounts.acceptInvite(token, f.email ?? '', f.name ?? '', f.new_password ?? '', undefined, this.passwordBy(f));
        return go('/', this.newAccountCookie(request, u, f));
      } catch (e) {
        if (!(e instanceof AccountError)) throw e;
        return html(this.pages.join(token, e.message, f), 400);
      }
    }

    if (path === '/setup') {
      if (m === 'accounts') return go('/login');
      const guard = this.guardSetup(request);
      if (guard.refuse) return guard.refuse;
      const extra: Record<string, string> = guard.setCookie ? { 'set-cookie': guard.setCookie } : {};
      if (!post) return html(this.pages.setup(nxt), 200, extra);
      try {
        const u = this.accounts.createOwner(f.email ?? '', f.name ?? '', f.new_password ?? '', this.passwordBy(f));
        if (f.open_signup === 'on') this.accounts.setOpenSignup(true);
        return go(nxt, this.newAccountCookie(request, u, f), this.clear(COOKIE));
      } catch (e) {
        if (!(e instanceof AccountError)) throw e;
        return html(this.pages.setup(nxt, e.message, f), 400);
      }
    }

    if (path === '/reset') return go('/login');

    // /login
    const opts = { openSignup: this.accounts.settings().open_signup, accessCode: !!this.accounts.accessCode() };
    if (!post) {
      if (this.currentUser(request)) return go(nxt);
      return html(this.pages.login(nxt, '', '', opts));
    }
    const keys = ['ip:' + client(request), 'email:' + (f.email ?? '').trim().toLowerCase()];
    if (this.limited(...keys)) return html(this.pages.login(nxt, TOO_MANY, f.email ?? '', opts), 429);
    const u = this.accounts.verify(f.email ?? '', f.password ?? '');
    if (!u) {
      this.failed(...keys);
      await new Promise((r) => setTimeout(r, 1000));
      return html(this.pages.login(nxt, 'The email or password is wrong.', f.email ?? '', opts), 401);
    }
    if (u.suspended) return html(this.pages.login(nxt, SUSPENDED, f.email ?? '', opts), 403);
    return go(nxt, this.accountCookie(request, this.accounts.startSession(u.id)));
  }
}

export { esc };
