import { describe, expect, it } from 'vitest';
import { classify, Gate, MAX_HELD, type Server } from '../src/gate';

const BASE = 'https://msp.example.workers.dev';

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
    expect(classify('GET', '/')).toBe('work');
    expect(classify('POST', '/v2/device/result')).toBe('work');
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
