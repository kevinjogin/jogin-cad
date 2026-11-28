import { describe, expect, it } from 'vitest';
import { classify, classifyRequest, Gate, MAX_HELD, NOT_FOUND_KEY, refreshCopies, storedCopies, type Copies, type Copy, type Server } from '../src/gate';

const BASE = 'https://kevos-cad.example.workers.dev';

/** A stand-in for the Container: running or not, and what it answers. */
function fakeServer(running = false) {
  const state = {
    running, starts: 0, stops: 0, forwarded: [] as string[],
    answer: (req: Request): Response | Promise<Response> => new Response(`server ${new URL(req.url).pathname}`),
  };
  const later: Promise<unknown>[] = [];
  const server: Server = {
    running: () => state.running,
    forward: async (req) => { state.forwarded.push(new URL(req.url).pathname); return state.answer(req); },
    stop: async () => { state.stops++; state.running = false; },
    waitUntil: (p) => { later.push(p); },
  };
  const start = async () => { state.starts++; state.running = true; return null; };
  return { state, server, start, settle: () => Promise.all(later) };
}

function clock(t = 1_000_000) {
  const timers: { at: number; fn: () => void }[] = [];
  return {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => { const h = { at: t + ms, fn }; timers.push(h); return h; },
    clearTimer: (h: unknown) => { const i = timers.indexOf(h as never); if (i >= 0) timers.splice(i, 1); },
    advance(ms: number) {
      t += ms;
      for (const h of timers.filter((x) => x.at <= t)) { timers.splice(timers.indexOf(h), 1); h.fn(); }
    },
  };
}

const poll = (path = '/v2/device/next', wait = 25) => new Request(`${BASE}${path}?session=s1&wait=${wait}`);
const heartbeat = () => new Request(`${BASE}/v2/device/status`, { method: 'POST', body: '{}' });

describe('classify', () => {
  it('knows the computers\' polls and heartbeats; everything else is work', () => {
    expect(classify('GET', '/v2/device/next')).toBe('poll');
    expect(classify('GET', '/mcp/sw/next')).toBe('poll');
    expect(classify('POST', '/v2/device/status')).toBe('heartbeat');
    expect(classify('POST', '/v2/device/next')).toBe('work');
    expect(classify('POST', '/v2/device/hello')).toBe('work');
    expect(classify('POST', '/mcp/sw/hello')).toBe('work');
    expect(classify('POST', '/mcp')).toBe('work');
    expect(classify('GET', '/', { signedIn: true })).toBe('work');
    expect(classify('POST', '/v2/device/result')).toBe('work');
  });

  it('public pages and their files are visits for people who are not signed in', () => {
    for (const p of ['/', '/overview', '/docs', '/privacy', '/login', '/favicon.svg', '/ui/cados.css', '/fonts/inter.woff2']) {
      expect(classify('GET', p)).toBe('public');
      expect(classify('HEAD', p)).toBe('public');
      expect(classify('GET', p, { signedIn: true })).toBe('work');
    }
    expect(classify('GET', '/login', { query: 'next=/dashboard' })).toBe('work');
    expect(classify('GET', '/ui/app.js', { query: 'v=2' })).toBe('public');
    expect(classify('POST', '/login')).toBe('work');
    expect(classify('GET', '/dashboard')).toBe('work');
    expect(classify('GET', '/setup')).toBe('work');
  });

  it('a path the server does not have is unknown, signed in or not', () => {
    for (const p of ['/wp-login.php', '/.env', '/admin.php', '/cgi-bin/x', '/robots.txt']) {
      expect(classify('GET', p)).toBe('unknown');
      expect(classify('POST', p, { signedIn: true })).toBe('unknown');
    }
    expect(classify('GET', '/mcp/abc')).toBe('work');
    expect(classify('GET', '/.well-known/oauth-authorization-server')).toBe('work');
  });

  it('reads the session cookie from the request', () => {
    expect(classifyRequest(new Request(`${BASE}/`))).toBe('public');
    expect(classifyRequest(new Request(`${BASE}/`, { headers: { cookie: 'a=1; opensketch_user=abc' } }))).toBe('work');
    expect(classifyRequest(new Request(`${BASE}/`, { headers: { cookie: 'opensketch_user=' } }))).toBe('public');
  });
});

