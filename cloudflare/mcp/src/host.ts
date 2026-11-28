// CadHost: KEVOS CAD's server on Cloudflare's Durable Object Container API (the `durable_object` scheduling policy).
//
// The Durable Object starts the Container itself (`ctx.container.start` with the image and the instance size of
// src/sizing.ts), waits until the server answers, routes requests to it, stops it with SIGTERM when idle, and hands the
// server's data store requests to R2 (`interceptOutboundHttp` to PersistProxy). The container work is in
// src/lifecycle.ts; the on-demand rules are the gate's (src/gate.ts), the same as for the `default` policy class
// (src/legacy.ts).
//
// Stopping, three ways, so an idle server never runs on:
// 1. a computer's poll or heartbeat after CAD_IDLE_MINUTES without work (the gate asks the server first whether a
//    CAD command still runs);
// 2. an alarm every minute while the server runs (no computer polls: nothing else would notice the idle time);
// 3. Cloudflare's inactivity timeout (CAD_IDLE_MINUTES + 10 minutes) once the Durable Object itself is quiet.

import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { Gate, classifyRequest, refreshCopies, storedCopies, type Copies } from './gate';
import { ContainerLifecycle, type ContainerLike } from './lifecycle';
import { handlePersist, PERSIST_HOST } from './persist';
import { forServer, idleMinutes, serverEnv, unavailable, type ServerState } from './settings';
import { INSTANCE } from './sizing';
import type { Env } from './index';

export const PORT = 8080;
/** Restoring the data from R2 and starting Python with the CAD kernel. */
export const START_WAIT_MS = 180_000;
/** Time the server gets after SIGTERM to copy its last changes to R2 (the supervisor needs a few seconds). */
export const STOP_GRACE_MS = 30_000;
export const ALARM_EVERY_MS = 60_000;
const LAST_WORK = 'lastWork';
const STARTS = 'starts';
/** What the running container was started from: the image and the deploy's version (OPENSKETCH_VERSION, which the
 * server gets in its environment). A deploy that changes either replaces it once it is free: a deploy of the same image
 * with another version (a change to the Worker or the docs) must restart the server too, or it keeps answering with the
 * earlier version (staging run of 27 Nov 2026, 22:32 UTC). */
const IMAGE = 'image';
/** A server found to report an earlier version is replaced at most this often (if Cloudflare kept giving back the same
 * container, replacing it on every request would never end). */
const REPLACE_EVERY_MS = 10 * 60_000;
const REPLACED_AT = 'replacedAt';
/** An idle check that takes longer than this is given up (the busy question itself gives up after 5 s). */
const CHECK_LIMIT_MS = 40_000;

/** The data store the server reaches at http://persist.kevos.internal (src/persist.ts), handed in as an outbound. */
export class PersistProxy extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return handlePersist(request, this.env.DATA);
  }
}

