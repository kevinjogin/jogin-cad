// The server's Container on the durable_object policy (src/lifecycle.ts): start once, ready, busy, SIGTERM then destroy,
// and taking over a running server after the Durable Object was made again. A stand-in for ctx.container.
import { describe, expect, it } from 'vitest';
import { ContainerLifecycle, type ContainerLike, type LifecycleOptions } from '../src/lifecycle';
import { INSTANCE } from '../src/sizing';

function fakeContainer(opts: { readyAfter?: number; healthz?: () => Response; exitsOnSigterm?: boolean } = {}) {
  let exit!: () => void;
  const s = {
    running: false, starts: [] as Parameters<ContainerLike['start']>[0][], signals: [] as number[], destroyed: 0,
    inactivity: [] as number[], probes: 0, monitors: 0,
  };
  let exited = Promise.resolve();
  const c: ContainerLike = {
    get running() { return s.running; },
    start(o) { s.starts.push(o); s.running = true; s.probes = 0; exited = new Promise<void>((r) => { exit = () => { s.running = false; r(); }; }); },
    monitor() { s.monitors++; return exited; },
    signal(n) { s.signals.push(n); if (opts.exitsOnSigterm !== false) exit(); },
    async destroy() { s.destroyed++; exit(); },
    async setInactivityTimeout(ms) { s.inactivity.push(ms); },
    getTcpPort(port) {
      expect(port).toBe(8080);
      return {
        async fetch(input: string | Request) {
          const url = typeof input === 'string' ? input : input.url;
          if (url.endsWith('/healthz')) {
            s.probes++;
            if (s.probes <= (opts.readyAfter ?? 0)) throw new Error('connection refused');
            return opts.healthz ? opts.healthz() : Response.json({ ok: true, busy: 0 });
          }
          return new Response(`server ${new URL(url).protocol}${new URL(url).pathname}`);
        },
      };
    },
  };
  return { c, s, crash: () => exit() };
}

function options(over: Partial<LifecycleOptions> = {}) {
  let t = 0;
  const calls: string[] = [];
  const o: LifecycleOptions = {
    image: 'registry/server:abc', instance: INSTANCE, env: () => ({ OPENSKETCH_CAD_LANES: '2' }), port: 8080,
    intercept: async () => { calls.push('intercept'); }, inactivityMs: 30 * 60_000, startWaitMs: 10_000,
    stopGraceMs: 30_000, onStarted: async () => { calls.push('alarm'); }, log: () => {},
    sleep: async (ms) => { t += ms; }, now: () => t, ...over,
  };
  return { o, calls };
}

