// The app pages' live status (opensketch/static/ui/poll.js): requests only while someone uses a visible page, and
// back-off after errors, so an open page never keeps the Cloudflare server awake on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// a browser script: importing it runs it, and it registers itself on globalThis (window in a page)
await import('../../opensketch/static/ui/poll.js');
const { makePoller, ACTIVE_MS, MAX_MS } = globalThis.KevosPoll;

function world() {
  let t = 0;
  const timers = new Map();
  let next = 1;
  const w = {
    hidden: false,
    calls: 0,
    result: true,
    now: () => t,
    setTimeout: (f, ms) => { const id = next++; timers.set(id, { at: t + ms, f }); return id; },
    clearTimeout: (id) => timers.delete(id),
    random: () => 0.5,
    fn: async () => { w.calls++; if (w.result instanceof Error) throw w.result; return w.result; },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await new Promise((r) => setImmediate(r));  // let finished requests schedule their next one first
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        await due[1].f();
      }
      t = end;
    },
    pending: () => timers.size,
  };
  return w;
}

const make = (w, ms = 4000) => makePoller(w.fn, ms, { now: w.now, setTimeout: w.setTimeout, clearTimeout: w.clearTimeout,
  hidden: () => w.hidden, random: w.random });

test('polls every interval while the page is used', async () => {
  const w = world(); const p = make(w); p.start();
  await w.advance(4000 * 5);
  assert.equal(w.calls, 5);
});

test('stops by itself when nobody uses the page, and asks once at the next input', async () => {
  const w = world(); const p = make(w); p.start();
  await w.advance(ACTIVE_MS + 60 * 60 * 1000);  // two minutes of use, then an hour away
  const during = w.calls;
  assert.ok(during <= ACTIVE_MS / 4000 + 1, `${during} requests`);
  assert.equal(w.pending(), 0, 'no timer left: nothing would wake the server');
  await w.advance(60 * 60 * 1000);
  assert.equal(w.calls, during);
  p.activity();
  await w.advance(0);
  assert.equal(w.calls, during + 1, 'one request at once on return');
  await w.advance(4000);
  assert.equal(w.calls, during + 2);
});

test('a hidden page asks nothing, and asks again when shown', async () => {
  const w = world(); const p = make(w); p.start();
  await w.advance(4000);
  w.hidden = true; p.visibility();
  await w.advance(10 * 60 * 1000);
  assert.equal(w.calls, 1);
  w.hidden = false; p.visibility();
  await w.advance(0);
  assert.equal(w.calls, 2);
});

test('backs off exponentially after errors, up to the maximum, and recovers', async () => {
  const w = world(); const p = make(w); p.start();
  w.result = new Error('offline');
  const delays = [];
  for (let i = 0; i < 6; i++) { await w.advance(p.nextDelay); delays.push(p.nextDelay); p.activity(); }
  assert.deepEqual(delays, [8000, 16000, 32000, MAX_MS, MAX_MS, MAX_MS]);
  w.result = true;
  await w.advance(p.nextDelay);
  assert.equal(p.failures, 0);
  assert.equal(p.nextDelay, 4000);
});

test('a request that answers false (a failed status) counts as an error', async () => {
  const w = world(); const p = make(w); p.start();
  w.result = false;
  await w.advance(4000);
  assert.equal(p.failures, 1);
  assert.equal(p.nextDelay, 8000);
});

test('jitter spreads retries between 75 % and 125 %', async () => {
  for (const r of [0, 1]) {
    const w = world(); w.random = () => r; w.result = new Error('x');
    const p = make(w); p.start(); await w.advance(4000);
    assert.equal(p.nextDelay, Math.round(8000 * (0.75 + 0.5 * r)));
  }
});

test('stop ends polling for good', async () => {
  const w = world(); const p = make(w); p.start(); p.stop(); p.activity();
  await w.advance(60000);
  assert.equal(w.calls, 0);
});
