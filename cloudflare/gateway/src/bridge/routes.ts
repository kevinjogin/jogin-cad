import { compact, parse } from '../pyjson';
// The bridge's HTTP routes, as devicebridge.py's router and server.py's add-in link routes answer them.

import { gunzipSync } from 'node:zlib';
import { Bridge, BridgeAuthError, BridgeError, CHUNK_BYTES, iso, MAX_FILE, PAIR_LIMIT, PROTOCOL, ulid, WAIT, type Device } from './devices';
import { Gone, Link } from './swlink';
import { solveSketches } from '../tools/features';
import type { PublicUser } from '../auth/accounts';
import type { Pages } from '../auth/pages';
import contract from '../../contract/python-mcp.json';

/** catalog.title: the tool's title in plain words (History). */
const TITLES = (contract as unknown as { titles: Record<string, string> }).titles;
export const toolTitle = (tool: string | null) => (tool && TITLES[tool]) || tool || 'Command';

const NO_STORE = { 'cache-control': 'no-store' };

function ok(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...NO_STORE, 'kevos-server-time': iso() } });
}

function err(e: BridgeAuthError): Response {
  const category = e.status === 401 ? 'auth' : [409, 426].includes(e.status) ? 'transport' : 'input';
  return new Response(JSON.stringify({ v: PROTOCOL, type: 'error', error: { code: e.code, category, message: e.message, retryable: e.status === 409, hop: 'gateway' } }),
    { status: e.status, headers: { 'content-type': 'application/json', ...NO_STORE, 'kevos-server-time': iso() } });
}

/** The body as JSON; with keepFloats its result and error are read by pyjson.parse, so a float SOLIDWORKS sent (12.0)
 * is written back to the AI as Python writes it. */
