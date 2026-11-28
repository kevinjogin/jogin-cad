// The signed-in app and the public pages (Phase B5): the Python server's own pages (app_pages.py, site.py), exported
// with the public address as a mark (contract/pages.json), and the account, admin and download APIs app.js calls
// (server.py). The static files (/ui/, /fonts/, favicons) are Workers static assets (wrangler.jsonc "assets"): they
// never wake the Durable Object.

import { createHash } from 'node:crypto';
import pages from '../contract/pages.json';
import { AccountError, INVITE_DAYS, MIN_PASSWORD, type Accounts, type PublicUser } from './auth/accounts';
import type { OAuth } from './auth/oauth';
import { PAGE_CSP, type Pages } from './auth/pages';
import type { Web } from './auth/web';
import type { Bridge } from './bridge/devices';
import type { Link } from './bridge/swlink';
import type { Files } from './files';

const P = pages as unknown as {
  base_mark: string;
  app: Record<string, { owner: string; member: string }>;
  admin: string;
  site: Record<'landing' | 'docs' | 'not_found', { signed_in: string; signed_out: string }>;
  http_mark: string;
  docs_http: { signed_in: string; signed_out: string };
  page_headers: Record<string, string>;
  public_headers: Record<string, string>;
};

/** The app's sections by path (server.py's routes). */
const SECTIONS: Record<string, string> = {
  '/dashboard': 'home', '/assistant': 'assistant', '/solidworks': 'solidworks', '/tools': 'tools', '/history': 'history', '/settings': 'settings',
};

const withBase = (html: string, base: string) => html.split(P.base_mark).join(base);
const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

