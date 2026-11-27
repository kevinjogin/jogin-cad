# msp: JOGIN CAD on Cloudflare

The Worker `msp` in front of JOGIN CAD's server. The server is the Python app in this repository, unchanged, running
as a Cloudflare Container built from the repository's `Dockerfile`. One instance, named `main`, holds the live
sessions with the computers. Address: https://msp.kevinjogincom.workers.dev.

```
AI apps    /mcp  ─┐                                    ┌─ gate (src/gate.ts): computers' polls and heartbeats are
Pages      /...  ─┼─> Worker msp ─> Durable Object ────┤  answered here while the server sleeps
Computers  /v2/  ─┘   │             CadServer          └─> Container (port 8080): the Python server
                      │                                          │
                      └─ /downloads/ from R2 (src/downloads.ts)  └─ http://persist.jogin.internal ─> R2 msp-data (data/<file>)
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
  work the next poll stops it with SIGTERM, so it copies its last changes to R2 first.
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

Either a fresh JOGIN CAD, set up by its owner, or a copy of an earlier server's data (next section).

A fresh store: set a one-time key, open the setup address with it, create the owner account, then delete the key.

```bash
npx wrangler secret put SETUP_KEY            # a long random value, 16 characters or more
# open https://msp.kevinjogincom.workers.dev/setup?key=<that value> and create the owner account
npx wrangler secret delete SETUP_KEY
```

While `SETUP_KEY` is set, `/setup` answers only the browser that opened it with the key (`src/setup.ts`) and the server
may start with an empty store. Once the owner exists the server never shows `/setup` again.

## Copying an earlier server's data

`scripts/move-from-fly.mjs` copies a server's data folder from a Fly.io Machine into the bucket: accounts and their
passwords (as hashes), OAuth registrations and grants, add-in keys, paired computers and their history, and the keys
these depend on. It only reads Fly. Run it on your own computer with flyctl and wrangler signed in (Node 22.19 or
later); it prints names, sizes and checksums only. The folder it writes holds every key: keep it private and delete it
when done.

```bash
node scripts/move-from-fly.mjs prepare <new folder> --app <the Fly app>
node scripts/move-from-fly.mjs apply <folder>            # to the bucket msp-data
```

Then set the same values of any of these the earlier server had as Worker secrets, or its keys change:
`OPENSKETCH_PASSWORD` or `OPENSKETCH_MCP_TOKEN` (seed of private addresses and link signatures), `OPENSKETCH_KEY_SECRET`
(key of a stored Google client secret), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. AI apps connect again at the new
address once (their sign-in is per address); a private address `/mcp/<key>` keeps working with the same key; computers
pair again or change their address in the Companion's pairing window.

## Publish the installer

```bash
npx wrangler r2 object put msp-data/downloads/JOGIN-CAD-x64.msi --file JOGIN-CAD-x64.msi --remote
npx wrangler r2 object put msp-data/downloads/JOGIN-CAD-x64.msi.sha256 --file JOGIN-CAD-x64.msi.sha256 --remote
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

GitHub Actions only: `.github/workflows/msp-deploy.yml`, on a push to main that changes what the Worker or the image is
built from, or by hand. It needs the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and the
Workers Paid plan on the account (Containers need it). By hand from a computer with Docker:

```bash
npm ci && npm run check
npx wrangler deploy --var OPENSKETCH_VERSION:$(git rev-parse --short HEAD)
```

## Local run

With Docker running, `npx wrangler dev` builds the image and runs the Worker, the container and a local R2. An empty
local R2 gives 503, as in production: seed it file by file (`npx wrangler r2 object put msp-data/data/<file> --file
<file> --local`), or set `SETUP_KEY` in `.dev.vars`.

## Tests

`npm run check`: typecheck and vitest. `test/gate.test.ts` (on-demand gate), `test/setup.test.ts`,
`test/downloads.test.ts`, `test/settings.test.ts`; `test/contract.test.ts` runs the server's own client
(`opensketch/persist.py`) against `src/persist.ts`; `test/move-from-fly.test.ts` runs the copy against a stand-in
flyctl and wrangler's local R2.

## Limits

- One instance (`max_instances: 1`).
- A state file over 64 MiB is not copied (the supervisor logs it). `bridge.sqlite` grows with the command history.
- A container killed without SIGTERM loses at most the last 2 s of changes.
- Files in transit (uploads, exports for download, computers' file chunks) are not kept across a stop: an export link
  lasts an hour on a server that stays up, and the idle stop counts only from the end of the last work.