describe('ContainerLifecycle', () => {
  it('starts with the image, the instance size and internet, after routing the data store, and waits until ready', async () => {
    const f = fakeContainer({ readyAfter: 3 });
    const { o, calls } = options();
    const box = new ContainerLifecycle(f.c, o);
    await box.start();
    expect(f.s.starts).toEqual([{ image: 'registry/server:abc', instance: { vcpu: 1, memoryMib: 3072, diskMb: 6144 },
      enableInternet: true, env: { OPENSKETCH_CAD_LANES: '2' } }]);
    expect(calls).toEqual(['intercept', 'alarm']);  // the data store first: the server restores from it at once
    expect(f.s.inactivity).toEqual([30 * 60_000]);
    expect(f.s.probes).toBe(4);
    expect(box.running).toBe(true);
  });

  it('starts once for many requests at the same time', async () => {
    const f = fakeContainer({ readyAfter: 2 });
    const box = new ContainerLifecycle(f.c, options().o);
    await Promise.all([box.start(), box.start(), box.start()]);
    expect(f.s.starts).toHaveLength(1);
    await box.start();  // already running: only the readiness check
    expect(f.s.starts).toHaveLength(1);
  });

  it('gives up when the server never answers, and when it exits while starting', async () => {
    const f = fakeContainer({ readyAfter: 1_000 });
    await expect(new ContainerLifecycle(f.c, options().o).start()).rejects.toThrow(/did not answer within 10 s/);
    const g = fakeContainer({ readyAfter: 1_000 });
    const box = new ContainerLifecycle(g.c, options({ sleep: async () => { g.crash(); } }).o);
    await expect(box.start()).rejects.toThrow(/exited while starting/);
  });

  it('forwards over plain HTTP to the server\'s port', async () => {
    const f = fakeContainer();
    const box = new ContainerLifecycle(f.c, options().o);
    await box.start();
    expect(await (await box.forward(new Request('https://msp.example/mcp'))).text()).toBe('server http:/mcp');
  });

  it('is busy while the server reports a running command, or when it cannot tell', async () => {
    let answer: () => Response = () => Response.json({ ok: true, busy: 0 });
    const f = fakeContainer({ healthz: () => answer() });
    const box = new ContainerLifecycle(f.c, options().o);
    await box.start();
    expect(await box.busy()).toBe(false);
    answer = () => Response.json({ ok: true, busy: 2 });
    expect(await box.busy()).toBe(true);
    answer = () => Response.json({ ok: true });  // an older server without the field
    expect(await box.busy()).toBe(true);
    answer = () => new Response('starting', { status: 503 });
    expect(await box.busy()).toBe(true);
    answer = () => { throw new Error('gone'); };
    expect(await box.busy()).toBe(true);
  });

  it('stops with SIGTERM so the server copies its last changes to R2, and destroys nothing that exited', async () => {
    const f = fakeContainer();
    const box = new ContainerLifecycle(f.c, options().o);
    await box.start();
    await box.stop();
    expect(f.s.signals).toEqual([15]);
    expect(f.s.destroyed).toBe(0);
    expect(box.running).toBe(false);
    await box.stop();  // nothing running: nothing sent
    expect(f.s.signals).toEqual([15]);
  });

  it('destroys a server still there after the grace time', async () => {
    const f = fakeContainer({ exitsOnSigterm: false });
    const box = new ContainerLifecycle(f.c, options().o);
    await box.start();
    await box.stop();
    expect(f.s.signals).toEqual([15]);
    expect(f.s.destroyed).toBe(1);
    expect(box.running).toBe(false);
  });

  it('takes over a running server after the Durable Object was made again, without starting another', async () => {
    const f = fakeContainer();
    await new ContainerLifecycle(f.c, options().o).start();
    const { o, calls } = options();
    const again = new ContainerLifecycle(f.c, o);
    await again.adopt();
    expect(calls).toEqual(['intercept']);
    expect(f.s.inactivity).toHaveLength(2);
    expect(again.exit).not.toBeNull();
    await again.start();
    expect(f.s.starts).toHaveLength(1);
    await again.stop();
    expect(f.s.signals).toEqual([15]);
  });

  it('adopts nothing when no server runs', async () => {
    const f = fakeContainer();
    const { o, calls } = options();
    await new ContainerLifecycle(f.c, o).adopt();
    expect(calls).toEqual([]);
    expect(f.s.monitors).toBe(0);
  });

  it('starts a new server after the old one stopped (wake after sleep)', async () => {
    const f = fakeContainer();
    const box = new ContainerLifecycle(f.c, options().o);
    await box.start(); await box.stop(); await box.start();
    expect(f.s.starts).toHaveLength(2);
    expect(box.running).toBe(true);
  });
});

describe('ContainerLifecycle readiness (requests during a start)', () => {
  it('is running but not ready until the server answers, so requests wait for the same start', async () => {
    const f = fakeContainer({ readyAfter: 5 });
    let release!: () => void;
    const gateOpen = new Promise<void>((r) => { release = r; });
    let slept = 0;
    // the readiness wait pauses until the test lets it go on: requests arrive meanwhile
    const box = new ContainerLifecycle(f.c, options({ sleep: async () => { if (++slept === 2) await gateOpen; } }).o);
    const first = box.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(box.running).toBe(true);   // the container process exists ...
    expect(box.ready).toBe(false);    // ... but the server does not answer yet: do not forward
    const later = box.start();        // a request that arrives now joins the same start
    release();
    await Promise.all([first, later]);
    expect(box.ready).toBe(true);
    expect(f.s.starts).toHaveLength(1);
  });

  it('is not ready after a stop or a crash, until it answers again', async () => {
    const f = fakeContainer();
    const box = new ContainerLifecycle(f.c, options().o);
    await box.start();
    expect(box.ready).toBe(true);
    await box.stop();
    expect(box.ready).toBe(false);
    await box.start();
    expect(box.ready).toBe(true);
    f.crash();
    await box.exit;
    expect(box.ready).toBe(false);
    expect(box.running).toBe(false);
  });

  it('a server taken over running is ready at once', async () => {
    const f = fakeContainer();
    await new ContainerLifecycle(f.c, options().o).start();
    const again = new ContainerLifecycle(f.c, options().o);
    expect(again.ready).toBe(false);
    await again.adopt();
    expect(again.ready).toBe(true);
  });
});

