# kevos-cad: KEVOS CAD on Cloudflare

The Worker `kevos-cad` in front of KEVOS CAD's server. The server is the Python app in this repository, unchanged, running
as a Cloudflare Container built from the repository's `Dockerfile`. One instance, named `main`, holds the live
sessions with the computers. Address: https://kevos.com.

```
AI apps    /mcp  ─┐                                    ┌─ gate (src/gate.ts): computers' polls and heartbeats are
Pages      /...  ─┼─> Worker kevos-cad ─> Durable Object ────┤  answered here while the server sleeps
Computers  /v2/  ─┘   │             CadHost            └─> Container (port 8080): the Python server
                      │                                          │
                      └─ /downloads/ from R2 (src/downloads.ts)  └─ http://persist.kevos.internal ─> R2 kevos-cad-data (data/<file>)
```

## On demand

The computers keep a long poll open all the time (the Companion's `GET /v2/device/next`, the add-in's direct link
`GET /mcp/sw/next`, each held 25 s) and post a heartbeat every minute. Forwarded, they would keep the Container running
around the clock. The Durable Object answers them itself while the server sleeps (204 "nothing to do", exactly what the
server answers when it has no command; 200 for a heartbeat), so a computer stays connected at no Container cost.

- Real work starts the server: an AI app's MCP call, a page, a sign-in, a pairing, a computer's hello. Held polls are
  then answered at once, the computers reach the new server, are told their session ended and say hello again within
  about a second. The server waits up to 30 s for them on the first tool call after a start (`OPENSKETCH_WAKE_GRACE`).
- While the server runs, polls go through but do not count as activity. After `CAD_IDLE_MINUTES` (default 20) without
  work the next poll, or the Durable Object's alarm (every minute while the server runs), stops it with SIGTERM, so it
  copies its last changes to R2 first; destroyed if still there after 30 s. Before stopping, the gate asks the
  server's `/healthz`: while `busy` (a CAD command still running on a computer) it does not stop.
- Cloudflare's own inactivity timeout (idle time + 10 minutes) is the safety net.

## Host and size

`CadHost` (`src/host.ts`, `src/lifecycle.ts`) runs on Cloudflare's `durable_object` scheduling policy and starts the
Container itself with the size in `src/sizing.ts`: 1 vCPU, 3072 MiB, 6144 MB, two CAD workers
(docs/CLOUDFLARE-SIZING.md). The policy cannot change after the first deploy; `CadServer` (`src/legacy.ts`,
`wrangler.default-policy.jsonc`) is the tested fallback on the deprecated `default` policy
(docs/CLOUDFLARE-SCHEDULING.md).
- A cold start (restore from R2, start Python with the CAD kernel) takes a few seconds to about a minute; MCP answers
  are event streams, so an AI app waits without a time-out.

## Data

Container disks start empty after every sleep, restart or deploy. The server's supervisor (`opensketch/persist.py`):

- restores the data folder from R2 before the server starts;
- does not start the server when R2 holds no accounts (`data/accounts.enabled`), so an empty server is never offered
  for set-up to whoever comes first. Visitors get 503 (see "First start");
- copies every changed state file back every 2 s, and once more after the server stops.

The container reaches R2 only through the Worker's outbound handler (`src/persist.ts`): no R2 keys in the container.
Bodies stream; R2 checks each upload against its SHA-256. The server writes only `data/`; `downloads/` is the owner's.

## First start

A fresh store, set up by its owner (the only approved start, see "Accounts" below): set a one-time key, open the setup address with it, create the owner account, then delete the key.

```bash
npx wrangler secret put SETUP_KEY            # a long random value, 16 characters or more
# open https://kevos.com/setup?key=<that value> and create the owner account
npx wrangler secret delete SETUP_KEY
```

While `SETUP_KEY` is set, `/setup` answers only the browser that opened it with the key (`src/setup.ts`) and the server
may start with an empty store. Once the owner exists the server never shows `/setup` again.

## Accounts: a fresh store only

KEVOS CAD has its own accounts and its own sign-in (password, optional Google). The only approved way to start is a
fresh store set up by the owner (`SETUP_KEY`, "First start" above). There is no tool here that copies another
server's data folder: an earlier copy tool was removed on 27 Nov 2026 so that no other product's accounts, OAuth
registrations or keys can be brought in wholesale. A future, opt-in move of a person's own CAD data is only a proposal
(`docs/ACCOUNT-MIGRATION-PROPOSAL.md`) and needs the owner's approval before any code is written.

