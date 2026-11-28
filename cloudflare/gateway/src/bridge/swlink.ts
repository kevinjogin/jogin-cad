// The add-in's direct link (protocol 1) and where a command goes: opensketch/swbridge.py in TypeScript (Option B).
//
// The add-in posts /mcp/sw/hello with its key (Bearer oss_...), long-polls GET /mcp/sw/next, posts its result to
// /mcp/sw/result (files first to /mcp/sw/file) and fetches files for SOLIDWORKS from /mcp/sw/blob/<id>. One session
// per person: a new hello replaces the old one. The key is per person: HMAC of a data secret over the person's id
// and a counter, so a new key voids the old one. call() sends a command to a paired computer when one is online
// (devices.ts), else on this link.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { getMeta, setMeta, type Sql } from '../db';
import { Bridge, BridgeError, type Device, type Files, type FileStore, type Blobs } from './devices';

export const WAIT = 25;
export const ALIVE = 70;
export const DEFAULT_TIMEOUT = 240;
const MAX_FILE = 128 * 1024 * 1024;
const MAX_FILES_PER_CMD = 256 * 1024 * 1024;
const BLOB_LIFETIME = 900;
const BLOBS_PER_PERSON = 2;
const PROTOCOL = 1;

export const NOT_CONNECTED = 'SOLIDWORKS is not connected. On the computer: check that the Companion is running and that '
  + 'SOLIDWORKS is open with the add-in loaded (its tab and task pane). Without the Companion, open KEVOS CAD > Status '
  + 'in SOLIDWORKS and connect. The setup steps are on the KEVOS CAD dashboard.';

/** swbridge.Gone: the session is over (reason restarted, replaced or closed). */
export class Gone extends Error {
  constructor(message: string, readonly reason = 'closed') { super(message); }
}

const nowS = () => Date.now() / 1000;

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

type Settle = { resolve: (v: [Record<string, unknown>, Files]) => void; reject: (e: unknown) => void; done: boolean };

class Session {
  readonly id = 's' + randomBytes(12).toString('hex');
  readonly started = nowS();
  lastSeen = nowS();
  queue: Record<string, unknown>[] = [];
  readonly waiter = new Waiter();
  readonly pending = new Map<string, Settle>();
  readonly ops = new Map<string, string>();
  readonly files = new Map<string, Map<string, Uint8Array>>();
  busy: { id: string; op: string; since: number } | null = null;
  closed: string | null = null;
  late: Record<string, unknown>[] = [];
  constructor(readonly pid: string, readonly info: Record<string, unknown>) {}
  alive(): boolean { return this.closed === null && nowS() - this.lastSeen < ALIVE; }
}

type Blob = { pid: string; filename: string; expires: number; size: number; sha256: string; key: string };

/** Who a command is for, and through which AI app connection (for the command's issued_by). */
export interface Caller {
  pid: string;
  grant: { id: string; name: string } | null;
  correlation: string;
}

export class Link implements Blobs {
  readonly sessions = new Map<string, Session>();
  private readonly ended = new Map<string, [string, number]>();
  private readonly retired = new Map<string, number>();
  private readonly blobsById = new Map<string, Blob>();
  private ids = 1;

  constructor(private readonly db: Sql, private readonly secret: (label: string) => Buffer, readonly bridge: () => Bridge,
              private readonly store: FileStore, private readonly people: () => { id: string; suspended: boolean }[]) {}

  // ------------------------------------------------------------------ keys

  private counters(): Record<string, number> { return JSON.parse(getMeta(this.db, 'swbridge.keys') ?? '{}'); }

  private key(pid: string, n: number): string {
    return 'oss_' + createHmac('sha256', this.secret('solidworks-bridge')).update(`${pid}:${n}`).digest('hex').slice(0, 40);
  }

  keyFor(pid: string): string { return this.key(pid, this.counters()[pid] ?? 0); }

  newKey(pid: string): string {
    this.retired.set(createHash('sha256').update(this.keyFor(pid)).digest('hex'), nowS());
    const c = this.counters();
    c[pid] = (c[pid] ?? 0) + 1;
    setMeta(this.db, 'swbridge.keys', JSON.stringify(c));
    this.drop(pid, 'A new SOLIDWORKS key was made; connect again with it.');
    return this.keyFor(pid);
  }

  isRetired(token: string): boolean { return this.retired.has(createHash('sha256').update(token || '').digest('hex')); }

  /** The person a SOLIDWORKS key stands for, or null. */
  resolve(token: string): string | null {
    if (!token || !token.startsWith('oss_')) return null;
    const c = this.counters();
    const t = Buffer.from(token);
    for (const u of this.people()) {
      if (u.suspended) continue;
      const k = Buffer.from(this.key(u.id, c[u.id] ?? 0));
      if (k.length === t.length && k.equals(t)) return u.id;
    }
    return null;
  }

