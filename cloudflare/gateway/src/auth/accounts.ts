// Accounts, invites and sessions: opensketch/accounts.py on the Durable Object's SQLite (Option B).
//
// The same rules and messages as the Python server. A user is kept as the Python server's own dict (the `doc` column:
// id, email, name, role, salt, hash, created, email_verified, google, mcp_n, pw_by, pw_at, suspended), so a data
// folder's users.json imports unchanged and every existing password still signs in: scrypt N 2^14, r 8, p 1, 32 bytes,
// a 16-byte salt (node:crypto in the Workers runtime gives the same hash byte for byte, about 37 ms of CPU).
// Sessions store only the SHA-256 of the cookie token, like sessions.json.

import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { getMeta, one, setMeta, type Sql } from '../db';

export const SESSION_DAYS = 90;
export const INVITE_DAYS = 7;
export const MIN_PASSWORD = 8;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ACCESS_RE = /^[A-Za-z0-9_-]{4,40}$/;
export const TESTER_DOMAIN = 'testers.opensketch.app';  // placeholder emails, never mailed
export const PASSWORD_BY = ['self', 'suggested', 'owner'] as const;

/** A plain-language reason the request was refused (shown on the form). */
export class AccountError extends Error {}

export type User = {
  id: string; email: string; name: string; role: 'owner' | 'member' | 'tester'; salt: string; hash: string;
  created: number; email_verified: boolean; google?: string; mcp_n?: number; pw_by?: string; pw_at?: number;
  suspended?: number;
};

export type PublicUser = {
  id: string; email: string; name: string; role: string; created: number | null; google: boolean; has_password: boolean;
  tester: boolean; password_by: string | null; password_at: number | null; suspended: boolean;
};

type Invite = { id: string; hash: string; created: number; expires: number; by: string; note: string };

const now = () => Math.floor(Date.now() / 1000);
export const sha = (token: string) => createHash('sha256').update(token).digest('hex');
const tokenUrlsafe = (n: number) => randomBytes(n).toString('base64url');