function memoryCopies(): Copies & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return Object.assign(storedCopies({ get: (k) => map.get(k), put: (k, v) => { map.set(k, v); } }, 'v1'), { map });
}

describe('Gate: visitors never start the server or count as work', () => {
  const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

  it('while it runs, the server answers a visitor, the answer is kept, and the idle time is not reset', async () => {
    const c = clock();
    const f = fakeServer(true);
    f.state.answer = () => html('<h1>KEVOS CAD</h1>');
    const copies = memoryCopies();
    const gate = new Gate(f.server, { idleMs: 60_000, ...c, copies });
    c.advance(59_000);
    const r = await gate.handle(new Request(`${BASE}/overview`), 'public', f.start);
    expect(await r.text()).toBe('<h1>KEVOS CAD</h1>');
    expect(copies.get('/overview')?.status).toBe(200);
    c.advance(2_000);
    expect(gate.idle()).toBe(true);
  });

  it('while it sleeps, the copy answers and nothing starts', async () => {
    const c = clock();
    const f = fakeServer(false);
    const copies = memoryCopies();
    copies.put('/overview', { status: 200, headers: [['content-type', 'text/html']], body: new TextEncoder().encode('kept') });
    const gate = new Gate(f.server, { idleMs: 60_000, ...c, copies });
    const r = await gate.handle(new Request(`${BASE}/overview`), 'public', f.start);
    expect(await r.text()).toBe('kept');
    expect(r.headers.get('kevos-copy')).toBe('1');
    const h = await gate.handle(new Request(`${BASE}/overview`, { method: 'HEAD' }), 'public', f.start);
    expect(h.status).toBe(200);
    expect(f.state.starts).toBe(0);
  });

  it('a public page with no copy yet starts the server once, as work', async () => {
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000, copies: memoryCopies() });
    await gate.handle(new Request(`${BASE}/`), 'public', f.start);
    expect(f.state.starts).toBe(1);
  });

  it('a path the server does not have gets the 404 copy, or a plain 404, and never starts it', async () => {
    const f = fakeServer(false);
    const copies = memoryCopies();
    const gate = new Gate(f.server, { idleMs: 60_000, copies });
    const plain = await gate.handle(new Request(`${BASE}/wp-login.php`), 'unknown', f.start);
    expect(plain.status).toBe(404);
    copies.put(NOT_FOUND_KEY, { status: 404, headers: [['content-type', 'text/html']], body: new TextEncoder().encode('branded 404') });
    const branded = await gate.handle(new Request(`${BASE}/.env`, { method: 'POST' }), 'unknown', f.start);
    expect([branded.status, await branded.text()]).toEqual([404, 'branded 404']);
    expect(f.state.starts).toBe(0);
  });

  it('a copy from an earlier deploy is not served', () => {
    const map = new Map<string, unknown>();
    const kv = { get: (k: string) => map.get(k), put: (k: string, v: unknown) => { map.set(k, v); } };
    storedCopies(kv, 'old').put('/', { status: 200, headers: [], body: new Uint8Array([1]) });
    expect(storedCopies(kv, 'new').get('/')).toBeUndefined();
    expect(storedCopies(kv, 'old').get('/')?.status).toBe(200);
  });

  it('refreshCopies keeps the public pages, the files they use and the 404 page, never a cookie', async () => {
    const files: Record<string, Response | (() => Response)> = {
      '/': () => html('<link href="/ui/cados.css"><img src="/ui/og.png"><a href="/dashboard">x</a>'),
      '/ui/cados.css': () => new Response('@font-face{src:url(/fonts/inter.woff2)}', { headers: { 'content-type': 'text/css' } }),
      '/fonts/inter.woff2': () => new Response('font'),
      '/ui/og.png': () => new Response('png'),
      '/login': () => new Response('x', { headers: { 'content-type': 'text/html', 'set-cookie': 'a=1' } }),
      [NOT_FOUND_KEY]: () => html('nope', 404),
    };
    const asked: string[] = [];
    const copies = memoryCopies();
    const n = await refreshCopies(async (p) => { asked.push(p); const f = files[p]; return f ? (typeof f === 'function' ? f() : f) : html('none', 404); }, copies);
    for (const p of ['/', '/ui/cados.css', '/fonts/inter.woff2', '/ui/og.png', NOT_FOUND_KEY]) expect(copies.get(p), p).toBeDefined();
    expect(copies.get('/login')).toBeUndefined();
    expect(asked).not.toContain('/dashboard');
    expect(n).toBe(5);
    const kept = copies.get('/') as Copy;
    expect(kept.headers.some(([k]) => k === 'content-length')).toBe(false);
  });
});

