// The sign-in pages are the Python server's, byte for byte (contract/pages.json "rendered" was made by auth.py).
import { describe, expect, it } from 'vitest';
import pages from '../contract/pages.json';
import { Pages, suggestPassword } from '../src/auth/pages';

const R = (pages as unknown as { base_mark: string; rendered: Record<string, string> }).rendered;
const BASE = (pages as unknown as { base_mark: string }).base_mark;
const mask = (h: string) => h.replace(/value="[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}"/g, 'value="PW-MASK"');

describe('sign-in pages', () => {
  const p = new Pages(BASE);
  const opts = { openSignup: false, accessCode: false };
  it('login, with and without an error', () => {
    expect(p.login('/', '', '', opts)).toBe(R.login);
    expect(p.login('/oauth/authorize?client_id=x', 'The email or password is wrong.', 'a@example.test', opts)).toBe(R.login_error);
  });
  it('early access, closed, notices and OAuth problems', () => {
    expect(p.access('/', 'That code is not right. Check it and try again.', 'abc')).toBe(R.access);
    expect(p.accessClosed()).toBe(R.access_closed);
    expect(p.notice('Set up KEVOS CAD on its own computer', 'Open KEVOS CAD on the computer it runs on.')).toBe(R.notice);
    expect(p.oauthProblem('The app sent a return address it did not register.')).toBe(R.oauth_problem);
  });
  it('consent, for a web app and for an app on this computer', () => {
    const ann = { name: 'Ann <A>', email: 'ann@example.test' } as never;
    expect(p.consent('Claude', 'https://claude.ai/api/mcp/auth_callback', ann, 'blob.sig')).toBe(R.consent);
    expect(p.consent('Inspector', 'http://localhost:6274/cb', null, 'b', 'apps.example.test')).toBe(R.consent_local);
  });
  it('setup and join (the suggested password masked)', () => {
    expect(mask(p.setup('/'))).toBe(R.setup);
    expect(mask(p.join('tok en', 'This invite link has expired or was already used. Ask for a new one.'))).toBe(R.join);
  });
  it('suggests strong passwords in four groups', () => {
    const a = suggestPassword(), b = suggestPassword();
    expect(a).toMatch(/^[A-HJ-NP-Za-km-z2-9]{4}(-[A-HJ-NP-Za-km-z2-9]{4}){3}$/);
    expect(a).not.toBe(b);
  });
});