describe('ContainerLifecycle recovers from a start or a take-over that never finished', () => {
  it('recheck: a running server not known to answer counts as ready once /healthz answers', async () => {
    const f = fakeContainer();
    const { o } = options();
    f.s.running = true;  // running, but this copy of the Durable Object never saw it answer
    const box = new ContainerLifecycle(f.c, o);
    expect(box.ready).toBe(false);
    await box.recheck();
    expect(box.ready).toBe(true);
  });

  it('recheck leaves a stopped server alone, and one that does not answer not ready', async () => {
    const f = fakeContainer({ readyAfter: 1_000 });
    const { o } = options();
    const box = new ContainerLifecycle(f.c, o);
    await box.recheck();
    expect(f.s.probes).toBe(0);
    f.s.running = true;
    await box.recheck();
    expect(box.ready).toBe(false);
  });

  it('begins a new start when the earlier one outlived its time limit', async () => {
    let t = 0;
    const f = fakeContainer();
    let hang = true;
    const { o } = options({ now: () => t, intercept: () => (hang ? new Promise<void>(() => {}) : Promise.resolve()) });
    const box = new ContainerLifecycle(f.c, o);
    void box.start();  // never finishes
    hang = false;
    t = o.startWaitMs + 31_000;
    await box.start();
    expect(box.ready).toBe(true);
    expect(f.s.starts).toHaveLength(1);
  });
});

describe('ContainerLifecycle takes over a server it did not start (staging, 28 Nov 2026: a deploy while it ran)', () => {
  it('start() on a running server routes its data store and watches it, but starts nothing and is not a start', async () => {
    const f = fakeContainer();
    // an earlier deploy's server, not yet seen by this copy of the Durable Object
    f.c.start({ image: 'registry/server:old', instance: INSTANCE, enableInternet: true, env: {} });
    f.s.starts.length = 0;
    const { o, calls } = options();
    const box = new ContainerLifecycle(f.c, o);
    await box.start();
    expect(f.s.starts).toHaveLength(0);
    expect(calls).toEqual(['intercept']);  // no onStarted: the host must not stamp it as the current deploy's
    expect(f.s.monitors).toBe(1);
    expect(f.s.inactivity).toEqual([30 * 60_000]);
    expect(box.ready).toBe(true);
    await box.start();  // taken over once
    expect(calls).toEqual(['intercept']);
  });

  it('a taken-over server can be stopped and a new one started (the host replaces an earlier deploy\'s server)', async () => {
    const f = fakeContainer();
    f.c.start({ image: 'registry/server:old', instance: INSTANCE, enableInternet: true, env: {} });
    f.s.starts.length = 0;
    const { o, calls } = options();
    const box = new ContainerLifecycle(f.c, o);
    await box.start();
    await box.stop();
    expect(f.s.signals).toEqual([15]);
    expect(box.running).toBe(false);
    await box.start();
    expect(f.s.starts).toHaveLength(1);
    expect(calls).toEqual(['intercept', 'intercept', 'alarm']);
    expect(box.ready).toBe(true);
  });
});

describe('ContainerLifecycle asks the server which version it runs', () => {
  it('version: what /healthz reports, or null when it does not answer', async () => {
    const f = fakeContainer({ healthz: () => Response.json({ ok: true, version: '3dd1212', busy: 0 }) });
    const box = new ContainerLifecycle(f.c, options().o);
    await box.start();
    expect(await box.version()).toBe('3dd1212');
    const g = fakeContainer({ readyAfter: 1_000 });
    g.s.running = true;
    expect(await new ContainerLifecycle(g.c, options().o).version()).toBeNull();
  });
});