describe('Gate while the server sleeps', () => {
  it('holds a poll for its wait and answers 204 without starting the server', async () => {
    const c = clock();
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    const p = gate.handle(poll(), 'poll', f.start);
    expect(gate.heldCount).toBe(1);
    c.advance(24_000);
    expect(gate.heldCount).toBe(1);
    c.advance(1_000);
    const r = await p;
    expect(r.status).toBe(204);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('kevos-server-time')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(f.state.starts).toBe(0);
    expect(f.state.forwarded).toEqual([]);
  });

  it('never holds longer than 25 s, whatever the poll asks', async () => {
    const c = clock();
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    const p = gate.handle(poll('/mcp/sw/next', 600), 'poll', f.start);
    c.advance(25_000);
    expect((await p).status).toBe(204);
  });

  it('takes a heartbeat with 200 and starts nothing', async () => {
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000, ...clock() });
    const r = await gate.handle(heartbeat(), 'heartbeat', f.start);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({});
    expect(f.state.starts).toBe(0);
  });

  it('starts the server for work and releases held polls at once, so the computers reconnect', async () => {
    const c = clock();
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    const held = [gate.handle(poll(), 'poll', f.start), gate.handle(poll('/mcp/sw/next'), 'poll', f.start)];
    expect(gate.heldCount).toBe(2);
    const work = await gate.handle(new Request(`${BASE}/mcp`, { method: 'POST', body: '{}' }), 'work', f.start);
    expect(f.state.starts).toBe(1);
    expect(gate.heldCount).toBe(0);
    for (const r of await Promise.all(held)) expect(r.status).toBe(204);
    expect(await work.text()).toBe('server /mcp');
    // the next poll reaches the server
    const next = await gate.handle(poll(), 'poll', f.start);
    expect(await next.text()).toBe('server /v2/device/next');
  });

  it('answers a start failure and keeps the polls held', async () => {
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000, ...clock() });
    void gate.handle(poll(), 'poll', f.start);
    const r = await gate.handle(new Request(`${BASE}/`), 'work', async () => new Response('down', { status: 503 }));
    expect(r.status).toBe(503);
    expect(gate.heldCount).toBe(1);
    expect(gate.workInFlight).toBe(0);
  });

  it('answers polls beyond the limit at once', async () => {
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000, ...clock() });
    for (let i = 0; i < MAX_HELD; i++) void gate.handle(poll(), 'poll', f.start);
    const r = await gate.handle(poll(), 'poll', f.start);
    expect(r.status).toBe(204);
    expect(gate.heldCount).toBe(MAX_HELD);
  });

  it('lets an aborted poll go', async () => {
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000, ...clock() });
    const ac = new AbortController();
    const p = gate.handle(new Request(`${BASE}/v2/device/next?wait=25`, { signal: ac.signal }), 'poll', f.start);
    ac.abort();
    expect((await p).status).toBe(204);
    expect(gate.heldCount).toBe(0);
  });
});