export class CadHost extends DurableObject<Env> {
  private readonly gate: Gate;
  private readonly box: ContainerLifecycle;
  /** This deploy's identity: image and version (IMAGE above). */
  private readonly identity: string;
  private readonly copies: Copies;
  private outdatedNoted = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const idleMs = idleMinutes(env as unknown as Record<string, unknown>) * 60_000;
    const container = ctx.container as unknown as ContainerLike;
    const image = ctx.container?.images?.server ?? '';
    const identity = `${image}|${(env as unknown as Record<string, unknown>).OPENSKETCH_VERSION ?? ''}`;
    this.identity = identity;
    this.copies = storedCopies(ctx.storage.kv as unknown as { get(k: string): unknown; put(k: string, v: unknown): void }, identity);
    this.box = new ContainerLifecycle(container, {
      image,
      instance: INSTANCE,
      env: () => serverEnv(env as unknown as Record<string, unknown>),
      port: PORT,
      intercept: () => this.intercept(),
      inactivityMs: idleMs + 10 * 60_000,
      startWaitMs: START_WAIT_MS,
      stopGraceMs: STOP_GRACE_MS,
      onStarted: async () => {
        this.ctx.storage.kv.put(STARTS, (this.ctx.storage.kv.get<number>(STARTS) ?? 0) + 1);
        this.ctx.storage.kv.put(IMAGE, identity);
        this.outdatedNoted = false;
        await this.ctx.storage.setAlarm(Date.now() + ALARM_EVERY_MS);
      },
    });
    this.gate = new Gate({
      // ready, not merely running: a request during a start waits for that start (src/lifecycle.ts ready)
      running: () => this.box.ready,
      forward: (request) => this.box.forward(request),
      stop: () => this.box.stop(),
      waitUntil: (p) => this.ctx.waitUntil(p),
      busy: () => this.box.busy(),
    }, {
      idleMs,
      load: () => this.ctx.storage.kv.get<number>(LAST_WORK),
      save: (t) => this.ctx.storage.kv.put(LAST_WORK, t),
      stopStaleMs: STOP_GRACE_MS + 60_000,
      copies: this.copies,
    });
    // made again while its server runs (an eviction or a deploy): route the data store and watch it again
    if (ctx.container?.running) {
      ctx.blockConcurrencyWhile(async () => {
        await this.box.adopt();
        if (this.box.exit) this.ctx.waitUntil(this.box.exit);
        const outdated = this.noteOutdated();
        await this.ctx.storage.setAlarm(Date.now() + (outdated ? 5_000 : ALARM_EVERY_MS));
      });
    }
  }

  /**
   * A running server started by an earlier deploy (another image or version, or one that predates this record) is
   * stopped as soon as no work and no CAD command runs on it, and the next work starts the current one. Asked when the
   * object is made, on every request and on every alarm: right after a deploy the container may not yet show as
   * running when the object is made, so the constructor alone missed it.
   */
  private noteOutdated(): boolean {
    if (!this.box.running || this.ctx.storage.kv.get<string>(IMAGE) === this.identity) return false;
    if (!this.outdatedNoted) {
      this.outdatedNoted = true;
      console.log('KEVOS CAD: the running server is from an earlier deploy; it is replaced once free');
      this.gate.replaceWhenFree();
    }
    return true;
  }

  /**
   * After a start: a server that an earlier deploy left running (the start took it over instead of starting one) is
   * replaced now, unless a CAD command runs on it; then it is replaced once free. Staging, 28 Nov 2026: a deploy
   * came while an earlier server ran, the object did not see it running when it was made, and the first request's
   * start took the old server over as if it were current (the live check got the earlier version).
   */
  private async replaceIfEarlier(): Promise<void> {
    if (!this.box.running) return;
    if (this.ctx.storage.kv.get<string>(IMAGE) === this.identity && !(await this.reportsEarlier())) return;
    if (await this.box.busy()) {
      console.log('KEVOS CAD: a server from an earlier deploy runs a CAD command; it is replaced once free');
      this.gate.replaceWhenFree();
      return;
    }
    console.log('KEVOS CAD: replacing a server from an earlier deploy');
    await this.box.stop();
    await this.box.start();
  }

  /**
   * The running server says it is another version than this deploy's (OPENSKETCH_VERSION, which a server this deploy
   * started has in its environment). The record is then wrong and is dropped, so the server counts as outdated.
   * Staging, 28 Nov 2026 (run 8): right after a deploy the container read as not running, the new object asked for a
   * start, Cloudflare kept the earlier server, and the start stamped it as this deploy's (the live check got 3dd1212).
   */
  private async reportsEarlier(): Promise<boolean> {
    const want = String((this.env as unknown as Record<string, unknown>).OPENSKETCH_VERSION ?? '');
    if (!want || !this.box.running) return false;
    const got = await this.box.version();
    if (got === null || got === want) return false;
    const last = this.ctx.storage.kv.get<number>(REPLACED_AT) ?? 0;
    if (Date.now() - last < REPLACE_EVERY_MS) return false;
    console.log(`KEVOS CAD: the running server reports ${got}, this deploy is ${want}: it is replaced`);
    this.ctx.storage.kv.put(REPLACED_AT, Date.now());
    this.ctx.storage.kv.delete(IMAGE);
    this.outdatedNoted = false;
    return true;
  }

  override async fetch(request: Request): Promise<Response> {
    this.noteOutdated();
    const kind = classifyRequest(request);
    return this.gate.handle(request, kind, async () => {
      try {
        await this.box.start();
        await this.replaceIfEarlier();
        if (this.box.exit) this.ctx.waitUntil(this.box.exit);
        // the visitors' copies of this deploy's public pages, so visitors never need the server
        const origin = new URL(request.url).origin;
        this.ctx.waitUntil(refreshCopies((path) => this.box.forward(forServer(new Request(origin + path, { headers: { accept: 'text/html,*/*' } }))), this.copies)
          .catch((e) => console.error('KEVOS CAD: the public pages were not copied', e)));
        return null;
      } catch (e) {
        console.error('KEVOS CAD did not start', e);
        return unavailable('the server did not start; its log is in the Worker logs');
      }
    });
  }

  override async alarm(): Promise<void> {
    if (!this.box.running) return;  // stopped: no more alarms until the next start
    // the next alarm first: if this one fails half way (on 27 Nov 2026 one ended with "Promise will never complete"),
    // the server is still checked a minute later
    await this.ctx.storage.setAlarm(Date.now() + ALARM_EVERY_MS);
    if (this.box.ready) await this.reportsEarlier();   // drops a wrong record, so noteOutdated sees it
    this.noteOutdated();
    // running but not known to answer (made again while it ran, adopt cut short): ask it, so the idle check counts it
    await this.box.recheck();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const gaveUp = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), CHECK_LIMIT_MS); });
      if (await Promise.race([this.gate.idleCheck(), gaveUp]) === 'late') console.warn('KEVOS CAD: the idle check took too long');
    } catch (e) {
      console.error('KEVOS CAD idle check', e);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stops a running server (SIGTERM: it copies its last changes to R2 first) and starts nothing. */
  async pause(): Promise<boolean> {
    if (!this.box.running) return false;
    await this.box.stop();
    return true;
  }

  /** Whether the server runs, how often it was started, the last work: read only, never starts or touches it. */
  async serverState(): Promise<ServerState> {
    return {
      running: this.box.running, starts: this.ctx.storage.kv.get<number>(STARTS) ?? 0,
      lastWorkAt: this.gate.lastWorkAt, workInFlight: this.gate.workInFlight, heldPolls: this.gate.heldCount,
      ready: this.box.ready, gate: this.gate.state,
      current: this.box.running ? this.ctx.storage.kv.get<string>(IMAGE) === this.identity : null,
    };
  }

  private async intercept(): Promise<void> {
    const exportsOf = (this.ctx as unknown as { exports?: Record<string, (o: { props: object }) => Fetcher> }).exports;
    if (!exportsOf?.PersistProxy) throw new Error('PersistProxy is not exported from the Worker');
    await this.ctx.container!.interceptOutboundHttp(PERSIST_HOST, exportsOf.PersistProxy({ props: {} }));
  }
}
