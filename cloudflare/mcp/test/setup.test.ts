import { describe, expect, it } from 'vitest';
import { guardSetup, setupOpen } from '../src/setup';
import { serverEnv } from '../src/settings';

const KEY = 'k'.repeat(24);
const B = 'https://kevos-cad.example.workers.dev';

describe('setup of a fresh store', () => {
  it('is closed without SETUP_KEY: nothing is guarded and the server keeps refusing an empty store', async () => {
    expect(setupOpen(undefined)).toBe(false);
    expect(setupOpen('short')).toBe(false);
    expect((await guardSetup(new Request(`${B}/setup`), undefined)).refuse).toBeNull();
    expect(serverEnv({})).not.toHaveProperty('OPENSKETCH_PERSIST_EMPTY_OK');
    expect(serverEnv({ SETUP_KEY: KEY }).OPENSKETCH_PERSIST_EMPTY_OK).toBe('1');
    expect(serverEnv({ SETUP_KEY: KEY })).not.toHaveProperty('SETUP_KEY');
  });

  it('takes /setup only from the browser that opened it with the key', async () => {
    const anon = await guardSetup(new Request(`${B}/setup`), KEY);
    expect(anon.refuse?.status).toBe(403);
    const wrong = await guardSetup(new Request(`${B}/setup?key=nope`), KEY);
    expect(wrong.refuse?.status).toBe(403);
    const ok = await guardSetup(new Request(`${B}/setup?key=${KEY}`), KEY);
    expect(ok.refuse).toBeNull();
    expect(ok.setCookie).toMatch(/^kevos_setup=[0-9a-f]{64}; Path=\/setup; Max-Age=1800; HttpOnly; Secure; SameSite=Strict$/);
    const value = ok.setCookie!.split(';')[0];
    const post = await guardSetup(new Request(`${B}/setup`, { method: 'POST', headers: { cookie: `a=b; ${value}` } }), KEY);
    expect(post.refuse).toBeNull();
    const forged = await guardSetup(new Request(`${B}/setup`, { method: 'POST', headers: { cookie: 'kevos_setup=' + '0'.repeat(64) } }), KEY);
    expect(forged.refuse?.status).toBe(403);
  });

  it('leaves every other path alone', async () => {
    for (const p of ['/', '/login', '/mcp', '/setupx', '/v2/device/next'])
      expect((await guardSetup(new Request(`${B}${p}`), KEY)).refuse).toBeNull();
  });
});