describe('Gate while the server runs', () => {
  it('forwards polls and heartbeats without counting them as work, and stops the server when idle', async () => {
    const c = clock();
    const f = fakeServer(true);
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    expect(await (await gate.handle(poll(), 'poll', f.start)).text()).toBe('server /v2/device/next');
    c.advance(30_000);
    expect(await (await gate.handle(heartbeat(), 'heartbeat', f.start)).text()).toBe('server /v2/device/status');
    c.advance(30_000);
    // a minute without work: this poll stops the server and is held here instead
    const p = gate.handle(poll(), 'poll', f.start);
    await f.settle();
    expect(f.state.stops).toBe(1);
    expect(f.state.running).toBe(false);
    c.advance(25_000);
    expect((await p).status).toBe(204);
    expect(f.state.forwarded).toEqual(['/v2/device/next', '/v2/device/status']);
  });

  it('does not stop while work is in flight (a long MCP answer streaming)', async () => {
    const c = clock();
    const f = fakeServer(true);
    let finish: () => void = () => {};
    f.state.answer = () => new Response(new ReadableStream({
      start(ctl) { ctl.enqueue(new TextEncoder().encode('event: ping\n\n')); finish = () => ctl.close(); },
    }));
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    const r = await gate.handle(new Request(`${BASE}/mcp`, { method: 'POST', body: '{}' }), 'work', f.start);
    const reading = r.text();
    expect(gate.workInFlight).toBe(1);
    c.advance(120_000);
    f.state.answer = (req) => new Response(`server ${new URL(req.url).pathname}`);
    await gate.handle(poll(), 'poll', f.start);
    expect(f.state.stops).toBe(0);
    finish();
    expect(await reading).toBe('event: ping\n\n');
    await f.settle();
    expect(gate.workInFlight).toBe(0);
    // idle is counted from the end of the answer
    c.advance(59_000);
    await gate.handle(poll(), 'poll', f.start);
    expect(f.state.stops).toBe(0);
    c.advance(1_000);
    void gate.handle(poll(), 'poll', f.start);
    await f.settle();
    expect(f.state.stops).toBe(1);
  });

  it('answers 204 for a poll the stopping server cut off', async () => {
    const f = fakeServer(true);
    f.state.answer = () => { f.state.running = false; throw new Error('connection reset'); };
    const gate = new Gate(f.server, { idleMs: 60_000, ...clock() });
    expect((await gate.handle(poll(), 'poll', f.start)).status).toBe(204);
    f.state.running = true;
    f.state.answer = () => { f.state.running = false; return new Response('gone', { status: 502 }); };
    expect((await gate.handle(heartbeat(), 'heartbeat', f.start)).status).toBe(200);
  });

  it('passes the server\'s own answers through (a 409 session end)', async () => {
    const f = fakeServer(true);
    f.state.answer = () => Response.json({ type: 'session.end', reason: 'restarted' }, { status: 409 });
    const gate = new Gate(f.server, { idleMs: 60_000, ...clock() });
    const r = await gate.handle(poll(), 'poll', f.start);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { reason: string }).reason).toBe('restarted');
  });

  it('starts the server again for work that arrives while it stops', async () => {
    const c = clock();
    const f = fakeServer(true);
    let release: () => void = () => {};
    f.server.stop = () => new Promise<void>((res) => { release = () => { f.state.running = false; f.state.stops++; res(); }; });
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    c.advance(60_000);
    void gate.handle(poll(), 'poll', f.start); // begins the stop
    const work = gate.handle(new Request(`${BASE}/`), 'work', f.start);
    release();
    expect(await (await work).text()).toBe('server /');
    expect(f.state.stops).toBe(1);
    expect(f.state.starts).toBe(1);
  });
});