  // ------------------------------------------------------------------ sessions

  drop(pid: string, why: string): void {
    const s = this.sessions.get(pid);
    if (s) { this.sessions.delete(pid); this.ended.set(pid, [why, nowS()]); this.close(s, why); }
  }

  private close(s: Session, why: string): void {
    s.closed = why;
    for (const p of s.pending.values()) if (!p.done) { p.done = true; p.reject(new BridgeError(why)); }
    s.pending.clear();
    s.waiter.poke();
  }

  hello(pid: string, info: Record<string, unknown>, version: string): Record<string, unknown> {
    this.ended.delete(pid);
    const old = this.sessions.get(pid);
    if (old) this.close(old, 'SOLIDWORKS connected again (another window or PC took over).');
    const keep = Object.fromEntries(['client', 'version', 'sw_version', 'machine', 'user', 'protocol', 'path'].filter((k) => info[k] !== undefined && info[k] !== null).map((k) => [k, info[k]]));
    const s = new Session(pid, keep);
    this.sessions.set(pid, s);
    return { session: s.id, protocol: PROTOCOL, wait: WAIT, server: version };
  }

  private session(pid: string, sid: string): Session {
    const s = this.sessions.get(pid);
    if (!s) {
      const e = this.ended.get(pid);
      if (e && nowS() - e[1] < 300) throw new Gone(e[0], 'closed');
      throw new Gone('The KEVOS CAD server restarted; connecting again.', 'restarted');
    }
    if (s.id !== sid) throw new Gone('Another SOLIDWORKS connected with this key, so this one stopped.', 'replaced');
    if (s.closed) throw new Gone(s.closed, 'closed');
    return s;
  }

  async next(pid: string, sid: string, wait = WAIT): Promise<Record<string, unknown> | null> {
    const s = this.session(pid, sid);
    s.lastSeen = nowS();
    s.busy = null;
    const deadline = Date.now() + Math.max(0, Math.min(wait, WAIT + 5)) * 1000;
    while (!s.queue.length) {
      const left = deadline - Date.now();
      if (left <= 0) { s.lastSeen = nowS(); return null; }
      await s.waiter.wait(left);
      if (s.closed) throw new Gone(s.closed, this.sessions.get(s.pid) && this.sessions.get(s.pid) !== s ? 'replaced' : 'closed');
    }
    const cmd = s.queue.shift()!;
    s.lastSeen = nowS();
    s.busy = { id: cmd.id as string, op: cmd.op as string, since: nowS() };
    return cmd;
  }

  putFile(pid: string, sid: string, cmdId: string, name: string, data: Uint8Array): Record<string, unknown> {
    const s = this.session(pid, sid);
    if (!s.pending.has(cmdId)) throw new BridgeError('No command waits for this file (it may have timed out).');
    if (!name || name.includes('/') || name.includes('\\') || name.length > 120) throw new BridgeError('Bad file name.');
    if (data.length > MAX_FILE) throw new BridgeError('The file is too big (128 MiB at most).');
    const files = s.files.get(cmdId) ?? new Map<string, Uint8Array>();
    s.files.set(cmdId, files);
    if ([...files.values()].reduce((n, v) => n + v.length, 0) + data.length > MAX_FILES_PER_CMD) throw new BridgeError('Too much data for one command.');
    files.set(name, data);
    s.lastSeen = nowS();
    return { name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  }

  putResult(pid: string, sid: string, body: Record<string, unknown>): void {
    const s = this.session(pid, sid);
    s.lastSeen = nowS();
    const cid = String(body.id ?? '');
    s.busy = null;
    const p = s.pending.get(cid);
    s.pending.delete(cid);
    const files = s.files.get(cid) ?? new Map();
    s.files.delete(cid);
    const op = s.ops.get(cid) ?? null;
    s.ops.delete(cid);
    if (!p || p.done) {
      const res = body.result && typeof body.result === 'object' ? (body.result as Record<string, unknown>).summary ?? null : null;
      s.late.push({ id: cid, op, ok: body.ok ?? null, at: nowS(), error: body.error ?? null, summary: res });
      if (s.late.length > 5) s.late.shift();
      return;
    }
    p.done = true;
    const refs: Files = Object.fromEntries([...files].map(([name, data]) => [name, { name, size: data.length, bytes: async () => data }]));
    p.resolve([body, refs]);
  }

  // ------------------------------------------------------------------ files for SOLIDWORKS (blobs, in R2)

  async addBlob(pid: string, data: Uint8Array, filename: string): Promise<string> {
    const t = nowS();
    for (const [k, b] of this.blobsById) if (b.expires < t) { this.blobsById.delete(k); await this.store.delete('blobs/' + k).catch(() => {}); }
    const mine = [...this.blobsById].filter(([, b]) => b.pid === pid).map(([k]) => k);
    for (const k of mine.slice(0, Math.max(0, mine.length - BLOBS_PER_PERSON + 1))) { this.blobsById.delete(k); await this.store.delete('blobs/' + k).catch(() => {}); }
    const bid = randomBytes(16).toString('hex');
    await this.store.put('blobs/' + bid, data);
    this.blobsById.set(bid, { pid, filename, expires: t + BLOB_LIFETIME, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), key: 'blobs/' + bid });
    return bid;
  }