async function readJson(request: Request, keepFloats = false): Promise<[Uint8Array, Record<string, unknown>]> {
  const raw = new Uint8Array(await request.arrayBuffer());
  let body: unknown;
  const textBody = new TextDecoder().decode(raw) || '{}';
  try { body = JSON.parse(textBody); } catch { throw new BridgeAuthError(400, 'INPUT_INVALID', 'The body must be JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BridgeAuthError(400, 'INPUT_INVALID', 'The body must be a JSON object.');
  if (keepFloats) withFloats(body as Record<string, unknown>, textBody);
  return [raw, body as Record<string, unknown>];
}

function withFloats(body: Record<string, unknown>, textBody: string): void {
  const py = parse(textBody) as Record<string, unknown>;
  for (const k of ['result', 'error']) if (k in py) body[k] = py[k];
}

export interface RouteContext {
  bridge: Bridge;
  link: Link;
  pages: Pages;
  base: string;
  user: PublicUser | null;
  ip: string;
  setupMode: boolean;
  version: string;
  /** auth.verify with the sign-in limits (the Companion's password pairing). */
  verifyPassword(email: string, password: string, ip: string): Promise<PublicUser | 'limited' | null>;
  rateOk(key: string, limit: number, windowS: number): boolean;
  release(): Record<string, unknown> | null;
}

export async function bridgeRoutes(request: Request, path: string, c: RouteContext): Promise<Response | null> {
  const m = request.method;
  const url = new URL(request.url);
  const q = url.searchParams;
  const b = c.bridge;

  // ---------------------------------------------------------------- the computers (protocol 2)
  if (path.startsWith('/v2/')) {
    try {
      if (path === '/v2/keys' && m === 'GET') { await b.key.ready(); return ok({ keys: [b.key.publicJwk] }); }
      if (path === '/v2/devices/pair/start' && m === 'POST') {
        const [, body] = await readJson(request);
        if (c.setupMode) throw new BridgeAuthError(403, 'FORBIDDEN', 'This KEVOS CAD server is not set up yet. Create the administrator account on its website, then pair this computer.');
        if (!c.rateOk('pair:' + c.ip, PAIR_LIMIT, 3600)) throw new BridgeAuthError(429, 'RATE_LIMITED', 'Too many pairing attempts from this network. Try again in an hour.');
        let out: Record<string, unknown>;
        try { out = await b.startPairing(body, c.ip); } catch (e) { if (e instanceof TypeError) throw new BridgeAuthError(400, 'INPUT_INVALID', e.message); throw e; }
        out.verification_uri = c.base + '/devices/pair';
        out.verification_uri_complete = c.base + '/devices/pair?code=' + out.user_code;
        return ok(out);
      }
      if (path === '/v2/devices/pair/poll' && m === 'POST') {
        const [raw] = await readJson(request);
        const pair = await b.authenticate(request, raw, true);
        const out = await b.pollPairing(pair);
        return ok(out, ['pending', 'approved'].includes(out.status as string) ? 200 : 410);
      }
      if (path === '/v2/devices/pair/password' && m === 'POST') {
        const [raw, body] = await readJson(request);
        const pair = await b.authenticate(request, raw, true);
        if (c.setupMode) throw new BridgeAuthError(403, 'FORBIDDEN', 'This KEVOS CAD server has no accounts yet. Its owner creates the first one on the website.');
        const email = String(body.email ?? '').trim().toLowerCase().slice(0, 200);
        const user = await c.verifyPassword(email, String(body.password ?? '').slice(0, 500), c.ip);
        if (user === 'limited') throw new BridgeAuthError(429, 'RATE_LIMITED', 'Too many sign-in attempts. Wait a few minutes and try again.');
        if (!user) throw new BridgeAuthError(401, 'INVALID_CREDENTIALS', 'The email or password is wrong.');
        if (user.suspended) throw new BridgeAuthError(403, 'ACCOUNT_SUSPENDED', 'This KEVOS CAD account is suspended. Ask your administrator.');
        if (pair.status !== 'pending' || pair.expires < Date.now() / 1000) throw new BridgeAuthError(410, 'PAIRING_CLOSED', 'This pairing expired or was already decided. Click Pair again.');
        try { b.approvePairing(user.id, pair.code, (body.name as string) ?? null); } catch (e) { throw new BridgeAuthError(410, 'PAIRING_CLOSED', (e as Error).message); }
        return ok(await b.pollPairing(b.pairing(pair.id)!));
      }
      if (path === '/v2/device/hello' && m === 'POST') {
        const [raw, body] = await readJson(request);
        return ok(await b.hello(await b.authenticate(request, raw), body));
      }
      if (path === '/v2/device/next' && m === 'GET') {
        let rec: Device;
        try {
          rec = await b.authenticate(request, new Uint8Array());
          const msgs = await b.next(rec, q.get('session') ?? '', Number(q.get('wait') ?? WAIT) || 0, request.signal);
          if (!msgs.length) return new Response(null, { status: 204, headers: { ...NO_STORE, 'kevos-server-time': iso() } });
          return ok({ v: PROTOCOL, type: 'gateway.messages', msg_id: ulid('msg'), sent_at: iso(), session_id: q.get('session') ?? '', server_time: iso(), messages: msgs });
        } catch (e) {
          if (e instanceof BridgeAuthError && e.status === 409) {
            const reason = ({ SESSION_RESTARTED: 'restarted', DEVICE_REVOKED: 'revoked' } as Record<string, string>)[e.code] ?? 'replaced';
            return new Response(JSON.stringify({ v: PROTOCOL, type: 'session.end', msg_id: ulid('msg'), sent_at: iso(), reason,
              error: { code: e.code, category: 'transport', message: e.message, retryable: true, hop: 'gateway' } }), { status: 409, headers: { 'content-type': 'application/json', ...NO_STORE } });
          }
          throw e;
        }
      }
      const posts: Record<string, (rec: Device, body: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>> = {
        '/v2/device/ack': (r, x) => b.ack(r, x), '/v2/device/progress': (r, x) => b.progress(r, x),
        '/v2/device/status': (r, x) => b.deviceStatus(r, x), '/v2/device/result': (r, x) => b.result(r, x),
        '/v2/device/solve': (r, x) => ({ solved: b.solve(r, x, (sk, ent) => solveSketches(sk, ent)) }),
      };
      if (posts[path] && m === 'POST') {
        const [raw, body] = await readJson(request, path === '/v2/device/result');
        if (path === '/v2/device/solve' && raw.length > 1024 * 1024) throw new BridgeAuthError(413, 'PAYLOAD_TOO_LARGE', 'At most 1 MiB of sketches.');
        return ok(await posts[path](await b.authenticate(request, raw), body));
      }
      if (path === '/v2/device/unpair' && m === 'POST') {
        const [raw] = await readJson(request);
        const rec = await b.authenticate(request, raw);
        b.revokeDevice(rec.owner, rec.id, 'This computer was unpaired.');
        return ok({ ok: true });
      }
      if (path === '/v2/device/file' && m === 'POST') {
        const command = q.get('command') ?? '';
        let kid = '';
        try {
          const auth = request.headers.get('authorization') ?? '';
          kid = String(JSON.parse(Buffer.from(auth.slice('KEVOS-Device '.length).trim().split('.')[0], 'base64url').toString('utf8')).kid ?? '');
        } catch { kid = ''; }
        const p = b.pending.get(command);
        if (!kid || !p || p.deviceId !== kid) throw new BridgeAuthError(401, 'UNAUTHENTICATED', 'No command of this computer waits for this file.');
        const data = new Uint8Array(await request.arrayBuffer());
        if (data.length > CHUNK_BYTES) throw new BridgeAuthError(413, 'PAYLOAD_TOO_LARGE', `A chunk is ${CHUNK_BYTES / 2 ** 20} MiB at most.`);
        const rec = await b.authenticate(request, data);
        return ok(await b.putChunk(rec, command, q.get('name') ?? '', Number(q.get('part') ?? 0), Number(q.get('parts') ?? 1), data));
      }
      const blobM = /^\/v2\/device\/blob\/([^/]+)$/.exec(path);
      if (blobM && m === 'GET') {
        const rec = await b.authenticate(request, new Uint8Array());
        try {
          const [data, filename] = await b.blobFor(rec, blobM[1]);
          return new Response(data, { headers: { 'content-type': 'application/octet-stream', ...NO_STORE, 'content-disposition': `attachment; filename="${filename}"`,
            'kevos-sha256': (await import('./jws')).sha256Hex(data) } });
        } catch (e) {
          if (e instanceof RangeError) throw new BridgeAuthError(404, 'INPUT_INVALID', 'No such file for this computer.');
          throw e;
        }
      }
      if (path === '/v2/bridge/update.json' && m === 'GET') {
        await b.authenticate(request, new Uint8Array());
        const rel = c.release();
        if (!rel) throw new BridgeAuthError(404, 'INPUT_INVALID', 'No KEVOS CAD for SOLIDWORKS release is published on this server.');
        return ok({ manifest_jws: await b.key.sign({ ...rel, type: 'kevos.update' }, 'kevos-update') });
      }
    } catch (e) {
      if (e instanceof BridgeAuthError) return err(e);
      throw e;
    }
    return null;
  }

  // ---------------------------------------------------------------- the add-in's direct link (protocol 1)
  if (path.startsWith('/mcp/sw/')) {
    const authz = request.headers.get('authorization') ?? '';
    const tok = authz.slice(0, 7).toLowerCase() === 'bearer ' ? authz.slice(7).trim() : '';
    const pid = c.link.resolve(tok);
    const swErr = (message: string, status: number, reason?: string) =>
      new Response(JSON.stringify(reason ? { error: message, reason } : { error: message }), { status, headers: { 'content-type': 'application/json', ...NO_STORE } });
    if (!pid) {
      const page = `your KEVOS CAD dashboard, ${c.base}`;
      return new Response(JSON.stringify({ detail: c.link.isRetired(tok) ? `A new SOLIDWORKS key was made, so this one stopped working. Paste the new key from ${page}`
        : `This SOLIDWORKS key is not valid. Copy the key again from ${page}` }), { status: 401, headers: { 'content-type': 'application/json' } });
    }
    try {
      if (path === '/mcp/sw/hello' && m === 'POST') {
        let info: unknown = {};
        try { info = await request.json(); } catch { info = {}; }
        return new Response(JSON.stringify(c.link.hello(pid, info && typeof info === 'object' ? info as Record<string, unknown> : {}, c.version)), { headers: { 'content-type': 'application/json', ...NO_STORE } });
      }
      if (path === '/mcp/sw/next' && m === 'GET') {
        const cmd = await c.link.next(pid, q.get('session') ?? '', Number(q.get('wait') ?? 25) || 0);
        if (!cmd) return new Response(null, { status: 204, headers: NO_STORE });
        return new Response(compact(cmd), { headers: { 'content-type': 'application/json', ...NO_STORE } });  // floats as Python writes them
      }
      if (path === '/mcp/sw/result' && m === 'POST') {
        let body: unknown;
        const textBody = await request.text();
        try { body = JSON.parse(textBody); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return swErr('The result must be a JSON object.', 400);
        withFloats(body as Record<string, unknown>, textBody);
        c.link.putResult(pid, String((body as Record<string, unknown>).session ?? ''), body as Record<string, unknown>);
        return Response.json({ ok: true });
      }
      if (path === '/mcp/sw/file' && m === 'POST') {
        let data = new Uint8Array(await request.arrayBuffer());
        if (data.length > MAX_FILE + 2 ** 20) return swErr('The file is too big (128 MiB at most).', 413);
        if (request.headers.get('x-opensketch-gzip') === '1' || (request.headers.get('content-encoding') ?? '').toLowerCase() === 'gzip') {
          try { data = new Uint8Array(gunzipSync(data, { maxOutputLength: MAX_FILE + 1 })); } catch (e) {
            return /maxOutputLength|buffer|too large/i.test(String(e)) ? swErr('The file is too big (128 MiB at most).', 413) : swErr('The gzip body arrived damaged.', 400);
          }
          if (data.length > MAX_FILE) return swErr('The file is too big (128 MiB at most).', 413);
        }
        try { return Response.json(c.link.putFile(pid, q.get('session') ?? '', q.get('id') ?? '', q.get('name') ?? '', data)); }
        catch (e) { if (e instanceof BridgeError) return swErr(e.message, 400); throw e; }
      }
      const blobM = /^\/mcp\/sw\/blob\/([^/]+)$/.exec(path);
      if (blobM && m === 'GET') {
        try {
          const [data, filename] = await c.link.blob(pid, blobM[1]);
          return new Response(data, { headers: { 'content-type': 'application/octet-stream', ...NO_STORE, 'content-disposition': `attachment; filename="${filename}"` } });
        } catch { return new Response(JSON.stringify({ detail: 'No such file' }), { status: 404, headers: { 'content-type': 'application/json' } }); }
      }
    } catch (e) {
      if (e instanceof Gone) return swErr(e.message, 409, e.reason);
      throw e;
    }
    return null;
  }

  // ---------------------------------------------------------------- the signed-in person's computers
  const u = c.user;
  if (!u) return null;
  if (path === '/api/devices' && m === 'GET') return Response.json({ devices: b.listDevices(u.id) });
  if (path === '/api/commands' && m === 'GET') return Response.json({ commands: b.recentCommands(u.id, Number(q.get('limit') ?? 50) || 50, toolTitle) });
  const dev = /^\/api\/devices\/([^/]+)$/.exec(path);
  if (dev && m === 'POST') {
    let body: Record<string, unknown> = {};
    try { body = await request.json() as Record<string, unknown>; } catch { body = {}; }
    try { return Response.json(b.setDevice(u.id, dev[1], (body.name as string) ?? null, (body.default as boolean) ?? null)); }
    catch (e) {
      if (e instanceof RangeError) return Response.json({ detail: 'No such computer.' }, { status: 404 });
      if (e instanceof TypeError) return Response.json({ detail: e.message }, { status: 400 });
      throw e;
    }
  }
  if (dev && m === 'DELETE') {
    return b.revokeDevice(u.id, dev[1]) ? Response.json({ ok: true }) : Response.json({ detail: 'No such computer.' }, { status: 404 });
  }
  if (path === '/devices/pair') {
    const html = (s: string, status = 200) => c.pages.html(s, status);
    const page = (code = '', pairing: ReturnType<Bridge['pairingByCode']> = null, error = '') => {
      const info = JSON.parse(pairing?.info || '{}');
      const sub = pairing ? 'Check that this code is the one your computer shows, then add it.' : 'Type the code the Companion shows on your computer.';
      const fields = [c.pages.field('code', 'Code', 'text', 'off', !pairing, code, 'Like ABCD-EFGH')];
      if (pairing) fields.push(c.pages.field('name', 'Name for this computer', 'text', '', true, pairing.name || '', [info.machine, info.os].filter(Boolean).join(' ').replace(/&/g, '&amp;').replace(/</g, '&lt;')));
      const links = pairing ? '<button name="decision" value="deny" formnovalidate class="ghost">Not my computer</button><div class="note center">Not added unless you choose Add this computer.</div>' : '';
      return c.pages.page('Add a computer', sub, '/devices/pair', fields, pairing ? 'Add this computer' : 'Continue', '/', error, links);
    };
    if (m === 'GET') {
      const code = q.get('code') ?? '';
      const p = code ? b.pairingByCode(code) : null;
      return html(page(p ? code : '', p, p || !code ? '' : 'That code is not valid or has expired.'));
    }
    if (m === 'POST') {
      const form = Object.fromEntries(new URLSearchParams(await request.text()));
      const code = form.code ?? '';
      const p = b.pairingByCode(code);
      if (form.decision === 'deny') { b.denyPairing(code); return html(c.pages.notice('Not added', 'That computer was not added.', 'Its code no longer works.')); }
      if (!p || p.status !== 'pending') return html(page('', null, 'That code is not valid or has expired. Start pairing again in the Companion.'), 400);
      if (!('name' in form)) return html(page(p.code, p));
      try {
        const done = b.approvePairing(u.id, p.code, form.name ?? null);
        return html(c.pages.notice('Computer added', `${done.name.replace(/&/g, '&amp;').replace(/</g, '&lt;')} is now on your account.`,
          'You can close this window. The Companion on that computer connects by itself.'));
      } catch (e) { return html(page('', null, (e as Error).message), 400); }
    }
  }
  return null;
}
