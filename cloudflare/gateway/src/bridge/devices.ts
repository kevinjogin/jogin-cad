// The device bridge (protocol 2, docs/BRIDGE-PROTOCOL.md): opensketch/devicebridge.py in TypeScript (Option B).
//
// Registered Windows computers run SOLIDWORKS commands for their owner through the Companion and the add-in. The same
// security model: a device is an EC P-256 key pair made on the computer; every device request carries
// `Authorization: KEVOS-Device <JWS>` over the method, path and query, a time, a one-time id and the body's SHA-256;
// every command is a JWS signed by the gateway's command key (pinned by the Companion at pairing), for one device,
// with an expiry, run at most once. Devices, pairings and every command (audit and late results) are in the Durable
// Object's SQLite; live sessions and waiting tool calls in memory (after a restart, unfinished commands are marked
// unknown). Files the add-in sends (chunks) go to R2 when the bucket is bound, else memory (tests).

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { one, type Sql } from '../db';
import { compact, parse } from '../pyjson';
import { b64u, canon, jwsParts, jwsVerify, publicKey, sha256Hex, thumbprint, type SigningKey } from './jws';

export const PROTOCOL = '2.0';
export const WAIT = 25;
export const ONLINE = 70;
const ACK_TIMEOUT = 10;
const MAX_ATTEMPTS = 5;
const SKEW = 120;
const JTI_KEEP = 2 * SKEW + 60;
export const MAX_COMMAND_BYTES = 1024 * 1024;
export const CHUNK_BYTES = 32 * 1024 * 1024;
export const MAX_FILE = 128 * 1024 * 1024;
const MAX_FILES_PER_CMD = 256 * 1024 * 1024;
const MAX_START_WINDOW = 900;
const PAIR_TTL = 600;
const PAIR_INTERVAL = 3;
export const PAIR_LIMIT = 20;
const NAME_MAX = 60;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_CHARS = 'BCDFGHJKLMNPQRSTVWXZ23456789';

export const OPS: Record<string, [string, string]> = {
  ping: ['none', 'low'], status: ['read', 'low'], read: ['read', 'low'], read_drawing: ['read', 'low'],
  geometry: ['file_out', 'low'], screenshot: ['read', 'low'], export: ['file_out', 'medium'],
  open_document: ['open', 'low'], create_document: ['create', 'low'], save: ['save', 'medium'],
  import: ['create', 'low'], add_features: ['modify', 'low'], batch: ['modify', 'low'],
  insert_component: ['modify', 'low'], add_mate: ['modify', 'low'], set_parameter: ['modify', 'low'],
  set_equation: ['modify', 'low'], delete: ['delete', 'high'], undo: ['modify', 'high'],
  create_drawing: ['create', 'medium'], edit_drawing: ['modify', 'medium'],
  // the KEVOS CAD Engine beside the Companion (docs/BRIDGE-PROTOCOL.md, section 10): its SOLIDWORKS work goes to the
  // add-in as sub-commands, each checked there as any command is
  engine: ['read', 'low'],
};
/** The engine protocol this gateway speaks. */
export const ENGINE_PROTOCOL = 1;
const ENGINE_CREATES = new Set(['sw_standard_part', 'sw_selftest']);

/** A computer's engine announcement (hello and status), kept only when well formed. */
export function cleanEngine(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const e = v as Record<string, unknown>;
  if (typeof e.protocol !== 'number' || typeof e.version !== 'string' || e.version.length > 20) return null;
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((i) => typeof i === 'string' && i.length <= 40).slice(0, 20) : []);
  return { version: e.version, protocol: e.protocol, jobs: list(e.jobs), tools: list(e.tools) };
}
export const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired', 'rejected', 'denied', 'unknown']);

export function riskOf(op: string, params: Record<string, unknown>): string {
  const risk = (OPS[op] ?? ['modify', 'high'])[1];
  if (op === 'delete' && params.dry_run) return 'low';
  if ((op === 'save' && params.path) || (op === 'create_drawing' && params.overwrite) || (op === 'set_parameter' && params.remove)
      || (op === 'edit_drawing' && Array.isArray(params.actions) && params.actions.some((a) => a && typeof a === 'object' && (a as { do?: unknown }).do === 'delete'))) {
    return 'high';
  }
  return risk;
}

/** swbridge.BridgeError: a command that did not reach SOLIDWORKS or did not come back. */
export class BridgeError extends Error {
  constructor(message: string, readonly code: string | null = null) { super(message); }
}

export class BridgeAuthError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const nowS = () => Date.now() / 1000;
const FILE_KEEP_S = 600;

export function ulid(prefix: string): string {
  let n = (BigInt(Date.now()) << 80n) | BigInt('0x' + randomBytes(10).toString('hex'));
  const out: string[] = [];
  for (let i = 0; i < 26; i++) { out.push(CROCKFORD[Number(n & 31n)]); n >>= 5n; }
  return prefix + '_' + out.reverse().join('');
}

/** devicebridge.iso: 2026-11-28T01:55:00.123Z */
export function iso(t: number = nowS()): string {
  return new Date(Math.floor(t * 1000)).toISOString();
}

const parseIso = (s: string) => Date.parse(s) / 1000;

export type Device = { id: string; owner: string; name: string; jwk: string; jkt: string; created: number; last_seen: number | null;
  revoked: number | null; is_default: number; info: string | null };
type Pairing = { id: string; code: string; jwk: string; jkt: string; name: string | null; info: string | null; created: number;
  expires: number; status: string; device_id: string | null; owner: string | null; ip: string | null };
type Command = { id: string; device_id: string; owner: string; tool: string; op: string; effect: string; risk: string; params_sha256: string;
  status: string; created: number; expires: number; updated: number; attempts: number; history: string; result: string | null;
  error: string | null; correlation: string; client: string };

class Waiter {
  private wakers = new Set<() => void>();
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.wakers.delete(done); resolve(); };
      const t = setTimeout(done, ms);
      this.wakers.add(done);
    });
  }
  poke(): void { for (const w of [...this.wakers]) w(); }
}

class DeviceSession {
  readonly id = ulid('ses');
  readonly started = nowS();
  lastSeen = nowS();
  instances: Record<string, unknown>[];
  paused: boolean;
  engine: Record<string, unknown> | null;
  queue: Record<string, unknown>[] = [];
  closed: [string, string] | null = null;
  readonly waiter = new Waiter();
  constructor(readonly deviceId: string, readonly owner: string, readonly hello: Record<string, unknown>) {
    this.instances = Array.isArray(hello.instances) ? (hello.instances as Record<string, unknown>[]) : [];
    this.paused = !!hello.paused;
    this.engine = cleanEngine(hello.engine);
  }
  alive(): boolean { return this.closed === null && nowS() - this.lastSeen < ONLINE; }
  poke(): void { this.waiter.poke(); }
}

type Settle = { resolve: (v: [Record<string, unknown>, Files]) => void; reject: (e: unknown) => void; done: boolean };