/** server._text_page: an ETag (304 when unchanged), the page's own headers, the page policy and nosniff. */
function page(request: Request, body: string, headers: Record<string, string>, status = 200): Response {
  const etag = '"' + createHash('sha256').update(body).digest('hex').slice(0, 24) + '"';
  const h = { 'content-type': 'text/html; charset=utf-8', ...lower(headers), etag, vary: 'Accept-Encoding',
    'content-security-policy': PAGE_CSP, 'x-content-type-options': 'nosniff' };
  const tags = (request.headers.get('if-none-match') ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
  if (status === 200 && tags.includes(etag)) return new Response(null, { status: 304, headers: h });
  return new Response(request.method === 'HEAD' ? null : body, { status, headers: h });
}

export interface AppContext {
  request: Request;
  url: URL;
  path: string;
  method: string;
  user: PublicUser | null;
  /** The address the caller used (links, invites, the private address). */
  base: string;
  /** The connector address AI apps are given (OPENSKETCH_MCP_URL on the Python server). */
  mcpBase: string;
  accounts: Accounts;
  oauth: OAuth;
  web: Web;
  pages: Pages;
  bridge: Bridge;
  link: Link;
  files: Files;
  bucket: R2Bucket | null;
  /** KEVOS_INSTALLER_URL / KEVOS_DOWNLOADS_URL: where the installer is published. */
  installerUrl: string | null;
  downloadsUrl: string;
  /** The release record the computers are offered (bridge-release.json), or null. */
  release: () => Record<string, unknown> | null;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const detail = (text: string, status: number) => json({ detail: text }, status);

async function body(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = await request.json();
    return b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): v is string => typeof v === 'string';
const invalid = () => json({ detail: [{ type: 'missing', msg: 'Field required' }] }, 422);

/** A page, or null when the path is not one. */
export function appPages(c: AppContext): Response | null {
  if (c.method !== 'GET' && c.method !== 'HEAD') return null;
  const owner = c.user?.role === 'owner';
  const signedIn = c.user !== null;
  if (c.path === '/admin') {
    if (!owner) return new Response(null, { status: 303, headers: { location: '/dashboard' } });
    return page(c.request, withBase(P.admin, c.base), P.page_headers);
  }
  const section = SECTIONS[c.path] ?? (c.path === '/' && signedIn ? 'home' : null);
  if (section) return page(c.request, withBase(P.app[section][owner ? 'owner' : 'member'], c.base), P.page_headers);
  if (c.path === '/' || c.path === '/overview') return page(c.request, withBase(P.site.landing[signedIn ? 'signed_in' : 'signed_out'], c.base), P.public_headers);
  if (c.path === '/docs') {
    // site.docs names the server's own address only when it is https (else https://kevos.com)
    const who = signedIn ? 'signed_in' : 'signed_out';
    const html = withBase(c.base.startsWith('https://') ? P.site.docs[who] : P.docs_http[who].split(P.http_mark).join(c.base), c.base);
    return page(c.request, html, P.public_headers);
  }
  return null;
}

/** The branded 404 page for a browser (site.not_found), or null for a program (it gets JSON). */
export function notFoundPage(c: AppContext): Response | null {
  if (c.method !== 'GET' || !(c.request.headers.get('accept') ?? '').includes('text/html')) return null;
  if (['/api/', '/mcp', '/v2/', '/oauth/', '/.well-known/', '/solidworks/mcp'].some((p) => c.path.startsWith(p))) return null;
  return page(c.request, withBase(P.site.not_found[c.user ? 'signed_in' : 'signed_out'], c.base), P.public_headers, 404);
}

/** The account, admin and download APIs (server.py), or null when the path is not one of them. */
export async function appApi(c: AppContext): Promise<Response | null> {
  const { path, method, user, accounts } = c;
  const isOwner = !!user && user.role === 'owner';
  const ownerOnly = () => (isOwner ? null : detail('Only the owner can do this.', 403));
  const testers = () => accounts.listUsers().filter((u) => u.role === 'tester').length;
  const access = () => ({ ...accounts.accessSettings(), testers: testers(), link: `${c.base}/access` });

  if (path === '/api/account' && method === 'GET') {
    const m = c.web.mode();
    const out: Record<string, unknown> = { mode: m, user, can_setup: m === 'setup', google: false, ...accounts.settings() };
    if (isOwner && m === 'accounts') {
      out.users = accounts.listUsers();
      out.invites = accounts.listInvites();
      out.pending_invites = (out.invites as unknown[]).length;
      out.access = access();
    }
    return json(out);
  }
  if (path === '/api/account' && method === 'POST') {
    if (!user) return json({ error: 'Create an account first.' }, 400);
    const b = await body(c.request) ?? {};
    try {
      if (str(b.new_password) && b.new_password) accounts.setPassword(user.id, b.new_password, str(b.current_password) ? b.current_password : '');
      if (str(b.name) && b.name) accounts.rename(user.id, b.name);
    } catch (e) {
      if (e instanceof AccountError) return json({ error: e.message }, 400);
      throw e;
    }
    return json({ user: accounts.get(user.id), signed_out: !!b.new_password });
  }
  if (path === '/api/account/new-password') {
    if (method === 'GET') return json({ password: c.web.newPasswordFor(c.request) });
    if (method === 'DELETE') { c.web.newPasswordFor(c.request, true); return json({ ok: true }); }
  }
  if (path === '/api/account/keep' && method === 'POST') {
    const b = await body(c.request);
    if (!b || !str(b.email) || !str(b.password)) return invalid();
    if (!user || user.role !== 'tester') return json({ error: 'Only early-access accounts need this.' }, 400);
    try { return json({ user: accounts.keepTester(user.id, b.email, str(b.name) ? b.name : '', b.password) }); }
    catch (e) { if (e instanceof AccountError) return json({ error: e.message }, 400); throw e; }
  }
  if (path === '/api/account/settings' && method === 'POST') {
    const no = ownerOnly(); if (no) return no;
    const b = await body(c.request) ?? {};
    const out: Record<string, unknown> = {};
    if (typeof b.open_signup === 'boolean') Object.assign(out, accounts.setOpenSignup(b.open_signup));
    if (b.access_code !== undefined && b.access_code !== null || b.access_on !== undefined && b.access_on !== null) {
      try {
        accounts.setAccess(str(b.access_code) ? b.access_code : null, typeof b.access_on === 'boolean' ? b.access_on : null);
        out.access = access();
      } catch (e) { if (e instanceof AccountError) return json({ error: e.message }, 400); throw e; }
    }
    return json(Object.keys(out).length ? out : accounts.settings());
  }
  if (path === '/api/account/testers' && method === 'DELETE') {
    const no = ownerOnly(); if (no) return no;
    const gone = accounts.removeTesters();
    for (const uid of gone) await forget(c, uid);
    return json({ removed: gone.length });
  }
  if (path === '/api/account/google') {
    const no = ownerOnly(); if (no) return no;
    const state = { enabled: false, source: null, client_id: '', redirect_uri: `${c.base}/auth/google/callback`, updated: null };
    if (method === 'POST') return json({ error: 'Google sign-in is not available on this service yet.' }, 400);
    if (method === 'GET' || method === 'DELETE') return json(state);
  }
  if (path === '/api/account/invites') {
    const no = ownerOnly(); if (no) return no;
    if (method === 'GET') return json({ invites: accounts.listInvites() });
    if (method === 'POST') {
      const b = await body(c.request);
      const token = accounts.createInvite(user!.id, (b && str(b.note) ? b.note : '') || '');
      return json({ url: `${c.base}/join/${token}`, days: INVITE_DAYS, invites: accounts.listInvites() });
    }
  }
  const inv = /^\/api\/account\/invites\/([^/]+)$/.exec(path);
  if (inv && method === 'DELETE') {
    const no = ownerOnly(); if (no) return no;
    if (!accounts.revokeInvite(decodeURIComponent(inv[1]))) return detail('No such invite. It may have been used or expired.', 404);
    return json({ invites: accounts.listInvites() });
  }
  if (path === '/api/account/users' && method === 'POST') {
    const no = ownerOnly(); if (no) return no;
    const b = await body(c.request);
    if (!b || !str(b.email) || !str(b.password)) return invalid();
    try { return json({ user: accounts.createMember(b.email, str(b.name) ? b.name : '', b.password) }); }
    catch (e) { if (e instanceof AccountError) return json({ error: e.message }, 400); throw e; }
  }
  const um = /^\/api\/account\/users\/([^/]+)(\/password|\/suspend)?$/.exec(path);
  if (um) {
    const id = decodeURIComponent(um[1]);
    const no = ownerOnly(); if (no) return no;
    if (!um[2] && method === 'DELETE') {
      try { accounts.remove(id); } catch (e) { if (e instanceof AccountError) return json({ error: e.message }, 400); throw e; }
      await forget(c, id);
      for (const d of c.bridge.devicesFor(id)) c.bridge.revokeDevice(id, d.id, "This computer's account was removed from KEVOS CAD.");
      return json({ removed: id });
    }
    if (um[2] === '/password' && method === 'POST') {
      const b = await body(c.request);
      if (!b || !str(b.password)) return invalid();
      const target = accounts.getAny(id);
      if (!target) return detail('No such account.', 404);
      if (target.role === 'owner' || id === user!.id) return json({ error: 'Change your own password in Settings.' }, 400);
      try { accounts.setPassword(id, b.password, null, 'owner'); } catch (e) { if (e instanceof AccountError) return json({ error: e.message }, 400); throw e; }
      c.oauth.dropUser(id);
      return json({ ok: true });
    }
    if (um[2] === '/suspend' && method === 'POST') {
      const b = await body(c.request);
      if (!b || typeof b.suspended !== 'boolean') return invalid();
      let u: PublicUser;
      try { u = accounts.setSuspended(id, b.suspended); } catch (e) { if (e instanceof AccountError) return json({ error: e.message }, 400); throw e; }
      if (b.suspended) { c.link.drop(id, 'closed'); c.bridge.suspendPerson(id); }
      return json({ user: u });
    }
  }
  if (path === '/api/admin/people' && method === 'GET') {
    const no = ownerOnly(); if (no) return no;
    const people = accounts.listUsers().map((u) => {
      const devs = c.bridge.listDevices(u.id);
      return { ...u, computers: devs.length, online: devs.filter((d) => d.online).length, apps: c.oauth.grantsFor(u.id).map((g) => g.name) };
    });
    return json({ people, invites: accounts.listInvites(), settings: accounts.settings(), min_password: MIN_PASSWORD });
  }
  if (path === '/api/connect/new_address' && method === 'POST') {
    if (!user) return json({ error: 'Create an account first.' }, 400);
    accounts.newMcpAddress(user.id);
    return json({ mcp_url: `${c.mcpBase}/${c.web.mcpTokenFor(accounts.get(user.id)!)}` });
  }
  if (path === '/api/account/apps') {
    if (!user) return detail('Sign in first.', 401);
    if (method === 'GET') return json({ apps: c.oauth.grantsFor(user.id) });
    if (method === 'DELETE') { c.oauth.dropUser(user.id); return json({ apps: [] }); }
  }
  const app = /^\/api\/account\/apps\/([^/]+)$/.exec(path);
  if (app && method === 'DELETE') {
    if (!user) return detail('Sign in first.', 401);
    if (!c.oauth.dropGrant(user.id, decodeURIComponent(app[1]))) return detail('No such connection', 404);
    return json({ apps: c.oauth.grantsFor(user.id) });
  }
  // the add-in package (the direct link's manual installation) and the installer
  if (path === '/api/sw/download' && method === 'GET') {
    const o = c.bucket ? await c.bucket.get(ADDIN_KEY) : null;
    if (!o) return detail('The SOLIDWORKS add-in package is not on this server.', 404);
    return new Response(o.body, { headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="KEVOS-CAD-SOLIDWORKS-addin.zip"',
      'cache-control': 'no-cache', 'content-length': String(o.size) } });
  }
  if (path === '/download/solidworks' && method === 'GET') {
    return new Response(null, { status: 302, headers: { location: await installerUrl(c), 'cache-control': 'no-store' } });
  }
  if (path === '/download/solidworks.sha256' && method === 'GET') {
    return new Response(null, { status: 302, headers: { location: `${c.downloadsUrl}/${INSTALLER_NAME}.sha256`, 'cache-control': 'no-store' } });
  }
  return null;
}

export const INSTALLER_NAME = 'KEVOS-CAD-x64.msi';
/** The add-in package in R2 (the direct link's manual installation): published by the owner beside the installer. */
export const ADDIN_KEY = 'downloads/KEVOS-CAD-SOLIDWORKS-addin.zip';

/** server.installer_url: KEVOS_INSTALLER_URL, else the release the computers are offered, else the published one. */
async function installerUrl(c: AppContext): Promise<string> {
  if (c.installerUrl?.startsWith('https://')) return c.installerUrl;
  const rel = c.release();
  if (rel && typeof rel.msi_url === 'string' && rel.msi_url.startsWith('https://')) return rel.msi_url;
  return `${c.downloadsUrl}/${INSTALLER_NAME}`;
}

/** server._forget, and what the gateway keeps for a removed person: their link, AI apps and files. */
async function forget(c: AppContext, uid: string): Promise<void> {
  c.oauth.dropUser(uid);
  try { c.link.drop(uid, 'closed'); } catch { /* not connected */ }
  await c.files.forget(uid);
}

/** Whether the add-in package is published (GET /api/solidworks's download). */
export async function addinPublished(bucket: R2Bucket | null): Promise<boolean> {
  return !!bucket && (await bucket.head(ADDIN_KEY)) !== null;
}
