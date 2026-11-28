// Accounts on SQLite: the Python server's own users (made by accounts.py, test/fixtures/python-users.json) sign in
// with their passwords, and the rules and messages are the Python server's.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AccountError, Accounts, type User } from '../src/auth/accounts';
import { migrate } from '../src/db';
import { memorySql } from './db.test';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/python-users.json', import.meta.url), 'utf8')) as
  { users: User[]; passwords: Record<string, string> };

function fresh() {
  const db = memorySql();
  migrate(db);
  const dropped: string[] = [];
  return { db, acc: new Accounts(db, { dropApps: (id) => dropped.push(id) }), dropped };
}

function importUsers(db: ReturnType<typeof memorySql>, users: User[]) {
  for (const u of users) db.run('INSERT INTO users (id, email, doc) VALUES (?, ?, ?)', u.id, u.email, JSON.stringify(u));
}

describe('accounts made by the Python server', () => {
  it('sign in with their passwords (scrypt hashes are the same)', () => {
    const { db, acc } = fresh();
    importUsers(db, fixture.users);
    for (const [email, pw] of Object.entries(fixture.passwords)) {
      expect(acc.verify(email, pw)?.email).toBe(email);
      expect(acc.verify(email, pw + 'x')).toBeNull();
      expect(acc.verify(email.toUpperCase(), pw)?.email).toBe(email);
    }
    expect(acc.verify('nobody@example.test', 'whatever-1')).toBeNull();
    const tester = fixture.users.find((u) => u.role === 'tester')!;
    expect(acc.verify(tester.email, '')).toBeNull();  // no password at all
    expect(acc.owner()?.email).toBe('owner@example.test');
  });
});

describe('accounts', () => {
  it('the first account is the owner, once', () => {
    const { acc } = fresh();
    const o = acc.createOwner('Boss@Example.test', '', 'long-enough-1');
    expect([o.role, o.email, o.name, o.password_by]).toEqual(['owner', 'boss@example.test', 'boss', 'self']);
    expect(() => acc.createOwner('x@example.test', 'X', 'long-enough-1')).toThrow('KEVOS CAD is already set up. Sign in instead.');
  });

  it('checks emails, passwords and duplicates with the same messages', () => {
    const { acc } = fresh();
    acc.createOwner('a@example.test', 'A', 'long-enough-1');
    const msg = (f: () => unknown) => { try { f(); } catch (e) { return (e as AccountError).message; } return ''; };
    expect(msg(() => acc.createMember('not-an-email', 'B', 'long-enough-1'))).toBe('Enter a valid email address.');
    expect(msg(() => acc.createMember('b@example.test', 'B', 'short'))).toBe('Use a password of at least 8 characters.');
    expect(msg(() => acc.createMember('A@example.test', 'B', 'long-enough-1'))).toBe('There is already an account with this email.');
  });

  it('a new password ends sessions and AI apps; suspension hides the account', () => {
    const { acc, dropped } = fresh();
    acc.createOwner('a@example.test', 'A', 'long-enough-1');
    const m = acc.createMember('m@example.test', 'M', 'first-password');
    const tok = acc.startSession(m.id);
    expect(acc.sessionUser(tok)?.id).toBe(m.id);
    acc.setPassword(m.id, 'second-password', 'first-password');
    expect(acc.sessionUser(tok)).toBeNull();
    expect(dropped).toEqual([m.id]);
    expect(acc.mcpCounter(m.id)).toBe(1);
    expect(() => acc.setPassword(m.id, 'third-password', 'wrong-one-x')).toThrow('The current password is wrong.');
    acc.setSuspended(m.id, true);
    expect(acc.get(m.id)).toBeNull();
    expect(acc.getAny(m.id)?.suspended).toBe(true);
    expect(() => acc.setSuspended(acc.owner()!.id, true)).toThrow('The owner account cannot be suspended.');
  });

  it('invites work once and expire; open sign-up only when on', () => {
    const { acc } = fresh();
    const o = acc.createOwner('a@example.test', 'A', 'long-enough-1');
    const t = acc.createInvite(o.id, 'for B');
    expect(acc.inviteValid(t)).toBe(true);
    expect(acc.listInvites()[0].note).toBe('for B');
    acc.acceptInvite(t, 'b@example.test', 'B', 'long-enough-2');
    expect(() => acc.acceptInvite(t, 'c@example.test', 'C', 'long-enough-3')).toThrow('This invite link has expired or was already used. Ask for a new one.');
    expect(() => acc.signUp('d@example.test', 'D', 'long-enough-4')).toThrow('This server is invite-only. Ask the owner for an invite link.');
    acc.setOpenSignup(true);
    expect(acc.signUp('d@example.test', 'D', 'long-enough-4').role).toBe('member');
  });

  it('early access makes testers, at most the limit, and a tester keeps the account', () => {
    const { acc } = fresh();
    acc.createOwner('a@example.test', 'A', 'long-enough-1');
    expect(acc.checkAccess('abcd')).toBe(false);
    acc.setAccess('Early-1', true);
    expect(acc.checkAccess('  early-1 ')).toBe(true);
    const t = acc.createTester();
    expect(t.name).toBe('Internal tester 1');
    const kept = acc.keepTester(t.id, 't@example.test', '', 'tester-password');
    expect([kept.email, kept.has_password, kept.tester]).toEqual(['t@example.test', true, true]);
    expect(() => acc.keepTester(t.id, 't2@example.test', '', 'tester-password')).toThrow('Your account is kept already. Change your password instead.');
  });

  it('a verified Google sign-in takes over an unproven typed account', () => {
    const { acc, dropped } = fresh();
    acc.createOwner('a@example.test', 'A', 'long-enough-1');
    acc.setOpenSignup(true);
    const m = acc.signUp('g@gmail.com', 'G', 'typed-password');
    const tok = acc.startSession(m.id);
    const u = acc.googleUser('sub-1', 'g@gmail.com', true, true);
    expect(u?.id).toBe(m.id);
    expect(u?.has_password).toBe(false);
    expect(acc.sessionUser(tok)).toBeNull();
    expect(dropped).toContain(m.id);
    expect(acc.googleUser('sub-1', 'other@gmail.com', false)?.id).toBe(m.id);  // linked by the Google id now
  });
});
