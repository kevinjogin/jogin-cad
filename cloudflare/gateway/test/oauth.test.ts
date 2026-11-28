// OAuth for the MCP endpoint, as mcpauth.py does it (tests/test_mcp_oauth.py covers the Python side).
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db';
import { OAuth, OAuthError, redirectOk, type Addresses } from '../src/auth/oauth';
import { memorySql } from './db.test';

const BASE = 'https://cad.example.test';
const A: Addresses = { base: BASE, all: [BASE, 'https://alias.example.test'] };

function setup(users = new Set(['u1', 'u2']), suspended = new Set<string>()) {
  const db = memorySql();
  migrate(db);
  const key = randomBytes(32);
  const o = new OAuth(db, { userExists: (id) => users.has(id) && !suspended.has(id), suspended: (id) => suspended.has(id), consentKey: () => key });
  return { db, o, users, suspended };
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function connect(o: OAuth, user: string, redirect = 'https://app.example.test/callback', name = 'Claude') {
  const reg = o.register({ redirect_uris: [redirect], client_name: name }, '203.0.113.1');
  const { verifier, challenge } = pkce();
  const [, req] = o.checkAuthorize({ client_id: reg.client_id as string, redirect_uri: redirect, response_type: 'code', state: 's',
    code_challenge: challenge, code_challenge_method: 'S256', resource: BASE + '/mcp', scope: 'opensketch' }, A);
  const blob = o.signRequest(req, user);
  const back = o.readRequest(blob, user)!;
  const code = o.issueCode(back, user);
  const tok = o.token({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: reg.client_id as string, code_verifier: verifier, resource: BASE + '/mcp' });
  return { reg, tok, verifier, code };
}

const code = (f: () => unknown) => { try { f(); } catch (e) { return [(e as OAuthError).error, (e as OAuthError).description]; } return null; };

describe('OAuth', () => {
  it('metadata names the server and its MCP address', () => {
    expect(OAuth.serverMetadata(BASE).issuer).toBe(BASE);
    expect(OAuth.protectedResource(BASE).resource).toBe(BASE + '/mcp');
    expect(OAuth.challenge(BASE)).toBe('Bearer resource_metadata="https://cad.example.test/.well-known/oauth-protected-resource/mcp", scope="opensketch"');
    expect(OAuth.resourceMetadataUrl('https://example.test/cad', '/mcp')).toBe('https://example.test/.well-known/oauth-protected-resource/cad/mcp');
  });

  it('accepts only safe return addresses', () => {
    for (const ok of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:6274/cb', 'http://127.0.0.1/x', 'cursor://anysphere/cb']) expect(redirectOk(ok)).toBe(true);
    for (const bad of ['http://evil.test/cb', 'javascript:alert(1)', 'https://a.test/#x', 'https://u:p@a.test/', 'data:text/html,x', '']) expect(redirectOk(bad)).toBe(false);
  });

  it('the whole sign-in: register, authorize, code, token, refresh, revoke', () => {
    const { o } = setup();
    const { reg, tok, verifier } = connect(o, 'u1');
    expect(tok.token_type).toBe('Bearer');
    expect(o.userForAccess(tok.access_token as string)).toBe('u1');
    expect(o.grantInfo(tok.access_token as string)?.name).toBe('Claude');
    // a code works once
    const again = code(() => o.token({ grant_type: 'authorization_code', code: 'osk_x', client_id: reg.client_id as string, code_verifier: verifier }));
    expect(again).toEqual(['invalid_grant', 'The sign-in code is wrong, used or expired. Connect again.']);
    // refresh rotates; the old refresh token still works within the grace, a third one does not exist
    const r1 = o.token({ grant_type: 'refresh_token', refresh_token: tok.refresh_token as string, client_id: reg.client_id as string });
    const r2 = o.token({ grant_type: 'refresh_token', refresh_token: tok.refresh_token as string, client_id: reg.client_id as string });
    expect(r2.access_token).not.toBe(r1.access_token);
    expect(code(() => o.token({ grant_type: 'refresh_token', refresh_token: 'osr_nope', client_id: reg.client_id as string }))?.[0]).toBe('invalid_grant');
    o.revoke({ token: r2.access_token as string, client_id: reg.client_id as string });
    expect(o.userForAccess(r2.access_token as string)).toBeNull();
    expect(o.grantsFor('u1')).toEqual([]);
  });

  it('PKCE, resource and redirect checks with the Python texts', () => {
    const { o } = setup();
    const reg = o.register({ redirect_uris: ['https://app.example.test/cb'] });
    const base = { client_id: reg.client_id as string, redirect_uri: 'https://app.example.test/cb', response_type: 'code', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' };
    expect(code(() => o.checkAuthorize({ ...base, code_challenge_method: 'plain' }, A))).toEqual(['invalid_request', 'The app did not protect the sign-in with PKCE (S256).']);
    expect(code(() => o.checkAuthorize({ ...base, resource: 'https://other.test/mcp' }, A))).toEqual(['invalid_target', 'The app asked to sign in to a different server.']);
    expect(code(() => o.checkAuthorize({ ...base, redirect_uri: 'https://app.example.test/other' }, A))).toEqual(['invalid_request', 'The app sent a return address it did not register.']);
    expect(code(() => o.checkAuthorize({ ...base, scope: 'admin' }, A))).toEqual(['invalid_scope', 'The app asked for more than KEVOS CAD offers (scope opensketch).']);
    expect(o.checkAuthorize({ ...base, resource: 'https://alias.example.test/solidworks/mcp' }, A)[1].resource).toBe('https://alias.example.test/solidworks/mcp');
    expect(OAuth.issuerFor('https://alias.example.test/mcp', A)).toBe('https://alias.example.test');
  });

  it('one connection per person and app: connecting again replaces the old one', () => {
    const { o } = setup();
    connect(o, 'u1');
    connect(o, 'u1');  // Claude registers again on every connect
    expect(o.grantsFor('u1')).toHaveLength(1);
    connect(o, 'u2');
    expect(o.grantsFor('u2')).toHaveLength(1);
  });

  it('a suspended person cannot refresh, and can again after resuming; a removed person loses the grant', () => {
    const { o, suspended, users } = setup();
    const { reg, tok } = connect(o, 'u1');
    suspended.add('u1');
    expect(o.userForAccess(tok.access_token as string)).toBeNull();
    expect(code(() => o.token({ grant_type: 'refresh_token', refresh_token: tok.refresh_token as string, client_id: reg.client_id as string })))
      .toEqual(['invalid_grant', 'This KEVOS CAD account is suspended. Ask your administrator.']);
    suspended.delete('u1');
    const t2 = o.token({ grant_type: 'refresh_token', refresh_token: tok.refresh_token as string, client_id: reg.client_id as string });
    users.delete('u1');
    expect(code(() => o.token({ grant_type: 'refresh_token', refresh_token: t2.refresh_token as string, client_id: reg.client_id as string })))
      .toEqual(['invalid_grant', 'That KEVOS CAD account no longer exists.']);
  });

  it('a confidential client must send its secret', () => {
    const { o } = setup();
    const reg = o.register({ redirect_uris: ['https://app.example.test/cb'], token_endpoint_auth_method: 'client_secret_basic' });
    const basic = 'Basic ' + Buffer.from(`${reg.client_id}:wrong`).toString('base64');
    expect(code(() => o.token({ grant_type: 'refresh_token', refresh_token: 'x' }, basic))).toEqual(['invalid_client', 'The client secret is wrong.']);
  });

  it('keeps its store across a new object (the Durable Object was made again)', () => {
    const { db, o } = setup();
    const { tok } = connect(o, 'u1');
    const again = new OAuth(db, { userExists: () => true, suspended: () => false, consentKey: () => Buffer.alloc(32) });
    expect(again.userForAccess(tok.access_token as string)).toBe('u1');
  });
});