describe('Gate: a running CAD command keeps the server up (busy check)', () => {
  function busyServer(answers: (boolean | Error)[]) {
    const f = fakeServer(true);
    const asked: number[] = [];
    f.server.busy = async () => {
      asked.push(1);
      const a = answers.length > 1 ? answers.shift()! : answers[0];
      if (a instanceof Error) throw a;
      return a;
    };
    return { ...f, asked };
  }

  it('does not stop while the server reports a command still running, and stops once it has finished', async () => {
    const c = clock();
    const f = busyServer([true, false]);
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    c.advance(61_000);
    expect(await gate.idleCheck()).toBe(false);
    expect(f.state.stops).toBe(0);
    expect(f.asked.length).toBe(1);
    // a busy answer counts as work: the next check waits for the full idle time again
    c.advance(30_000);
    expect(await gate.idleCheck()).toBe(false);
    expect(f.asked.length).toBe(1);
    c.advance(31_000);
    expect(await gate.idleCheck()).toBe(true);
    await f.settle();
    expect(f.state.stops).toBe(1);
  });

  it('treats an unknown answer as busy', async () => {
    const c = clock();
    const f = busyServer([new Error('no answer')]);
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    c.advance(61_000);
    expect(await gate.idleCheck()).toBe(false);
    expect(f.state.stops).toBe(0);
  });

  it('asks only once at a time, however many polls arrive', async () => {
    const c = clock();
    const f = fakeServer(true);
    let release!: (b: boolean) => void;
    let asked = 0;
    f.server.busy = () => { asked++; return new Promise<boolean>((r) => { release = r; }); };
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    c.advance(61_000);
    const polls = [gate.handle(poll(), 'poll', f.start), gate.handle(poll(), 'poll', f.start), gate.handle(heartbeat(), 'heartbeat', f.start)];
    await Promise.all(polls);
    expect(asked).toBe(1);
    release(false);
    await f.settle();
    expect(f.state.stops).toBe(1);
  });

  it('never checks or stops a server that is not running', async () => {
    const c = clock();
    const f = busyServer([false]);
    f.state.running = false;
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    c.advance(61_000);
    expect(await gate.idleCheck()).toBe(false);
    expect(f.asked.length).toBe(0);
  });

  it('never checks during work in flight', async () => {
    const c = clock();
    const f = busyServer([false]);
    let finish!: () => void;
    f.state.answer = () => new Response(new ReadableStream({ start(ctl) { finish = () => ctl.close(); } }));
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    const r = await gate.handle(new Request(`${BASE}/mcp`, { method: 'POST', body: '{}' }), 'work', f.start);
    const reading = r.text();
    c.advance(10 * 60_000);
    expect(await gate.idleCheck()).toBe(false);
    expect(f.asked.length).toBe(0);
    finish(); await reading; await f.settle();
  });
});

describe('Gate: the last work time survives the Durable Object being made again', () => {
  it('reads the kept time, so a new object does not stop a server that just worked', async () => {
    const c = clock();
    const f = fakeServer(true);
    const gate = new Gate(f.server, { idleMs: 60_000, ...c, load: () => c.now() - 10_000 });
    expect(gate.lastWorkAt).toBe(c.now() - 10_000);
    expect(gate.idle()).toBe(false);
    c.advance(51_000);
    expect(gate.idle()).toBe(true);
  });

  it('ignores a kept value that is not a time', () => {
    const c = clock();
    const gate = new Gate(fakeServer(true).server, { idleMs: 60_000, ...c, load: () => Number.NaN });
    expect(gate.lastWorkAt).toBe(c.now());
  });

  it('keeps the time after each piece of work, and at most every 30 s while work starts', async () => {
    const c = clock();
    const f = fakeServer(true);
    const saved: number[] = [];
    const gate = new Gate(f.server, { idleMs: 60_000, ...c, save: (t) => saved.push(t) });
    const work = () => gate.handle(new Request(`${BASE}/mcp`, { method: 'POST' }), 'work', f.start);
    await (await work()).text(); await f.settle();
    const first = saved.length;
    expect(first).toBeGreaterThanOrEqual(1);
    expect(saved.at(-1)).toBe(c.now());
    c.advance(5_000);
    await (await work()).text(); await f.settle();
    expect(saved.at(-1)).toBe(c.now());  // the end of the work is always kept
  });

  it('a failing store does not break the gate', async () => {
    const c = clock();
    const f = fakeServer(true);
    const gate = new Gate(f.server, { idleMs: 60_000, ...c, save: () => { throw new Error('storage'); } });
    const r = await gate.handle(new Request(`${BASE}/mcp`, { method: 'POST' }), 'work', f.start);
    expect(await r.text()).toBe('server /mcp');
  });
});