export function scryptHex(password: string, salt: Buffer): string {
  return scryptSync(Buffer.from(password, 'utf8'), salt, 32, { N: 2 ** 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex');
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8'), y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export function publicUser(u: User): PublicUser {
  return {
    id: u.id, email: u.email, name: u.name, role: u.role, created: u.created ?? null, google: !!u.google,
    has_password: !!u.hash, tester: u.role === 'tester',
    password_by: u.hash ? u.pw_by ?? null : null, password_at: u.hash ? u.pw_at ?? null : null, suspended: !!u.suspended,
  };
}

function stamp(u: User, by: string): void {
  u.pw_by = (PASSWORD_BY as readonly string[]).includes(by) ? by : 'self';
  u.pw_at = now();
}

/** What a person's account change means elsewhere (sessions are here; AI app grants are mcpauth's). */
export interface AccountHooks {
  dropApps(userId: string): void;
}

export class Accounts {
  constructor(private readonly db: Sql, private readonly hooks: AccountHooks = { dropApps: () => {} },
              private readonly env: Record<string, unknown> = {}) {}

  // ------------------------------------------------------------------ storage

  private users(): User[] {
    return this.db.all<{ doc: string }>('SELECT doc FROM users ORDER BY rowid').map((r) => JSON.parse(r.doc) as User);
  }

  private byId(id: string): User | undefined {
    const r = one<{ doc: string }>(this.db, 'SELECT doc FROM users WHERE id = ?', id);
    return r ? JSON.parse(r.doc) as User : undefined;
  }

  private byEmail(email: string): User | undefined {
    const r = one<{ doc: string }>(this.db, 'SELECT doc FROM users WHERE email = ? COLLATE NOCASE', email);
    return r ? JSON.parse(r.doc) as User : undefined;
  }

  private save(u: User): void {
    this.db.run('INSERT INTO users (id, email, doc) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email, doc = excluded.doc',
      u.id, u.email, JSON.stringify(u));
    setMeta(this.db, 'accounts.enabled', '1');  // from now on, no accounts reads as damaged, never as open
  }

  private delete(id: string): void {
    this.db.run('DELETE FROM users WHERE id = ?', id);
  }

  settingsDoc(): Record<string, unknown> {
    return JSON.parse(getMeta(this.db, 'settings') ?? '{}');
  }

  private saveSettings(s: Record<string, unknown>): void {
    setMeta(this.db, 'settings', JSON.stringify(s));
  }

  // ------------------------------------------------------------------ accounts

  anyUsers(): boolean {
    return !!one(this.db, 'SELECT 1 AS x FROM users LIMIT 1');
  }

  listUsers(): PublicUser[] { return this.users().map(publicUser); }

  /** An active account; a suspended one reads as gone (getAny shows it to the owner). */
  get(id: string): PublicUser | null {
    const u = this.byId(id);
    return u && !u.suspended ? publicUser(u) : null;
  }

  getAny(id: string): PublicUser | null {
    const u = this.byId(id);
    return u ? publicUser(u) : null;
  }

  /** The stored record (for the private address and the owner's views). */
  raw(id: string): User | undefined { return this.byId(id); }

  owner(): PublicUser | null {
    const u = this.users().find((x) => x.role === 'owner');
    return u ? publicUser(u) : null;
  }

  setSuspended(id: string, on: boolean): PublicUser {
    const u = this.byId(id);
    if (!u) throw new AccountError('No such account.');
    if (u.role === 'owner') throw new AccountError('The owner account cannot be suspended.');
    if (on) u.suspended = now(); else delete u.suspended;
    this.save(u);
    if (on) this.endSessions(id);
    return publicUser(u);
  }

  private checkNew(email: string, name: string, password: string | null, me = ''): [string, string] {
    email = (email || '').trim().toLowerCase();
    name = (name || '').trim().slice(0, 60);
    if (!EMAIL_RE.test(email) || email.length > 200 || email.endsWith('@' + TESTER_DOMAIN)) throw new AccountError('Enter a valid email address.');
    if (password !== null && (password || '').length < MIN_PASSWORD) throw new AccountError(`Use a password of at least ${MIN_PASSWORD} characters.`);
    const other = this.byEmail(email);
    if (other && other.id !== me) throw new AccountError('There is already an account with this email.');
    return [email, name || email.split('@')[0]];
  }

  private newUser(email: string, name: string, password: string | null, role: User['role'], google?: string, verified = false, by = 'self'): User {
    const salt = randomBytes(16);
    const u: User = {
      id: randomUUID().replace(/-/g, '').slice(0, 12), email, name, role, salt: salt.toString('hex'),
      hash: password ? scryptHex(password, salt) : '', created: now(), email_verified: !!(verified || google),
    };
    if (google) u.google = google;
    if (password) stamp(u, by);
    return u;
  }

  createOwner(email: string, name: string, password: string, by = 'self'): PublicUser {
    if (this.anyUsers()) throw new AccountError('KEVOS CAD is already set up. Sign in instead.');
    [email, name] = this.checkNew(email, name, password);
    const u = this.newUser(email, name, password, 'owner', undefined, true, by);
    this.save(u);
    return publicUser(u);
  }

  verify(email: string, password: string): PublicUser | null {
    email = (email || '').trim().toLowerCase();
    const u = this.byEmail(email);
    if (!u) {
      scryptHex(password || '', Buffer.from('0'.repeat(16)));  // the same time whether or not the email exists
      return null;
    }
    const ok = !!u.hash && same(scryptHex(password || '', Buffer.from(u.salt, 'hex')), u.hash);
    return ok ? publicUser(u) : null;
  }

  setPassword(id: string, fresh: string, current: string | null = null, by = 'self'): void {
    if ((fresh || '').length < MIN_PASSWORD) throw new AccountError(`Use a password of at least ${MIN_PASSWORD} characters.`);
    const u = this.byId(id);
    if (!u) throw new AccountError('No such account.');
    if (current !== null && u.hash && !same(scryptHex(current, Buffer.from(u.salt, 'hex')), u.hash)) throw new AccountError('The current password is wrong.');
    const salt = randomBytes(16);
    u.salt = salt.toString('hex');
    u.hash = scryptHex(fresh, salt);
    stamp(u, by);
    u.mcp_n = (u.mcp_n ?? 0) + 1;
    this.save(u);
    this.endSessions(id);
    this.hooks.dropApps(id);
  }

  findByEmail(email: string): PublicUser | null {
    const u = this.byEmail((email || '').trim().toLowerCase());
    return u ? publicUser(u) : null;
  }

  rename(id: string, name: string): PublicUser {
    name = (name || '').trim().slice(0, 60);
    if (!name) throw new AccountError('Enter a name.');
    const u = this.byId(id);
    if (!u) throw new AccountError('No such account.');
    u.name = name;
    this.save(u);
    return publicUser(u);
  }

  remove(id: string): void {
    const u = this.byId(id);
    if (!u) throw new AccountError('No such account.');
    if (u.role === 'owner') throw new AccountError('The owner account cannot be removed.');
    this.delete(id);
    this.endSessions(id);
  }

  // ------------------------------------------------------------------ private AI address (auth.mcp_token_for)

  mcpCounter(id: string): number { return this.byId(id)?.mcp_n ?? 0; }

  newMcpAddress(id: string): number {
    const u = this.byId(id);
    if (!u) throw new AccountError('No such account.');
    u.mcp_n = (u.mcp_n ?? 0) + 1;
    this.save(u);
    return u.mcp_n;
  }

  // ------------------------------------------------------------------ invites

  private invites(): Invite[] {
    return this.db.all<{ doc: string }>('SELECT doc FROM invites ORDER BY rowid').map((r) => JSON.parse(r.doc) as Invite);
  }

  createInvite(by: string, note = ''): string {
    const token = tokenUrlsafe(24);
    const t = now();
    this.db.run('DELETE FROM invites WHERE json_extract(doc, \'$.expires\') <= ?', t);
    const inv: Invite = { id: randomBytes(6).toString('hex'), hash: sha(token), created: t, expires: t + INVITE_DAYS * 86400, by,
      note: (note || '').trim().slice(0, 60) };
    this.db.run('INSERT INTO invites (id, hash, doc) VALUES (?, ?, ?)', inv.id, inv.hash, JSON.stringify(inv));
    return token;
  }

  private validInvite(token: string): Invite | undefined {
    const h = sha(token || '');
    const t = now();
    return this.invites().find((i) => same(i.hash, h) && i.expires > t);
  }

  inviteValid(token: string): boolean { return !!this.validInvite(token); }

  acceptInvite(token: string, email: string, name: string, password: string | null, google?: string, by = 'self'): PublicUser {
    const inv = this.validInvite(token);
    if (!inv) throw new AccountError('This invite link has expired or was already used. Ask for a new one.');
    [email, name] = this.checkNew(email, name, password);
    const u = this.newUser(email, name, password, 'member', google, false, by);
    this.save(u);
    this.db.run('DELETE FROM invites WHERE id = ?', inv.id);
    return publicUser(u);
  }

  createMember(email: string, name: string, password: string): PublicUser {
    if (!password) throw new AccountError(`Use a password of at least ${MIN_PASSWORD} characters.`);
    [email, name] = this.checkNew(email, name, password);
    const u = this.newUser(email, name, password, 'member', undefined, false, 'owner');
    this.save(u);
    return publicUser(u);
  }

  listInvites(): { id: string; created: number; expires: number; note: string }[] {
    const t = now();
    return this.invites().filter((i) => i.expires > t).map((i) => ({ id: i.id, created: i.created, expires: i.expires, note: i.note ?? '' }));
  }

  revokeInvite(id: string): boolean {
    const had = !!one(this.db, 'SELECT 1 AS x FROM invites WHERE id = ?', id);
    this.db.run('DELETE FROM invites WHERE id = ?', id);
    return had;
  }

  // ------------------------------------------------------------------ sessions

  startSession(userId: string): string {
    const token = tokenUrlsafe(32);
    const t = now();
    this.db.run('DELETE FROM sessions WHERE expires <= ?', t);
    this.db.run('INSERT INTO sessions (hash, user, created, expires) VALUES (?, ?, ?, ?)', sha(token), userId, t, t + SESSION_DAYS * 86400);
    return token;
  }

  sessionUser(token: string): PublicUser | null {
    if (!token) return null;
    const r = one<{ user: string; expires: number }>(this.db, 'SELECT user, expires FROM sessions WHERE hash = ?', sha(token));
    if (!r || r.expires <= Date.now() / 1000) return null;
    return this.get(r.user);
  }

  endSession(token: string): void { this.db.run('DELETE FROM sessions WHERE hash = ?', sha(token || '')); }

  endSessions(userId: string): void { this.db.run('DELETE FROM sessions WHERE user = ?', userId); }

  // ------------------------------------------------------------------ sign-up, early access, Google

  settings(): { open_signup: boolean } { return { open_signup: !!this.settingsDoc().open_signup }; }

  setOpenSignup(on: boolean): { open_signup: boolean } {
    const s = this.settingsDoc();
    s.open_signup = !!on;
    this.saveSettings(s);
    return this.settings();
  }

  maxTesters(): number {
    const n = Number(this.env.OPENSKETCH_MAX_TESTERS ?? 100);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 100;
  }

  accessSettings(): { code: string; on: boolean; source: 'app' | 'server' | 'none' } {
    const s = this.settingsDoc().access as { code?: string; on?: boolean } | undefined;
    if (!s) {
      const env = String(this.env.OPENSKETCH_ACCESS_CODE ?? '').trim();
      return { code: env, on: !!env, source: env ? 'server' : 'none' };
    }
    return { code: s.code ?? '', on: !!(s.on && s.code), source: 'app' };
  }

  accessCode(): string | null {
    const s = this.accessSettings();
    return s.on ? s.code : null;
  }

  setAccess(code: string | null = null, on: boolean | null = null): ReturnType<Accounts['accessSettings']> {
    const cur = this.accessSettings();
    const c = code === null ? cur.code : code.trim();
    if (c && !ACCESS_RE.test(c)) throw new AccountError('Use 4 to 40 letters, numbers, - or _ for the code.');
    const o = on === null ? cur.on : !!on;
    if (o && !c) throw new AccountError('Enter a code first.');
    const s = this.settingsDoc();
    s.access = { code: c, on: o };
    this.saveSettings(s);
    return this.accessSettings();
  }

  checkAccess(given: string): boolean {
    const code = this.accessCode();
    return !!code && same((given || '').trim().toLowerCase(), code.toLowerCase());
  }

  createTester(): PublicUser {
    if (!this.anyUsers()) throw new AccountError('Create the owner account first.');
    if (this.users().filter((u) => u.role === 'tester').length >= this.maxTesters()) {
      throw new AccountError('Early access is full right now. Ask the person who gave you the code.');
    }
    const s = this.settingsDoc();
    const n = Number(s.testers_made ?? 0) + 1;
    s.testers_made = n;
    this.saveSettings(s);
    const u = this.newUser(`tester${n}-${randomBytes(3).toString('hex')}@${TESTER_DOMAIN}`, `Internal tester ${n}`, null, 'tester');
    this.save(u);
    return publicUser(u);
  }

  testerIds(): string[] { return this.users().filter((u) => u.role === 'tester').map((u) => u.id); }

  keepTester(id: string, email: string, name: string, password: string | null, google?: string): PublicUser {
    const u = this.byId(id);
    if (!u || u.role !== 'tester') throw new AccountError('Only early-access accounts can do this.');
    if (u.hash || u.google) throw new AccountError('Your account is kept already. Change your password instead.');
    if (google && this.users().some((x) => x.google === google && x.id !== id)) throw new AccountError('That Google account already has an account here.');
    [email, name] = this.checkNew(email, name || u.name, google ? null : (password || ''), id);
    u.email = email;
    u.name = name;
    if (google) { u.google = google; u.email_verified = true; }
    else {
      const salt = randomBytes(16);
      u.salt = salt.toString('hex');
      u.hash = scryptHex(password!, salt);
      u.email_verified = false;
      stamp(u, 'self');
    }
    this.save(u);
    return publicUser(u);
  }

  removeTesters(): string[] {
    const gone = this.testerIds();
    for (const id of gone) { this.delete(id); this.endSessions(id); }
    return gone;
  }

  signUp(email: string, name: string, password: string | null, google?: string, by = 'self'): PublicUser {
    if (!this.anyUsers()) throw new AccountError('Create the owner account first.');
    if (!this.settingsDoc().open_signup) throw new AccountError('This server is invite-only. Ask the owner for an invite link.');
    [email, name] = this.checkNew(email, name, password);
    const u = this.newUser(email, name, password, 'member', google, false, by);
    this.save(u);
    return publicUser(u);
  }

  /**
   * The account for a Google sign-in (accounts.google_user): already linked to this Google id, or (verified email) the
   * account with that email, which gets linked. An unproven typed account is taken over: its password is cleared and
   * its sessions, AI apps and private address end. A non-managed address never takes over an account with a password.
   */
  googleUser(sub: string, email: string, verified: boolean, managed = true): PublicUser | null {
    let u = this.users().find((x) => x.google === sub);
    let took: string | null = null;
    if (!u && verified) {
      u = this.byEmail((email || '').trim().toLowerCase());
      if (u && !managed && u.hash) throw new AccountError('There is already an account with this email. Sign in with its password.');
      if (u) {
        if (u.hash && !u.email_verified && u.role !== 'owner') {
          u.salt = randomBytes(16).toString('hex');
          u.hash = '';
          u.mcp_n = (u.mcp_n ?? 0) + 1;
          took = u.id;
        }
        u.google = sub;
        u.email_verified = true;
        this.save(u);
      }
    }
    if (took) { this.endSessions(took); this.hooks.dropApps(took); }
    return u ? publicUser(u) : null;
  }
}