  async dropBlob(bid: string): Promise<void> {
    this.blobsById.delete(bid);
    await this.store.delete('blobs/' + bid).catch(() => {});
  }

  ref(bid: string) {
    const b = this.blobsById.get(bid);
    return b ? { size: b.size, sha256: b.sha256, filename: b.filename, pid: b.pid, expires: b.expires } : null;
  }

  async data(bid: string): Promise<Uint8Array | null> { return this.store.get('blobs/' + bid); }

  async blob(pid: string, bid: string): Promise<[Uint8Array, string]> {
    const b = this.blobsById.get(bid);
    if (!b || b.pid !== pid || b.expires < nowS()) throw new BridgeError('No such file.');
    const d = await this.data(bid);
    if (!d) throw new BridgeError('No such file.');
    return [d, b.filename];
  }

  // ------------------------------------------------------------------ status and routing

  /** swbridge.status: through a paired computer when one is online, else the direct link. */
  status(pid: string, device: string | null = null): Record<string, unknown> {
    const bridge = this.bridge();
    let d: Record<string, unknown>;
    try { d = bridge.statusFor(pid, device); } catch { d = { devices: [] }; }
    const sel = d.selected as Record<string, unknown> | undefined;
    if (sel) {
      const inst = bridge.instanceFor(pid, device) ?? {};
      const out: Record<string, unknown> = {
        connected: true, via: 'companion', device: sel.name, device_id: sel.id, machine: sel.name, version: inst.addin_version ?? null,
        sw_version: inst.sw_revision ?? null, solidworks: sel.solidworks ?? [], devices: d.devices,
      };
      if (!(sel.solidworks as unknown[] | undefined)?.length) out.note = `SOLIDWORKS is not running on ${sel.name} (or the add-in is not loaded). Open SOLIDWORKS there; KEVOS CAD connects by itself.`;
      if (sel.paused) out.note = `KEVOS CAD is paused on ${sel.name} by the person at that computer.`;
      return out;
    }
    if (d.code === 'DEVICE_AMBIGUOUS') {
      return { connected: true, via: 'companion', ambiguous: true, note: d.error, devices: d.devices,
        machine: `${(d.devices as { online: boolean }[]).filter((x) => x.online).length} computers` };
    }
    const out = this.v1Status(pid);
    if ((d.devices as unknown[]).length) {
      out.devices = d.devices;
      if (d.error) out.device_error = d.error;
    }
    return out;
  }

  v1Status(pid: string): Record<string, unknown> {
    const s = this.sessions.get(pid);
    if (!s || !s.alive()) {
      const out: Record<string, unknown> = { connected: false };
      if (s?.closed) out.note = s.closed;
      else if (s) out.note = `SOLIDWORKS was last seen ${Math.floor(nowS() - s.lastSeen)} s ago.`;
      return out;
    }
    const out: Record<string, unknown> = { connected: true, since: Math.floor(s.started), last_seen_s: Math.round((nowS() - s.lastSeen) * 10) / 10, queued: s.queue.length, ...s.info };
    if (s.busy) out.working_on = { op: s.busy.op, for_s: Math.round((nowS() - s.busy.since) * 10) / 10 };
    if (s.late.length) out.finished_late = [...s.late];
    return out;
  }

  /** "dev_..." for a paired computer, "v1" for the direct link, "none" (swbridge.target_key). */
  targetKey(pid: string, device: string | null): string {
    try { const t = this.bridge().pick(pid, device); return t ? t.id : 'v1'; } catch { return 'none'; }
  }