describe('Gate never stays stuck (27 Nov 2026: an alarm ended half way through a check on Cloudflare)', () => {
  it('forgets an idle check that never finished, and the next check stops the idle server', async () => {
    const c = clock();
    const f = fakeServer(true);
    let hang = true;
    f.server.busy = () => (hang ? new Promise<boolean>(() => {}) : Promise.resolve(false));
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    c.advance(61_000);
    void gate.idleCheck();  // never finishes
    expect(gate.state.checking).toBe(true);
    hang = false;
    expect(await gate.idleCheck()).toBe(false);  // still under way
    c.advance(31_000);
    expect(await gate.idleCheck()).toBe(true);
    await f.settle();
    expect(f.state.stops).toBe(1);
    expect(f.state.running).toBe(false);
  });

  it('forgets a stop that never finished', async () => {
    const c = clock();
    const f = fakeServer(true);
    f.server.busy = async () => false;
    let stops = 0;
    f.server.stop = () => { stops++; return stops === 1 ? new Promise<void>(() => {}) : (f.state.running = false, Promise.resolve()); };
    const gate = new Gate(f.server, { idleMs: 60_000, stopStaleMs: 90_000, ...c });
    c.advance(61_000);
    expect(await gate.idleCheck()).toBe(true);
    expect(gate.state.stopping).toBe(true);
    expect(await gate.idleCheck()).toBe(false);
    c.advance(91_000);
    expect(gate.state.stopping).toBe(false);
    expect(await gate.idleCheck()).toBe(true);
    expect(stops).toBe(2);
  });
});

describe('Gate replaces an outdated server (a deploy brought a new image)', () => {
  it('stops it before the first work and starts the new one for that work', async () => {
    const c = clock();
    const f = fakeServer(true);
    f.server.busy = async () => false;
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    gate.replaceWhenFree();
    const r = await gate.handle(new Request(`${BASE}/healthz`), 'work', f.start);
    expect(await r.text()).toBe('server /healthz');
    expect(f.state.stops).toBe(1);
    expect(f.state.starts).toBe(1);
    expect(gate.state.replace).toBe(false);
    // the new server is not replaced again
    await gate.handle(new Request(`${BASE}/`), 'work', f.start);
    expect(f.state.stops).toBe(1);
  });

  it('is stopped by the idle check at once, without waiting for the idle time', async () => {
    const c = clock();
    const f = fakeServer(true);
    f.server.busy = async () => false;
    const gate = new Gate(f.server, { idleMs: 60 * 60_000, ...c });
    gate.replaceWhenFree();
    expect(await gate.idleCheck()).toBe(true);
    await f.settle();
    expect(f.state.running).toBe(false);
  });

  it('keeps it while a CAD command still runs on it', async () => {
    const c = clock();
    const f = fakeServer(true);
    let busy = true;
    f.server.busy = async () => busy;
    const gate = new Gate(f.server, { idleMs: 60_000, ...c });
    gate.replaceWhenFree();
    await (await gate.handle(new Request(`${BASE}/mcp`, { method: 'POST' }), 'work', f.start)).text();
    await f.settle();
    expect(f.state.stops).toBe(0);
    expect(f.state.forwarded).toEqual(['/mcp']);
    expect(await gate.idleCheck()).toBe(false);
    busy = false;
    expect(await gate.idleCheck()).toBe(true);
    await f.settle();
    expect(f.state.stops).toBe(1);
  });
});

describe('Gate: a start that took over an earlier deploy\'s busy server keeps it marked for replacement', () => {
  it('replaceWhenFree during the start survives the end of the start', async () => {
    const f = fakeServer(false);
    const gate = new Gate(f.server, { idleMs: 60_000 });
    gate.replaceWhenFree();  // noted before the request: cleared by the start ...
    const start = async () => { await f.start(); gate.replaceWhenFree(); return null; };  // ... unless the start says so
    await gate.handle(new Request(`${BASE}/mcp`, { method: 'POST' }), 'work', start);
    expect(gate.state.replace).toBe(true);
    const g2 = new Gate(f.server, { idleMs: 60_000 });
    g2.replaceWhenFree();
    f.state.running = false;
    await g2.handle(new Request(`${BASE}/mcp`, { method: 'POST' }), 'work', f.start);
    expect(g2.state.replace).toBe(false);
  });
});