## Publish the installer

```bash
npx wrangler r2 object put kevos-cad-data/downloads/KEVOS-CAD-x64.msi --file KEVOS-CAD-x64.msi --remote
npx wrangler r2 object put kevos-cad-data/downloads/KEVOS-CAD-x64.msi.sha256 --file KEVOS-CAD-x64.msi.sha256 --remote
```

`GET /downloads/<name>` answers these without starting the server. Signed-in people get the installer from
`/download/solidworks`, which points here.

## Settings

`wrangler.jsonc` `vars` set the addresses and `CAD_IDLE_MINUTES`. Secrets (`wrangler secret put`): `SETUP_KEY` (first
start only), `CAD_PAUSED` (maintenance), and the optional server secrets above. `OPENSKETCH_VERSION` is passed at deploy.

## Pause

`CAD_PAUSED=1` (`wrangler secret put CAD_PAUSED`, removed with `wrangler secret delete CAD_PAUSED`): every path but
`/__worker/health` answers 503 and a running server is stopped (SIGTERM: it copies its last changes to R2 first).

## Deploy

GitHub Actions only. Staging first (`.github/workflows/kevos-staging.yml`, `wrangler.staging.jsonc`, docs/STAGING.md),
then production (`.github/workflows/kevos-deploy.yml`, by hand only, from main, `DEPLOY`; docs/PRODUCTION-DEPLOYMENT.md). Both need the Workers Paid plan (Containers) and a bucket the owner made once; the tokens
(docs/CLOUDFLARE-SECURITY.md) have no R2 permission and make no bucket.

Production is served at https://kevos.com (its only Custom Domain in `wrangler.jsonc`) and at
https://kevos-cad.kevinjogincom.workers.dev, which sends pages to https://kevos.com. Every subdomain of kevos.com, www
included, is redirected to https://kevos.com by the zone itself (docs/DNS-MIGRATION.md). Before the first
production deploy, the owner makes the four changes on the zone kevos.com by hand: two Page Rules that forward to
another site turned off, two placeholder `A` records deleted (docs/DNS-MIGRATION.md, which also has the rollback).
By hand from a computer with Docker:

```bash
npm ci && npm run check
```

```bash
npx wrangler deploy --var OPENSKETCH_VERSION:$(git rev-parse --short HEAD)
```

The Worker's health answer (`/__worker/health`) names the Worker and the version; with `?server=1` it also says
whether the server runs, how often it was started and when it last worked. It never starts or wakes the server.

## Local run

With Docker running, `npx wrangler dev -c wrangler.staging.jsonc` builds the image and runs the Worker, the container
and a local R2. An empty local R2 gives 503, as in production: set `SETUP_KEY` in `.dev.vars`. For a local address,
add `--var OPENSKETCH_PUBLIC_URL:http://<host>:8787` and the same for `OPENSKETCH_MCP_URL`; the host must not be a
loopback name, or the server treats every visitor as the machine itself. Then run the end-to-end test against it:

```bash
python cloudflare/mcp/scripts/e2e.py --base http://<host>:8787 --restart kill --r2 local
```

## Tests

`npm run check`: typecheck and vitest. `test/gate.test.ts` (on-demand gate, the busy check that keeps a running CAD
command alive, the last work time kept in the Durable Object), `test/lifecycle.test.ts` (start, readiness, SIGTERM and
destroy, taking over a running server on the `durable_object` policy), `test/sizing.test.ts` (the instance size against
Cloudflare's limits and the measured workload, the production, fallback and staging Wrangler configurations and that
staging and production share no resource), `test/setup.test.ts`,
`test/downloads.test.ts`, `test/settings.test.ts`; `test/contract.test.ts` runs the server's own client
(`opensketch/persist.py`) against `src/persist.ts`. End to end on a running Worker: `scripts/e2e.py` (docs/STAGING.md).

## Limits

- One instance (`max_instances: 1`).
- A state file over 64 MiB is not copied (the supervisor logs it). `bridge.sqlite` grows with the command history.
- A container killed without SIGTERM loses at most the last 2 s of changes.
- Files in transit (uploads, exports for download, computers' file chunks) are not kept across a stop: an export link
  lasts an hour on a server that stays up, and the idle stop counts only from the end of the last work.