  addinTooOld(pid: string, needed: string, what: string, device: string | null, download: string): string | null {
    const bridge = this.bridge();
    let target = null;
    try { target = bridge.pick(pid, device); } catch { target = null; }
    if (target) {
      const inst = bridge.instanceFor(pid, device);
      const have = inst?.addin_version as string | undefined;
      if (!inst || versionCmp(have, needed) >= 0) return null;
      return `${what} needs the KEVOS CAD add-in ${needed} or newer; SOLIDWORKS on ${target.name} runs ${have}. Install the latest KEVOS CAD for SOLIDWORKS on that computer (it updates the add-in), then reopen SOLIDWORKS.`;
    }
    const s = this.sessions.get(pid);
    if (!s || !s.alive()) return null;
    const have = s.info.version as string | undefined;
    if (versionCmp(have, needed) >= 0) return null;
    const where = s.info.path;
    return `${what} needs the KEVOS CAD add-in ${needed} or newer; SOLIDWORKS is running ${have || 'an unknown version'}` + (where ? ` from ${where}` : '')
      + '. To update: close SOLIDWORKS (check Task Manager for SLDWORKS.exe), '
      + `download the add-in package from ${download}, unzip it over the old add-in folder (replace all files), run the setup program in that folder and click Install for me, then reopen SOLIDWORKS and connect again.`;
  }

  /** Where a command for this person would go now: a paired computer, the direct link, or why neither (the same
   * refusal call() gives). */
  route(pid: string, device: string | null): { target?: Device; v1?: true; error?: BridgeError } {
    const bridge = this.bridge();
    let target: Device | null;
    try { target = bridge.pick(pid, device); } catch (e) { if (e instanceof BridgeError) return { error: e }; throw e; }
    if (target) return { target };
    const s = this.sessions.get(pid);
    if (s && s.alive()) return { v1: true };
    const mine = bridge.devicesFor(pid);
    if (mine.length) return { error: new BridgeError(`None of your computers is online (${mine.map((r) => r.name).join(', ')}). Turn the computer on and sign in to Windows: the Companion connects by itself. Then open SOLIDWORKS.`, 'DEVICE_OFFLINE') };
    return { error: new BridgeError(NOT_CONNECTED, 'NOT_CONNECTED') };
  }

  /** swbridge.call: one command in SOLIDWORKS; (result, files), or a BridgeError. */
  async call(c: Caller, op: string, args: Record<string, unknown> = {}, timeout = DEFAULT_TIMEOUT, blobs: Record<string, string> | null = null,
             device: string | null = null, tool: string | null = null): Promise<[Record<string, unknown>, Files]> {
    const bridge = this.bridge();
    const target = bridge.pick(c.pid, device);
    if (target) return bridge.call(c.pid, target, op, args, timeout, blobs, tool, { grant: c.grant, userId: c.pid, correlation: c.correlation });
    const s = this.sessions.get(c.pid);
    if (!s || !s.alive()) {
      const mine = bridge.devicesFor(c.pid);
      if (mine.length) throw new BridgeError(`None of your computers is online (${mine.map((r) => r.name).join(', ')}). Turn the computer on and sign in to Windows: the Companion connects by itself. Then open SOLIDWORKS.`, 'DEVICE_OFFLINE');
      throw new BridgeError(NOT_CONNECTED, 'NOT_CONNECTED');
    }
    const cid = `c${this.ids++}`;
    let settle!: Settle;
    const done = new Promise<[Record<string, unknown>, Files]>((resolve, reject) => { settle = { resolve, reject, done: false }; });
    s.pending.set(cid, settle);
    s.ops.set(cid, op);
    const cmd: Record<string, unknown> = { id: cid, op, args };
    if (blobs && Object.keys(blobs).length) cmd.blobs = Object.fromEntries(Object.entries(blobs).map(([k, v]) => [k, `/mcp/sw/blob/${v}`]));
    s.queue.push(cmd);
    s.waiter.poke();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), timeout * 1000); });
    try {
      const got = await Promise.race([done, late]);
      if (got !== 'late') return got;
      s.files.delete(cid);
      if (s.queue.includes(cmd)) {
        s.queue = s.queue.filter((x) => x !== cmd);
        s.pending.delete(cid);
        s.ops.delete(cid);
        throw new BridgeError(`SOLIDWORKS did not take the command within ${Math.floor(timeout)} s. It may be busy (a dialog box open?) or asleep. Check it and call sw_status.`);
      }
      s.pending.delete(cid);
      throw new BridgeError(`SOLIDWORKS is still working after ${Math.floor(timeout)} s. It will finish on its own; call sw_status, then sw_get_document, before doing anything else to this document.`);
    } finally {
      clearTimeout(timer);
      done.catch(() => {});
    }
  }
}

/** swbridge.version_tuple compare: -1, 0, 1. */
export function versionCmp(a: string | undefined | null, b: string): number {
  const t = (v: string | undefined | null) => { const p = String(v ?? '').split('.').slice(0, 3); return p.every((x) => /^\d+$/.test(x)) ? p.map(Number) : [0]; };
  const x = t(a), y = t(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? -1) - (y[i] ?? -1); if (d) return d < 0 ? -1 : 1; }
  return 0;
}