class Pending {
  status = 'queued';
  attempts = 0;
  deliveredAt = 0;
  history: Record<string, unknown>[] = [];
  progress: Record<string, unknown> | null = null;
  waitingFor: string | null = null;
  readonly blobs: Set<string>;
  waiting = true;
  constructor(readonly payload: Record<string, unknown>, readonly jws: string, readonly settle: Settle) {
    this.blobs = new Set(((payload.files_in as { blob_id: string }[]) ?? []).map((f) => f.blob_id));
  }
  get id(): string { return this.payload.command_id as string; }
  get deviceId(): string { return this.payload.device_id as string; }
}

/** A file SOLIDWORKS sent for a command: in R2 (or memory), read when a tool needs it. */
/** A file SOLIDWORKS sent: its bytes whole, or piece by piece (the parts as they lie in R2) for big files. */
export interface FileRef { name: string; size: number; bytes(): Promise<Uint8Array>; chunks?(): AsyncIterable<Uint8Array> }
export type Files = Record<string, FileRef>;

/** Where command files and the files for SOLIDWORKS live. */
export interface FileStore {
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  list(prefix: string): Promise<{ key: string; size: number }[]>;
  delete(prefix: string): Promise<void>;
}

export function memoryFiles(): FileStore {
  const m = new Map<string, Uint8Array>();
  return {
    async put(k, d) { m.set(k, d); },
    async get(k) { return m.get(k) ?? null; },
    async list(p) { return [...m].filter(([k]) => k.startsWith(p)).map(([key, v]) => ({ key, size: v.length })); },
    async delete(p) { for (const k of [...m.keys()]) if (k.startsWith(p)) m.delete(k); },
  };
}

