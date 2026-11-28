# Scheduling policy: `durable_object` (recommended) or `default`

Cloudflare Containers have two scheduling policies. **A policy cannot change after the Container application is first
deployed.** This choice has to be made before the first production deploy.

## What was checked (27 Nov 2026)

- `@cloudflare/containers` 0.3.7, the latest version, supports only the `default` policy. Its `Container` class starts
  instances through the deprecated scheduler.
- The `default` policy is deprecated.
- The `durable_object` policy (beta) gives the Durable Object the Container itself through `ctx.container`:
  - `start({image, instance, enableInternet, env})`
  - `getTcpPort`, `signal`, `monitor`, `destroy`
  - `setInactivityTimeout`, `interceptOutboundHttp`
- Wrangler 4.158 accepts `"scheduling_policy": "durable_object"` with named `images`. `wrangler dev` builds and runs it
  locally.

## What is in the repository

| | `durable_object` (default config) | `default` (fallback) |
| --- | --- | --- |
| Class | `CadHost` (`src/host.ts`, `src/lifecycle.ts`) | `CadServer` (`src/legacy.ts`) |
| Config | `wrangler.jsonc` | `wrangler.default-policy.jsonc` |
| Library | none (official runtime API) | `@cloudflare/containers` |
| Size | set in code at start (`sizing.ts`) | `instance_type` in the config |
| Data store (R2) | `interceptOutboundHttp` to `PersistProxy` | `outboundByHost` |
| Idle stop | gate on polls, an alarm every minute, inactivity timeout | gate on polls, `onActivityExpired` |

Both use the same gate (`src/gate.ts`). The gate holds the computers' polls while the server sleeps. It starts the
server for work and stops it after `CAD_IDLE_MINUTES`. Before stopping, it asks the server's `/healthz` `busy`, so a
running CAD command is never cut off. Both send SIGTERM first, so the server copies its last changes to R2.

## Local test of `CadHost` (wrangler dev, local container, local R2)

27 of 27 checks passed, twice (the second run on the final code):

- Polls and heartbeats were answered without starting the server.
- Guarded setup worked.
- Cold start took 4.9 s (8.2 s on the first run).
- MCP initialize returned 31 tools.
- OAuth metadata and registration worked.
- A stand-in add-in passed: status, a command, upload and import, export and download.
- The data was in R2.
- The server stopped when idle while the add-in kept polling.
- Work woke the server, and the add-in reconnected. The first call was answered after 8.1 s (4.3 s on the first run).
- The account was restored from R2 after the stop.

The unit tests (`test/lifecycle.test.ts`) also cover:

- start once for concurrent requests;
- readiness timeout and exit while starting;
- SIGTERM, then destroy after the grace time;
- taking over a running server after the Durable Object was made again;
- waking after sleep.

## Comparison

| | `durable_object` | `default` |
| --- | --- | --- |
| Status | Beta, and the direction Cloudflare is going | Deprecated |
| Stability | Newer API; the lifecycle code is ours (about 130 lines, tested) | Mature library; bugs are fixed upstream |
| Lifecycle control | Full: start, size, signal and destroy in our code | Through the library's hooks |
| Deployment | One config, no extra library | One config plus the library |
| Smallest size | 1/16 vCPU and 256 MiB possible | 1 vCPU and 3 GiB minimum |
| Cost at 1 vCPU, 3 GiB | Same | Same |
| Later migration | None needed | A new application (new name or delete and create), because the policy is fixed |

## Recommendation

Use `durable_object` for the first deploy. Because the policy is fixed at creation, starting on the deprecated policy
would force a second migration later. The risk is the beta status, and it is limited:

- the code depends only on the documented `ctx.container` calls;
- `CadServer` on the `default` policy stays in the repository as a tested fallback. Switching means deploying
  `wrangler.default-policy.jsonc` under a new Worker or application name before any data exists.

Decide this before the first deploy. Nothing has been deployed.

## Staging test on real Cloudflare

docs/STAGING.md has the plan: the isolated Worker `kevos-cad-staging` on workers.dev (its own bucket, accounts and setup
key, a five-minute idle stop) and the repeatable end-to-end test `cloudflare/mcp/scripts/e2e.py`. That test's first
local run found a start-up fault on this policy, fixed since: requests arriving while a cold server was starting were
forwarded before the server listened (503). The gate now waits until the server answers (`ContainerLifecycle.ready`).
