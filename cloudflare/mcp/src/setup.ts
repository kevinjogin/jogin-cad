// A fresh JOGIN CAD (an empty data store) is set up by its owner only. The server lets the first person who submits
// /setup own it, and the Worker's address is public, so while SETUP_KEY (a Worker secret) is set:
// - the server may start with an empty store (OPENSKETCH_PERSIST_EMPTY_OK, settings.ts serverEnv);
// - /setup answers only a browser that opened /setup?key=<SETUP_KEY> once (it gets a short-lived cookie for the form).
// Once the owner account exists the server never shows /setup again; delete the secret then
// (`wrangler secret delete SETUP_KEY`): without it an empty store keeps the server closed (503), as before.

const COOKIE = 'jogin_setup';
const MAX_AGE = 1800; // s: time to fill in the form

async function digest(s: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function cookie(request: Request, name: string): string {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

/** Whether SETUP_KEY is set (a fresh store may be set up). */
export const setupOpen = (key: unknown): key is string => typeof key === 'string' && key.trim().length >= 16;

/**
 * For /setup while SETUP_KEY is set: null to pass the request on (with the cookie to add to the answer, if any), or
 * the refusal. Other paths: always null.
 */
export async function guardSetup(request: Request, key: unknown): Promise<{ refuse: Response | null; setCookie: string | null }> {
  const url = new URL(request.url);
  if (url.pathname !== '/setup' || !setupOpen(key)) return { refuse: null, setCookie: null };
  const want = await digest(key.trim());
  const given = url.searchParams.get('key');
  if (given !== null) {
    if (!same(await digest(given), want)) return { refuse: refused(), setCookie: null };
    return { refuse: null, setCookie: `${COOKIE}=${want}; Path=/setup; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Strict` };
  }
  if (same(cookie(request, COOKIE), want)) return { refuse: null, setCookie: null };
  return { refuse: refused(), setCookie: null };
}

function refused(): Response {
  return new Response('JOGIN CAD is being set up by its owner. Open the setup address you were given.', {
    status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}