export function r2Files(bucket: R2Bucket, root = 'bridge-files/'): FileStore {
  return {
    async put(k, d) { await bucket.put(root + k, d); },
    async get(k) { const o = await bucket.get(root + k); return o ? new Uint8Array(await o.arrayBuffer()) : null; },
    async list(p) {
      const out: { key: string; size: number }[] = [];
      let cursor: string | undefined;
      do {
        const r = await bucket.list({ prefix: root + p, cursor });
        for (const o of r.objects) out.push({ key: o.key.slice(root.length), size: o.size });
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
      return out;
    },
    async delete(p) { const keys = (await this.list(p)).map((o) => root + o.key); if (keys.length) await bucket.delete(keys); },
  };
}

/** The files the AI app sent for SOLIDWORKS (swbridge's blobs), kept by the direct link. */
export interface Blobs {
  ref(blobId: string): { size: number; sha256: string; filename: string; pid: string; expires: number } | null;
  data(blobId: string): Promise<Uint8Array | null>;
}

export interface BridgeHooks {
  /** accounts.get_any(id) */
  person(id: string): { id: string; name: string; email: string; suspended: boolean } | null;
  /** The person's private address key (never sent on in a command). */
  privateKey(id: string): string | null;
  setupMode(): boolean;
  /** A new device was paired, a session closed, a command finished (for status reports). */
  changed?(): void;
}

const FILE_NAME = /^[^/\\\x00-\x1f]{1,120}$/;
const SECRET_KEYS = new Set(['password', 'passwd', 'secret', 'apikey', 'accesstoken', 'refreshtoken', 'authorization', 'cookie',
  'privatekey', 'clientsecret', 'bearertoken']);
const SECRET_VALUES = /(oss_[0-9a-f]{40}|Bearer\s+[A-Za-z0-9._~+/=-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.|-----BEGIN [A-Z ]*PRIVATE KEY-----|KEVOS-Device\s)/;

export class Bridge {
  readonly sessions = new Map<string, DeviceSession>();
  readonly pending = new Map<string, Pending>();
  private readonly jti = new Map<string, number>();

  constructor(private readonly db: Sql, readonly key: SigningKey, private readonly files: FileStore,
              private readonly blobs: Blobs, private readonly hooks: BridgeHooks) {
    // a restart forgets waiting tool calls: what was unfinished is marked, never run again
    const t = nowS();
    for (const r of db.all<Command>(`SELECT id, history FROM commands WHERE status NOT IN (${[...TERMINAL].map(() => '?').join(',')})`, ...TERMINAL)) {
      const hist = [...JSON.parse(r.history || '[]'), { status: 'unknown', at: iso(t), hop: 'gateway', note: 'the server restarted while it was open' }];
      db.run("UPDATE commands SET status='unknown', updated=?, history=? WHERE id=?", t, JSON.stringify(hist), r.id);
    }
  }

  private note(p: Pending, status: string, hop = 'gateway', note: string | null = null): void {
    p.status = status;
    p.history.push(Object.fromEntries(Object.entries({ status, at: iso(), hop, note }).filter(([, v]) => v !== null)));
    this.db.run('UPDATE commands SET status=?, updated=?, attempts=?, history=? WHERE id=?', status, nowS(), p.attempts, JSON.stringify(p.history.slice(-50)), p.id);
    if (TERMINAL.has(status)) this.hooks.changed?.();
  }

  private resolve(p: Pending, value: [Record<string, unknown>, Files] | null, err?: unknown): void {
    if (p.settle.done) return;
    p.settle.done = true;
    if (err !== undefined) p.settle.reject(err); else p.settle.resolve(value!);
  }

  // ------------------------------------------------------------------ devices

  devicesFor(pid: string, includeRevoked = false): Device[] {
    return this.db.all<Device>(`SELECT * FROM devices WHERE owner=?${includeRevoked ? '' : ' AND revoked IS NULL'} ORDER BY created`, pid);
  }

  private instanceOut(i: Record<string, unknown>): Record<string, unknown> {
    const rev = String(i.sw_revision ?? '');
    const m = /^(\d+)\./.exec(rev);
    const year = m && Number(m[1]) > 20 ? Number(m[1]) + 1992 : null;
    const docs = (i.docs as Record<string, unknown>[]) ?? [];
    const active = docs.find((d) => d.active);
    return {
      instance_id: i.instance_id ?? null, solidworks: year ? `SOLIDWORKS ${year}` : 'SOLIDWORKS', sw_revision: rev,
      addin_version: i.addin_version ?? null, documents_open: docs.length, active_document: (active?.path ?? active?.title) ?? null,
      busy: !!i.busy, ready: !!i.ui_responsive && !i.modal_dialog && !i.busy, modal_dialog: !!i.modal_dialog,
    };
  }

  deviceOut(r: Device): Record<string, unknown> {
    const s = this.sessions.get(r.id);
    const online = !!(s && s.alive());
    const info = JSON.parse(r.info || '{}');
    const last = s ? s.lastSeen : (r.last_seen ?? r.created);
    const out: Record<string, unknown> = {
      id: r.id, name: r.name, online, default: !!r.is_default, created: iso(r.created), last_seen_s: Math.round((nowS() - last) * 10) / 10,
      companion_version: info.companion_version ?? null, os: info.os ?? null, installations: info.installations ?? [],
    };
    if (s) {
      out.paused = s.paused;
      out.solidworks = online ? s.instances.map((i) => this.instanceOut(i)) : [];
      if (!online && s.closed) out.note = s.closed[1];
    }
    return out;
  }

  listDevices(pid: string): Record<string, unknown>[] { return this.devicesFor(pid).map((r) => this.deviceOut(r)); }

  private online(r: Device): boolean { const s = this.sessions.get(r.id); return !!(s && s.alive()); }
  private hasSolidworks(r: Device): boolean { const s = this.sessions.get(r.id); return !!(s && s.alive() && s.instances.length); }

  /** The computer a command goes to, or null (none online: the add-in's direct link, if any). */
  pick(pid: string, device: string | null): Device | null {
    const rows = this.devicesFor(pid);
    if (device) {
      const want = String(device).trim().toLowerCase();
      if (['legacy', 'addin', 'v1'].includes(want)) return null;
      const hit = rows.filter((r) => r.id.toLowerCase() === want || r.name.toLowerCase() === want);
      if (!hit.length) throw new BridgeError(`No computer named ${pyStr(device)}. Your computers: ${rows.map((r) => r.name).join(', ') || 'none yet'}.`, 'DEVICE_UNKNOWN');
      const r = hit[0];
      if (!this.online(r)) {
        const s = this.sessions.get(r.id);
        const why = s?.closed ? s.closed[1] : 'Turn it on and sign in to Windows; the Companion connects by itself.';
        throw new BridgeError(`The computer ${r.name} is offline. ${why}`, 'DEVICE_OFFLINE');
      }
      return r;
    }
    const online = rows.filter((r) => this.online(r));
    if (!online.length) return null;
    if (online.length === 1) return online[0];
    const withSw = online.filter((r) => this.hasSolidworks(r));
    if (withSw.length === 1) return withSw[0];
    const def = (withSw.length ? withSw : online).filter((r) => r.is_default);
    if (def.length === 1) return def[0];
    throw new BridgeError(`Several computers are connected (${(withSw.length ? withSw : online).map((r) => r.name).join(', ')}). Pass device="<name>" to choose one, or set a `
      + 'default computer on the KEVOS CAD dashboard.', 'DEVICE_AMBIGUOUS');
  }

  statusFor(pid: string, device: string | null): Record<string, unknown> {
    const rows = this.devicesFor(pid);
    if (!rows.length) return { devices: [] };
    const out: Record<string, unknown> = { devices: rows.map((r) => this.deviceOut(r)) };
    try {
      const r = this.pick(pid, device);
      if (r) out.selected = this.deviceOut(r);
    } catch (e) {
      if (!(e instanceof BridgeError)) throw e;
      out.error = e.message;
      out.code = e.code;
    }
    return out;
  }

  instanceFor(pid: string, device: string | null): Record<string, unknown> | null {
    let r: Device | null;
    try { r = this.pick(pid, device); } catch { return null; }
    const s = r ? this.sessions.get(r.id) : undefined;
    if (!s || !s.instances.length) return null;
    return s.instances.find((i) => ((i.docs as { active?: boolean }[]) ?? []).some((d) => d.active)) ?? s.instances[0];
  }

  setDevice(pid: string, id: string, name: string | null, def: boolean | null): Record<string, unknown> {
    const r = one<Device>(this.db, 'SELECT * FROM devices WHERE id=? AND owner=? AND revoked IS NULL', id, pid);
    if (!r) throw new RangeError(id);
    if (name !== null && name !== undefined) {
      const n = cleanName(name);
      if (!n) throw new TypeError('Give the computer a name.');
      this.db.run('UPDATE devices SET name=? WHERE id=?', n, id);
    }
    if (def !== null && def !== undefined) {
      if (def) this.db.run('UPDATE devices SET is_default=0 WHERE owner=?', pid);
      this.db.run('UPDATE devices SET is_default=? WHERE id=?', def ? 1 : 0, id);
    }
    return this.deviceOut(one<Device>(this.db, 'SELECT * FROM devices WHERE id=?', id)!);
  }

  revokeDevice(pid: string, id: string, why = 'This computer was removed from your KEVOS CAD account.'): boolean {
    const r = one<Device>(this.db, 'SELECT id FROM devices WHERE id=? AND owner=? AND revoked IS NULL', id, pid);
    if (!r) return false;
    this.db.run('UPDATE devices SET revoked=? WHERE id=?', nowS(), id);
    this.endSession(id, 'revoked', why);
    return true;
  }

  endSession(deviceId: string, reason: string, message: string): void {
    const s = this.sessions.get(deviceId);
    if (s) { s.closed = [reason, message]; s.poke(); this.hooks.changed?.(); }
    for (const p of [...this.pending.values()].filter((p) => p.deviceId === deviceId)) {
      if (TERMINAL.has(p.status)) continue;
      this.note(p, p.status === 'running' ? 'unknown' : 'failed', 'gateway', message);
      const code = ({ revoked: 'DEVICE_REVOKED', suspended: 'ACCOUNT_SUSPENDED' } as Record<string, string>)[reason] ?? 'SESSION_REPLACED';
      this.resolve(p, null, new BridgeError(message, code));
    }
  }

  suspendPerson(userId: string): void {
    for (const d of this.devicesFor(userId)) this.endSession(d.id, 'suspended', 'This KEVOS CAD account is suspended. Ask your administrator.');
  }

  // ------------------------------------------------------------------ pairing

  async startPairing(body: Record<string, unknown>, ip: string): Promise<Record<string, unknown>> {
    const j = body.public_jwk as Record<string, string>;
    await publicKey(j).catch((e) => { throw new TypeError(e instanceof Error ? e.message : String(e)); });
    const jwk = { kty: 'EC', crv: 'P-256', x: j.x, y: j.y };
    const jkt = thumbprint(jwk);
    if (one(this.db, 'SELECT id FROM devices WHERE jkt=?', jkt)) throw new TypeError('This key is already registered. Make a new device key to pair again.');
    const name = cleanName(body.name) || 'Windows computer';
    const info = Object.fromEntries(['machine', 'os', 'companion_version'].filter((k) => body[k]).map((k) => [k, String(body[k]).slice(0, 120)]));
    const t = nowS();
    this.db.run('DELETE FROM pairings WHERE expires < ?', t - 3600);
    const pid = ulid('par');
    for (let i = 0; i < 20; i++) {
      let code = Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
      code = code.slice(0, 4) + '-' + code.slice(4);
      if (one(this.db, 'SELECT 1 AS x FROM pairings WHERE code=?', code)) continue;
      this.db.run('INSERT INTO pairings (id, code, jwk, jkt, name, info, created, expires, status, ip) VALUES (?,?,?,?,?,?,?,?,?,?)',
        pid, code, JSON.stringify(jwk), jkt, name, JSON.stringify(info), t, t + PAIR_TTL, 'pending', ip);
      return { pair_id: pid, user_code: code, expires_in: PAIR_TTL, interval: PAIR_INTERVAL };
    }
    throw new Error('could not make a pairing code');
  }

  pairingByCode(code: string): Pairing | null {
    const c = String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== 8) return null;
    const r = one<Pairing>(this.db, 'SELECT * FROM pairings WHERE code=?', c.slice(0, 4) + '-' + c.slice(4));
    return r && r.expires >= nowS() ? r : null;
  }

  pairing(id: string): Pairing | null { return one<Pairing>(this.db, 'SELECT * FROM pairings WHERE id=?', id) ?? null; }

  approvePairing(pid: string, code: string, name: string | null = null): { device_id: string; name: string } {
    const r = this.pairingByCode(code);
    if (!r || r.status !== 'pending') throw new TypeError('That code is not valid or has expired. Start pairing again in the Companion.');
    const did = ulid('dev');
    let n = cleanName(name) || r.name || 'Windows computer';
    const taken = new Set(this.devicesFor(pid).map((x) => x.name.toLowerCase()));
    const base = n;
    for (let k = 2; taken.has(n.toLowerCase()); k++) n = `${base} (${k})`;
    const first = !this.devicesFor(pid).length;
    this.db.run('INSERT INTO devices (id, owner, name, jwk, jkt, created, last_seen, is_default, info) VALUES (?,?,?,?,?,?,?,?,?)',
      did, pid, n, r.jwk, r.jkt, nowS(), null, first ? 1 : 0, r.info);
    this.db.run("UPDATE pairings SET status='approved', device_id=?, owner=? WHERE id=?", did, pid, r.id);
    this.hooks.changed?.();
    return { device_id: did, name: n };
  }

  denyPairing(code: string): void {
    const r = this.pairingByCode(code);
    if (r && r.status === 'pending') this.db.run("UPDATE pairings SET status='denied' WHERE id=?", r.id);
  }

  async pollPairing(p: Pairing): Promise<Record<string, unknown>> {
    if (p.status === 'pending') return p.expires < nowS() ? { status: 'expired' } : { status: 'pending', interval: PAIR_INTERVAL };
    if (p.status === 'approved') {
      const d = one<Device>(this.db, 'SELECT * FROM devices WHERE id=?', p.device_id);
      if (!d || d.revoked) return { status: 'denied' };
      const owner = this.hooks.person(d.owner);
      await this.key.ready();
      return { status: 'approved', device_id: d.id, device_name: d.name, account: owner?.name || owner?.email || 'this server', gateway_jwk: this.key.publicJwk };
    }
    return { status: p.status };
  }

  // ------------------------------------------------------------------ device proofs

  async authenticate(request: Request, body: Uint8Array, pairing = false): Promise<Device & Pairing> {
    const authz = request.headers.get('authorization') ?? '';
    if (!authz.startsWith('KEVOS-Device ')) throw new BridgeAuthError(401, 'UNAUTHENTICATED', 'This request is not signed by a registered computer.');
    const compact = authz.slice('KEVOS-Device '.length).trim();
    let header: Record<string, unknown>;
    try { header = jwsParts(compact).header; } catch { throw new BridgeAuthError(401, 'DPOP_INVALID', 'The device proof is malformed.'); }
    if (header.typ !== 'kevos-proof' || header.alg !== 'ES256') throw new BridgeAuthError(401, 'DPOP_INVALID', 'The device proof has the wrong type.');
    const kid = String(header.kid ?? '');
    let rec: (Device & Pairing) | undefined;
    if (pairing) {
      rec = one<Device & Pairing>(this.db, 'SELECT * FROM pairings WHERE id=?', kid);
      if (!rec) throw new BridgeAuthError(401, 'DEVICE_UNKNOWN', 'No such pairing.');
    } else {
      rec = one<Device & Pairing>(this.db, 'SELECT * FROM devices WHERE id=?', kid);
      if (!rec) throw new BridgeAuthError(401, 'DEVICE_UNKNOWN', 'This computer is not registered. Pair it again in the Companion.');
      if (rec.revoked) throw new BridgeAuthError(401, 'DEVICE_REVOKED', 'This computer was removed from your KEVOS CAD account. Pair it again.');
      if (rec.owner !== 'local' && this.hooks.person(rec.owner)?.suspended) {
        throw new BridgeAuthError(401, 'ACCOUNT_SUSPENDED', 'This KEVOS CAD account is suspended. Ask your administrator.');
      }
    }
    let claims: Record<string, unknown>;
    try {
      const { payload } = await jwsVerify(compact, await publicKey(JSON.parse(rec.jwk)));
      claims = JSON.parse(new TextDecoder().decode(payload));
    } catch { throw new BridgeAuthError(401, 'SIGNATURE_INVALID', "The device proof's signature is not valid."); }
    const url = new URL(request.url);
    const path = url.pathname + url.search;
    const un = (s: string) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } };
    if (!claims || typeof claims !== 'object' || claims.htm !== request.method || un(String(claims.htu ?? '')) !== un(path)) {
      throw new BridgeAuthError(401, 'DPOP_INVALID', 'The device proof is for another request.');
    }
    const t = nowS();
    if (typeof claims.iat !== 'number' || Math.abs(t - claims.iat) > SKEW) {
      throw new BridgeAuthError(401, 'TOKEN_EXPIRED', `The device clock is off by more than ${SKEW} s. Server time: ${iso(t)}.`);
    }
    if (claims.bh !== sha256Hex(body)) throw new BridgeAuthError(401, 'DPOP_INVALID', 'The request body does not match its proof.');
    const jti = claims.jti;
    if (typeof jti !== 'string' || jti.length < 16 || jti.length > 64) throw new BridgeAuthError(401, 'DPOP_INVALID', 'The device proof has no one-time id.');
    if (this.jti.size > 50000 || this.jti.size % 512 === 0) for (const [k, exp] of this.jti) if (exp < t) this.jti.delete(k);
    const k = kid + ':' + jti;
    if (this.jti.has(k)) throw new BridgeAuthError(401, 'REPLAY_DETECTED', 'This device request was already used.');
    this.jti.set(k, t + JTI_KEEP);
    return rec;
  }

  // ------------------------------------------------------------------ commands

  forbidden(obj: unknown, pid: string, where = 'params'): string | null {
    const extra: string[] = [];
    const tok = this.hooks.privateKey(pid);
    if (tok && tok.length >= 16) extra.push(tok);
    const walk = (o: unknown, path: string): string | null => {
      if (Array.isArray(o)) {
        for (let i = 0; i < o.length; i++) { const h = walk(o[i], `${path}[${i}]`); if (h) return h; }
      } else if (o && typeof o === 'object') {
        for (const [k, v] of Object.entries(o)) {
          if (SECRET_KEYS.has(String(k).toLowerCase().replace(/[^a-z]/g, ''))) return `${path}.${k}`;
          const h = walk(v, `${path}.${k}`);
          if (h) return h;
        }
      } else if (typeof o === 'string' && (SECRET_VALUES.test(o) || extra.some((t) => o.includes(t)))) {
        return path;
      }
      return null;
    };
    return walk(obj, where);
  }

  async call(pid: string, device: Device, op: string, args: Record<string, unknown>, timeout: number, blobs: Record<string, string> | null,
             tool: string | null, issued: { grant: { id: string; name: string } | null; userId: string; correlation: string }): Promise<[Record<string, unknown>, Files]> {
    const s = this.sessions.get(device.id);
    if (!s || !s.alive()) throw new BridgeError(`The computer ${device.name} is offline.`, 'DEVICE_OFFLINE');
    if (!Object.hasOwn(OPS, op)) throw new BridgeError(`Unknown SOLIDWORKS operation ${pyStr(op)}.`, 'UNKNOWN_OP');
    await this.sweepFiles();
    const params = Object.fromEntries(Object.entries(args ?? {}).filter(([, v]) => v !== null && v !== undefined));
    const raw = canon(params);
    if (new TextEncoder().encode(raw).length > MAX_COMMAND_BYTES) {
      throw new BridgeError('The command is too big (1 MiB at most); send big files with request_upload.', 'PAYLOAD_TOO_LARGE');
    }
    const bad = this.forbidden(params, pid);
    if (bad) throw new BridgeError(`The command carries what looks like a password, key or token (${bad}); it was not sent. SOLIDWORKS commands never need credentials.`, 'INPUT_FORBIDDEN_FIELD');
    if (s.paused) throw new BridgeError(`KEVOS CAD is paused on ${device.name} (by the person at that computer). Ask them to resume it from the Companion's icon in the Windows taskbar.`, 'PAUSED');
    const filesIn: Record<string, unknown>[] = [];
    for (const [name, bid] of Object.entries(blobs ?? {})) {
      const b = this.blobs.ref(bid);
      if (!b) throw new BridgeError('The file for SOLIDWORKS is gone.', 'INTERNAL');
      filesIn.push({ blob_id: bid, size: b.size, sha256: 'sha256:' + b.sha256, filename: b.filename, name });
    }
    const t = nowS();
    const effect = op === 'engine' && params.job === 'tool' && ENGINE_CREATES.has(params.name as string) ? 'create' : OPS[op][0];
    const risk = riskOf(op, params);
    const window = Math.max(5, Math.min(timeout, MAX_START_WINDOW));
    const g = issued.grant;
    const issuedBy = {
      user_id: 'usr_' + (/^[0-9a-f]{12}$/.test(issued.userId) ? issued.userId : '000000000000'),
      grant_id: g ? 'grt_' + String(g.id ?? 'x').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60).padEnd(8, 'x') : 'private_address',
      client: { name: g ? String(g.name ?? 'AI app').slice(0, 80) : 'AI app' }, auth: g ? 'oauth' : 'private_address',
    };
    const payload: Record<string, unknown> = {
      v: PROTOCOL, type: 'command', command_id: ulid('cmd'), device_id: device.id,
      instance: typeof params.doc === 'string' && params.doc ? { mode: 'doc', doc: String(params.doc).slice(0, 520) } : { mode: 'auto' },
      issued_by: issuedBy, tool: tool ?? 'sw_' + op, op, op_version: 1, params, params_sha256: 'sha256:' + sha256Hex(raw),
      effect, risk, approval: null, files_in: filesIn, created_at: iso(t), expires_at: iso(t + window),
      run_timeout_ms: Math.floor(Math.max(1, Math.min(timeout, 900)) * 1000), correlation_id: issued.correlation || ulid('cor'),
      nonce: b64u(randomBytes(16)),
    };
    const jws = await this.key.sign(payload, 'kevos-command');
    let settle!: Settle;
    const done = new Promise<[Record<string, unknown>, Files]>((resolve, reject) => { settle = { resolve, reject, done: false }; });
    const p = new Pending(payload, jws, settle);
    this.pending.set(p.id, p);
    this.db.run('INSERT INTO commands (id, device_id, owner, tool, op, effect, risk, params_sha256, status, created, expires, updated, attempts, history, correlation, client) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      p.id, device.id, pid, payload.tool, op, effect, risk, payload.params_sha256, 'created', t, t + window, t, 0, '[]', payload.correlation_id, issuedBy.client.name);
    this.note(p, 'queued');
    this.deliver(s, p);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), timeout * 1000); });
    try {
      const got = await Promise.race([done, late]);
      if (got === 'late') {
        if (p.status === 'queued' || p.status === 'delivered') {
          await this.withdraw(p, 'expired');
          this.note(p, 'expired', 'gateway', `not taken within ${Math.floor(timeout)} s`);
          throw new BridgeError(`SOLIDWORKS on ${device.name} did not take the command within ${Math.floor(timeout)} s. It may be busy (a dialog box open?), or the computer went to sleep. Check it and call sw_status.`, 'NOT_DELIVERED');
        }
        throw new BridgeError(`SOLIDWORKS on ${device.name} is still working after ${Math.floor(timeout)} s. It will finish on its own; call sw_command_status(command_id="${p.id}"), then sw_get_document, before doing anything else to this document.`, 'STILL_RUNNING');
      }
      const [body, files] = got;
      return [{ ...body, command_id: (body.command_id as string) ?? p.id }, files];
    } finally {
      clearTimeout(timer);
      done.catch(() => {});
      p.waiting = false;
      if (TERMINAL.has(p.status)) { this.pending.delete(p.id); this.dropFilesLater(p.id); }
    }
  }

  /**
   * A finished command's files stay while the tool that waited for them reads them (it gets them after call() has
   * returned), then go: FILE_KEEP_S later, swept on the next call. A restart forgets every command, so the first call
   * after one sweeps whatever an earlier run left.
   */
  private readonly dropAt = new Map<string, number>();
  private swept = false;
  private dropFilesLater(cid: string): void { this.dropAt.set(cid, nowS() + FILE_KEEP_S); }

  private async sweepFiles(): Promise<void> {
    const t = nowS();
    if (!this.swept) {
      this.swept = true;
      const live = new Set(this.pending.keys());
      const old = new Set((await this.files.list('').catch(() => [])).map((o) => o.key.split('/')[0]).filter((cid) => cid.startsWith('cmd_') && !live.has(cid)));
      for (const cid of old) await this.files.delete(cid + '/').catch(() => {});
    }
    for (const [cid, at] of this.dropAt) {
      if (at <= t) { this.dropAt.delete(cid); await this.files.delete(cid + '/').catch(() => {}); }
    }
  }

  private deliver(s: DeviceSession, p: Pending): void {
    p.attempts += 1;
    p.deliveredAt = 0;
    s.queue.push({ v: PROTOCOL, type: 'command.deliver', msg_id: ulid('msg'), sent_at: iso(), attempt: p.attempts, command_id: p.id, jws: p.jws });
    s.poke();
  }

  private async withdraw(p: Pending, reason: string): Promise<void> {
    const s = this.sessions.get(p.deviceId);
    if (!s) return;
    const before = s.queue.length;
    s.queue = s.queue.filter((m) => m.command_id !== p.id);
    if (s.queue.length === before || p.status !== 'queued') {
      const cancel = { v: PROTOCOL, type: 'command.cancel', command_id: p.id, device_id: p.deviceId, reason, origin: 'gateway', nonce: b64u(randomBytes(16)), created_at: iso() };
      s.queue.push({ v: PROTOCOL, type: 'command.cancel', msg_id: ulid('msg'), sent_at: iso(), command_id: p.id, jws: await this.key.sign(cancel, 'kevos-cancel') });
      s.poke();
    }
  }

  async cancel(pid: string, commandId: string): Promise<Record<string, unknown> | null> {
    const r = one<Command>(this.db, 'SELECT * FROM commands WHERE id=? AND owner=?', commandId, pid);
    if (!r) return null;
    const p = this.pending.get(commandId);
    if (!p || TERMINAL.has(p.status)) return { command_id: commandId, status: r.status, note: 'It had already finished.' };
    await this.withdraw(p, 'user_request');
    if (p.status === 'queued' || p.status === 'delivered') {
      this.note(p, 'cancelled', 'gateway', 'cancelled before it started');
      this.resolve(p, null, new BridgeError('The command was cancelled before it started.', 'CANCELLED'));
      return { command_id: commandId, status: 'cancelled' };
    }
    return { command_id: commandId, status: p.status, cancel_requested: true, note: 'A running batch stops between steps and is rolled back; a single SOLIDWORKS call finishes.' };
  }

  commandRecord(pid: string, commandId: string): Record<string, unknown> | null {
    const r = one<Command>(this.db, 'SELECT * FROM commands WHERE id=? AND owner=?', commandId, pid);
    if (!r) return null;
    const d = one<{ name: string }>(this.db, 'SELECT name FROM devices WHERE id=?', r.device_id);
    const p = this.pending.get(commandId);
    const out: Record<string, unknown> = {
      command_id: r.id, device: d?.name ?? null, tool: r.tool, op: r.op, effect: r.effect, risk: r.risk, status: r.status,
      created_at: iso(r.created), expires_at: iso(r.expires), updated_at: iso(r.updated), attempts: r.attempts, history: JSON.parse(r.history || '[]'),
    };
    if (p?.progress) out.progress = p.progress;
    if (p?.waitingFor) out.waiting_for = p.waitingFor;
    if (r.result) out.result = readStored(r.result);
    if (r.error) out.error = readStored(r.error);
    return out;
  }

  recentCommands(pid: string, limit = 50, title: (tool: string) => string = (t) => t): Record<string, unknown>[] {
    const rows = this.db.all<Command & { device: string | null }>('SELECT c.id, c.tool, c.op, c.status, c.created, c.updated, c.client, c.error, d.name AS device '
      + 'FROM commands c LEFT JOIN devices d ON d.id = c.device_id WHERE c.owner = ? ORDER BY c.created DESC LIMIT ?', pid, Math.max(1, Math.min(Math.floor(limit), 200)));
    return rows.map((r) => {
      const item: Record<string, unknown> = { id: r.id, tool: r.tool, title: title(r.tool), op: r.op, status: r.status, created_at: iso(r.created), updated_at: iso(r.updated), device: r.device, app: r.client };
      if (r.error) {
        try { const e = JSON.parse(r.error); item.error = { code: e.code ?? null, message: String(e.message ?? '').slice(0, 400) }; } catch { /* kept without */ }
      }
      return item;
    });
  }

  // ------------------------------------------------------------------ the device side

  private sessionFor(rec: Device, sid: string): DeviceSession {
    const s = this.sessions.get(rec.id);
    if (!s) throw new BridgeAuthError(409, 'SESSION_RESTARTED', 'The KEVOS CAD server restarted; say hello again.');
    if (s.id !== sid) throw new BridgeAuthError(409, 'SESSION_REPLACED', 'This computer connected again from another session; this one stopped.');
    if (s.closed) throw new BridgeAuthError(409, s.closed[0] === 'revoked' ? 'DEVICE_REVOKED' : 'SESSION_REPLACED', s.closed[1]);
    s.lastSeen = nowS();
    return s;
  }

  async hello(rec: Device, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const proto = (body.protocol ?? {}) as Record<string, unknown>;
    const ver = (v: unknown) => String(v).split('.').map((x) => { if (!/^\d+$/.test(x)) throw new Error(); return Number(x); });
    let lo: number[], hi: number[];
    try { lo = ver(proto.min ?? '2.0'); hi = ver(proto.max ?? '2.0'); } catch { lo = [9]; hi = [0]; }
    const cmp = (a: number[], b: number[]) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? -1) - (b[i] ?? -1); if (d) return d; } return 0; };
    if (!(cmp(lo, [2, 0]) <= 0 && cmp([2, 0], hi) <= 0)) throw new BridgeAuthError(426, 'PROTOCOL_UNSUPPORTED', 'This Companion speaks another protocol version: update it.');
    const old = this.sessions.get(rec.id);
    if (old) { old.closed = ['replaced', 'This computer connected again (the Companion restarted).']; old.poke(); }
    const s = new DeviceSession(rec.id, rec.owner, body);
    const reconcile: Record<string, unknown>[] = [];
    const inflight = new Map<string, Record<string, unknown>>();
    for (const e of (Array.isArray(body.inflight) ? body.inflight : []) as Record<string, unknown>[]) if (e && typeof e === 'object') inflight.set(String(e.command_id), e);
    for (const p of [...this.pending.values()].filter((p) => p.deviceId === rec.id && !TERMINAL.has(p.status))) {
      const e = inflight.get(p.id);
      inflight.delete(p.id);
      if (!e && (p.status === 'queued' || p.status === 'delivered')) {
        p.attempts += 1;
        s.queue.push({ v: PROTOCOL, type: 'command.deliver', msg_id: ulid('msg'), sent_at: iso(), attempt: p.attempts, command_id: p.id, jws: p.jws });
      } else if (e) {
        reconcile.push({ command_id: p.id, action: e.result_in_outbox ? 'send_result' : 'keep_running' });
      } else {
        this.note(p, 'unknown', 'gateway', 'the Companion restarted while it ran');
        this.resolve(p, null, new BridgeError('The Companion restarted while SOLIDWORKS worked on this. Read the document (sw_get_document) to see what was done.', 'RESULT_LOST'));
      }
    }
    for (const cid of inflight.keys()) reconcile.push({ command_id: cid, action: 'forget' });
    this.sessions.set(rec.id, s);
    const info = Object.fromEntries(['companion_version', 'os', 'installations'].filter((k) => body[k] !== undefined && body[k] !== null).map((k) => [k, body[k]]));
    this.db.run('UPDATE devices SET last_seen=?, info=? WHERE id=?', nowS(), JSON.stringify(info), rec.id);
    this.hooks.changed?.();
    await this.key.ready();
    return {
      v: PROTOCOL, type: 'device.welcome', msg_id: ulid('msg'), sent_at: iso(), session_id: s.id, protocol: PROTOCOL, server_time: iso(),
      device_name: rec.name, poll: { wait_s: WAIT, abort_after_s: WAIT + 15 }, heartbeat: { online_window_s: ONLINE, status_every_s: 60 },
      keys: { jwks_uri: '/v2/keys', command_kids: [this.key.publicJwk.kid] },
      limits: { max_command_bytes: MAX_COMMAND_BYTES, chunk_bytes: CHUNK_BYTES, max_file_bytes: MAX_FILE }, reconcile,
    };
  }

  async next(rec: Device, sid: string, wait: number, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    const s = this.sessionFor(rec, sid);
    const deadline = Date.now() + Math.max(0, Math.min(wait, 55)) * 1000;
    for (;;) {
      this.sweep(s);
      if (s.queue.length) break;
      const left = deadline - Date.now();
      if (left <= 0 || signal?.aborted) { s.lastSeen = nowS(); return []; }
      await s.waiter.wait(Math.min(left, ACK_TIMEOUT * 1000));
      if (s.closed) throw new BridgeAuthError(409, s.closed[0] === 'revoked' ? 'DEVICE_REVOKED' : 'SESSION_REPLACED', s.closed[1]);
    }
    const out: Record<string, unknown>[] = [];
    while (s.queue.length && out.length < 20) {
      const m = s.queue.shift()!;
      const p = this.pending.get(String(m.command_id ?? ''));
      if (m.type === 'command.deliver') {
        if (!p || TERMINAL.has(p.status)) continue;
        p.deliveredAt = nowS();
        if (p.status === 'queued') this.note(p, 'delivered');
      }
      out.push({ ...m });
    }
    s.lastSeen = nowS();
    return out;
  }

  private sweep(s: DeviceSession): void {
    const t = nowS();
    for (const p of [...this.pending.values()].filter((p) => p.deviceId === s.deviceId)) {
      if ((p.status === 'queued' || p.status === 'delivered') && t > parseIso(p.payload.expires_at as string)) {
        s.queue = s.queue.filter((m) => m.command_id !== p.id);
        this.note(p, 'expired', 'gateway', 'not started before it expired');
        this.resolve(p, null, new BridgeError('The command expired before SOLIDWORKS could start it.', 'EXPIRED'));
      } else if (p.status === 'delivered' && p.deliveredAt && t - p.deliveredAt > ACK_TIMEOUT) {
        if (p.attempts >= MAX_ATTEMPTS) {
          this.note(p, 'failed', 'gateway', 'no acknowledgement after several deliveries');
          this.resolve(p, null, new BridgeError('The computer did not acknowledge the command.', 'NOT_DELIVERED'));
        } else if (!s.queue.some((m) => m.command_id === p.id)) {
          this.deliver(s, p);
        }
      }
    }
  }

  private pendingFor(rec: Device, cid: unknown): Pending | null {
    const p = this.pending.get(String(cid ?? ''));
    return p && p.deviceId === rec.id ? p : null;
  }

  ack(rec: Device, body: Record<string, unknown>): Record<string, unknown> {
    const p = this.pendingFor(rec, body.command_id);
    if (!p || TERMINAL.has(p.status)) return { ok: true, known: false };
    const kind = body.ack;
    if (kind === 'accepted') {
      if (p.status === 'queued' || p.status === 'delivered') this.note(p, 'accepted', String(body.hop ?? 'companion'));
    } else if (kind === 'rejected') {
      const err = (body.error && typeof body.error === 'object' ? body.error : {}) as Record<string, unknown>;
      const msg = String(err.message ?? 'The computer refused the command.').slice(0, 2000);
      const code = String(err.code ?? 'REJECTED');
      this.note(p, 'rejected', String(body.hop ?? 'companion'), `${code}: ${msg}`.slice(0, 300));
      this.db.run('UPDATE commands SET error=? WHERE id=?', compact(err).slice(0, 20000), p.id);
      if (['SIGNATURE_INVALID', 'REPLAY_DETECTED', 'WRONG_DEVICE', 'EXPIRED', 'INPUT_INVALID', 'UNKNOWN_OP', 'CAPABILITY_MISSING', 'PAUSED',
        'INSTANCE_NOT_RUNNING', 'POLICY_DENIED', 'SW_BUSY_DIALOG', 'USER_EDITING'].includes(code)) {
        this.resolve(p, [{ ok: false, result: err.detail ?? {}, error: msg, code }, {}]);
      } else {
        this.resolve(p, null, new BridgeError(msg, code));
      }
    } else if (kind === 'duplicate') {
      const st = body.status as string;
      if ((st === 'accepted' || st === 'running') && (p.status === 'queued' || p.status === 'delivered')) this.note(p, st);
    }
    return { ok: true, known: true, status: p.status };
  }

  progress(rec: Device, body: Record<string, unknown>): Record<string, unknown> {
    const p = this.pendingFor(rec, body.command_id);
    if (!p || TERMINAL.has(p.status)) return { ok: true, known: false };
    if (body.status === 'running' && p.status !== 'running') this.note(p, 'running', 'addin');
    else if (body.status === 'accepted' && (p.status === 'queued' || p.status === 'delivered')) this.note(p, 'accepted', 'addin');
    if (body.progress && typeof body.progress === 'object') {
      const pr = body.progress as Record<string, unknown>;
      p.progress = { step: pr.step ?? null, of: pr.of ?? null, note: pr.note ?? null };
    }
    p.waitingFor = typeof body.waiting_for === 'string' ? body.waiting_for : null;
    return { ok: true, known: true, cancel_requested: false };
  }

  deviceStatus(rec: Device, body: Record<string, unknown>): Record<string, unknown> {
    const s = this.sessionFor(rec, String(body.session_id ?? ''));
    if (Array.isArray(body.instances)) s.instances = (body.instances as unknown[]).filter((i) => i && typeof i === 'object').slice(0, 8) as Record<string, unknown>[];
    s.paused = !!body.paused;
    if ('engine' in body) s.engine = cleanEngine(body.engine);
    return { ok: true };
  }

  /** The engine of a computer that is online, when it speaks this gateway's engine protocol. */
  engineOf(deviceId: string): Record<string, unknown> | null {
    const s = this.sessions.get(deviceId);
    return s && s.alive() && s.engine && s.engine.protocol === ENGINE_PROTOCOL ? s.engine : null;
  }

  /** POST /v2/device/solve: the sketch solver for an engine command open on this computer (section 10.5). */
  solve(rec: Device, body: Record<string, unknown>, solver: (sketches: Record<string, unknown>[], entities: boolean) => unknown): unknown {
    const p = this.pendingFor(rec, String(body.command_id ?? ''));
    if (!p || TERMINAL.has(p.status) || p.payload.op !== 'engine') throw new BridgeAuthError(404, 'NOT_DELIVERED', 'No engine command of this computer is open.');
    const sketches = body.sketches;
    if (!Array.isArray(sketches) || sketches.length > 64 || !sketches.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      throw new BridgeAuthError(400, 'INPUT_INVALID', 'sketches: a list of at most 64 sketches.');
    }
    return solver(sketches as Record<string, unknown>[], !!body.entities);
  }

  async putChunk(rec: Device, commandId: string, name: string, part: number, parts: number, data: Uint8Array): Promise<Record<string, unknown>> {
    const p = this.pendingFor(rec, commandId);
    if (!p || TERMINAL.has(p.status)) throw new BridgeAuthError(404, 'NOT_DELIVERED', 'No command waits for this file (it may have timed out).');
    if (!FILE_NAME.test(name ?? '') || name === '.' || name === '..') throw new BridgeAuthError(400, 'INPUT_INVALID', 'Bad file name.');
    if (!(part >= 0 && part < parts && parts <= Math.floor(MAX_FILE / (1024 * 1024)) + 1) || data.length > CHUNK_BYTES) throw new BridgeAuthError(400, 'INPUT_INVALID', 'Bad chunk.');
    const have = await this.files.list(commandId + '/');
    if (have.reduce((n, o) => n + o.size, 0) + data.length > MAX_FILES_PER_CMD) throw new BridgeAuthError(413, 'PAYLOAD_TOO_LARGE', 'Too much data for one command.');
    const stem = createHash('sha256').update(name).digest('hex').slice(0, 24);
    await this.files.put(`${commandId}/${stem}.${String(part).padStart(5, '0')}.part`, data);
    const got = (await this.files.list(`${commandId}/${stem}.`)).length;
    return { received: part, parts_received: got, complete: got === parts };
  }

  private async assemble(commandId: string, out: unknown[]): Promise<Files> {
    const files: Files = {};
    for (const f of out ?? []) {
      const e = f as Record<string, unknown>;
      if (!e || typeof e !== 'object' || !FILE_NAME.test(String(e.name ?? ''))) throw new TypeError('bad file entry');
      const name = String(e.name);
      const stem = createHash('sha256').update(name).digest('hex').slice(0, 24);
      const parts = (await this.files.list(`${commandId}/${stem}.`)).map((o) => o.key).sort();
      const h = createHash('sha256');
      let size = 0;
      for (const k of parts) { const b = await this.files.get(k); if (b) { h.update(b); size += b.length; } }
      if (size !== Number(e.size ?? -1) || 'sha256:' + h.digest('hex') !== e.sha256) throw new TypeError(`${name} arrived incomplete or damaged`);
      if (size > MAX_FILE) throw new TypeError(`${name} is too big`);
      const store = this.files;
      files[name] = {
        name, size, bytes: async () => {
          const chunks: Uint8Array[] = [];
          for (const k of parts) { const b = await store.get(k); if (b) chunks.push(b); }
          return Buffer.concat(chunks);
        },
        async *chunks() { for (const k of parts) { const b = await store.get(k); if (b) yield b; } },
      };
    }
    return files;
  }

  async result(rec: Device, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cid = String(body.command_id ?? '');
    let p = this.pendingFor(rec, cid);
    let status = body.status as string;
    if (!['succeeded', 'failed', 'cancelled', 'rejected'].includes(status)) throw new BridgeAuthError(400, 'INPUT_INVALID', 'status must be succeeded, failed, cancelled or rejected.');
    let err = (body.error && typeof body.error === 'object' ? body.error : null) as Record<string, unknown> | null;
    const res = (body.result && typeof body.result === 'object' && !Array.isArray(body.result) ? body.result : null) as Record<string, unknown> | null;
    const row = one<Command>(this.db, 'SELECT * FROM commands WHERE id=? AND device_id=?', cid, rec.id);
    if (!row) throw new BridgeAuthError(404, 'NOT_DELIVERED', 'No such command for this computer.');
    if (['succeeded', 'failed', 'cancelled'].includes(row.status) && (row.result !== null || row.error !== null)) {
      return { v: PROTOCOL, type: 'result.receipt', msg_id: ulid('msg'), sent_at: iso(), command_id: cid, stored: true, duplicate: true, status: row.status };
    }
    if (body.params_sha256 !== row.params_sha256) throw new BridgeAuthError(400, 'INPUT_INVALID', 'The result is for other parameters than the command had.');
    let files: Files = {};
    try {
      if (p) files = await this.assemble(cid, (body.files_out as unknown[]) ?? []);
    } catch (e) {
      files = {};
      err = { code: 'RESULT_LOST', category: 'transport', message: `A file from SOLIDWORKS: ${(e as Error).message}.`, retryable: true, hop: 'gateway' };
      status = 'failed';
    }
    this.db.run('UPDATE commands SET result=?, error=?, updated=? WHERE id=?', res !== null ? compact(res).slice(0, 2_000_000) : null,
      err ? compact(err).slice(0, 20000) : null, nowS(), cid);
    const fin = status;
    if (p && !p.waiting) { this.pending.delete(cid); p = null; files = {}; }
    if (p) {
      this.note(p, fin, 'addin');
      const ok = status === 'succeeded';
      const v1: Record<string, unknown> = { ok, result: res ?? {}, error: ok ? null : String(err?.message ?? 'SOLIDWORKS could not do it.'), code: ok ? null : err?.code ?? null, command_id: cid };
      if (err?.partial) v1.partial = true;
      this.resolve(p, [v1, files]);
    } else {
      const hist = [...JSON.parse(row.history || '[]'), { status: fin, at: iso(), hop: 'addin', note: 'finished late' }];
      this.db.run('UPDATE commands SET status=?, history=? WHERE id=?', fin, JSON.stringify(hist.slice(-50)), cid);
      await this.files.delete(cid + '/').catch(() => {});
      this.hooks.changed?.();
    }
    return { v: PROTOCOL, type: 'result.receipt', msg_id: ulid('msg'), sent_at: iso(), command_id: cid, stored: true, duplicate: false, status: fin };
  }

  async blobFor(rec: Device, blobId: string): Promise<[Uint8Array, string]> {
    const p = [...this.pending.values()].find((p) => p.deviceId === rec.id && p.blobs.has(blobId) && !TERMINAL.has(p.status));
    const b = this.blobs.ref(blobId);
    if (!p || !b || b.pid !== rec.owner || b.expires < nowS()) throw new RangeError(blobId);
    const data = await this.blobs.data(blobId);
    if (!data) throw new RangeError(blobId);
    return [data, b.filename];
  }

  /** Busy: commands sent to a computer that have not come back (the idle checks of the Container design; kept for /healthz). */
  busyCount(): number { return [...this.pending.values()].filter((p) => !p.settle.done).length; }
}

function cleanName(name: unknown): string {
  return String(name ?? '').replace(/[\x00-\x1f<>"'`]/g, '').trim().slice(0, NAME_MAX);
}

/** Python's repr of a str, as the Python server's messages show one ('name'). */
export function pyStr(s: string): string {
  return s.includes("'") && !s.includes('"') ? `"${s}"` : `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** A stored result or error (cut at its limit, it may no longer be JSON: then it is given as text). */
function readStored(s: string): unknown {
  try { return parse(s); } catch { return s; }
}
