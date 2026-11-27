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
import { Gate, classify } from './gate';
import { ContainerLifecycle, type ContainerLike } from './lifecycle';
import { handlePersist, PERSIST_HOST } from './persist';
import { idleMinutes, serverEnv, unavailable, type ServerState } from './settings';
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

/** The data store the server reaches at http://persist.kevos.internal (src/persist.ts), handed in as an outbound. */
export class PersistProxy extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return handlePersist(request, this.env.DATA);
  }
}

export class CadHost extends DurableObject<Env> {
  private readonly gate: Gate;
  private readonly box: ContainerLifecycle;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const idleMs = idleMinutes(env as unknown as Record<string, unknown>) * 60_000;
    const container = ctx.container as unknown as ContainerLike;
    this.box = new ContainerLifecycle(container, {
      image: ctx.container?.images?.server ?? '',
      instance: INSTANCE,
      env: () => serverEnv(env as unknown as Record<string, unknown>),
      port: PORT,
      intercept: () => this.intercept(),
      inactivityMs: idleMs + 10 * 60_000,
      startWaitMs: START_WAIT_MS,
      stopGraceMs: STOP_GRACE_MS,
      onStarted: async () => {
        this.ctx.storage.kv.put(STARTS, (this.ctx.storage.kv.get<number>(STARTS) ?? 0) + 1);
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
    });
    // made again while its server runs (an eviction or a deploy): route the data store and watch it again
    if (ctx.container?.running) {
      ctx.blockConcurrencyWhile(async () => {
        await this.box.adopt();
        if (this.box.exit) this.ctx.waitUntil(this.box.exit);
        await this.ctx.storage.setAlarm(Date.now() + ALARM_EVERY_MS);
      });
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const kind = classify(request.method, new URL(request.url).pathname);
    return this.gate.handle(request, kind, async () => {
      try {
        await this.box.start();
        if (this.box.exit) this.ctx.waitUntil(this.box.exit);
        return null;
      } catch (e) {
        console.error('KEVOS CAD did not start', e);
        return unavailable('the server did not start; its log is in the Worker logs');
      }
    });
  }

  override async alarm(): Promise<void> {
    if (!this.box.running) return;  // stopped: no more alarms until the next start
    try {
      await this.gate.idleCheck();
    } catch (e) {
      console.error('KEVOS CAD idle check', e);
    }
    if (this.box.running) await this.ctx.storage.setAlarm(Date.now() + ALARM_EVERY_MS);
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
    };
  }

  private async intercept(): Promise<void> {
    const exportsOf = (this.ctx as unknown as { exports?: Record<string, (o: { props: object }) => Fetcher> }).exports;
    if (!exportsOf?.PersistProxy) throw new Error('PersistProxy is not exported from the Worker');
    await this.ctx.container!.interceptOutboundHttp(PERSIST_HOST, exportsOf.PersistProxy({ props: {} }));
  }
}
