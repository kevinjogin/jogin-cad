# KEVOS CAD staging

Staging is an isolated copy of KEVOS CAD on real Cloudflare. It tests a change, and Cloudflare's `durable_object`
Container policy (beta), before production. Nothing in staging can reach any DNS record, the production Worker or the
production bucket.

From 00:01 to 01:08 UTC on 28 Nov 2026, at the owner's request, kevos.com was attached to this staging Worker as a
Custom Domain for inspection, then detached because crawler traffic kept the container running. Later on 28 Nov the
owner attached it again (Cloudflare dashboard). Visitors who are not signed in no longer start the server (they get
stored copies of the public pages), so crawlers cost nothing now. At the owner's request staging then answers as
https://kevos.com: the connector is https://kevos.com/mcp and the OAuth issuer https://kevos.com
(`OPENSKETCH_PUBLIC_URL`, `OPENSKETCH_MCP_URL`, `KEVOS_DOWNLOADS_URL` in `wrangler.staging.jsonc`). Its workers.dev
address stays an alias (`OPENSKETCH_ALIAS_HOSTS`): served as it is, and programs there keep that address, so connections
made with it keep working and the end-to-end test runs there. The configuration declares no route or Custom Domain, so
a deploy never attaches or detaches kevos.com. Accounts, AI connections and computers made now live in the staging
bucket; they do not carry over to the production release, which still waits for final approval. docs/DNS-MIGRATION.md,
"Now", has the details.

## What it is

| | Staging | Production |
| --- | --- | --- |
| Worker | `kevos-cad-staging` | `kevos-cad` |
| Address | https://kevos.com while the owner has it attached (alias: https://kevos-cad-staging.kevinjogincom.workers.dev) | https://kevos.com (after the release) |
| Wrangler configuration | `cloudflare/mcp/wrangler.staging.jsonc` | `cloudflare/mcp/wrangler.jsonc` |
| R2 bucket | `kevos-cad-staging-data` | `kevos-cad-data` |
| Accounts, sign-in, OAuth issuer, keys | its own, in its own bucket | its own |
| Setup key | `SETUP_KEY` on `kevos-cad-staging` (repository secret `STAGING_SETUP_KEY`) | `SETUP_KEY` on `kevos-cad` |
| Idle stop | 5 minutes | 20 minutes |
| Deploy | by hand: `.github/workflows/kevos-staging.yml`, confirm `STAGING`, only on `migration/jogin-cloudflare` | `kevos-deploy.yml`, main only |
| Deploy token | `CLOUDFLARE_STAGING_API_TOKEN`: no zone, no R2 (docs/CLOUDFLARE-SECURITY.md) | `CLOUDFLARE_API_TOKEN` |

Both use KEVOS CAD's own MCP endpoint and OAuth, with no Cloudflare Access in front (docs/MCP-ENDPOINT.md). 

Both run the same code, image, Durable Object class and Container policy. `cloudflare/mcp/test/sizing.test.ts`
checks this, and checks that staging names no production resource and production names no staging one.

## Before the first staging deploy (owner)

1. Turn on Workers Paid on the Cloudflare account. Containers need it; staging use costs cents.
2. Make the R2 bucket `kevos-cad-staging-data` in the dashboard (R2 > Create bucket).
3. Make the staging token (docs/CLOUDFLARE-SECURITY.md). Store it as the repository secret
   `CLOUDFLARE_STAGING_API_TOKEN`, with `CLOUDFLARE_ACCOUNT_ID`.
4. Store these repository secrets:
   - `STAGING_SETUP_KEY`: at least 16 random characters, never production's key.
   - `STAGING_E2E_EMAIL` and `STAGING_E2E_PASSWORD`: the staging owner account. The end-to-end test creates it on the
     first run and signs in as it afterwards. Use a test address, not a real customer's.

## Deploy and test

GitHub lets a workflow be run by hand only when its file is on the default branch, `main`. A one-file pull request puts
`.github/workflows/kevos-staging.yml` there; it registers the workflow and runs nothing by itself. A run then uses the
copy on the branch it is dispatched against, `migration/jogin-cloudflare`, with that branch's code and configuration.
The workflow refuses every other branch. When that branch is merged, change `ALLOWED_REF` in the workflow to `main`.

Actions > Staging KEVOS CAD (kevos-cad-staging) > Run workflow. Choose the branch `migration/jogin-cloudflare` (any other is refused), type `STAGING`, and keep "Run the
end-to-end test" ticked. The run:

1. runs every test and builds and smoke-tests the image;
2. deploys `kevos-cad-staging`, sets its setup key and runs the live checks;
3. runs `cloudflare/mcp/scripts/e2e.py` against it (about 20 minutes, mostly waiting for the five-minute idle stops).

From a computer instead (Node 22, Docker, the dev Python packages), from `cloudflare/mcp`:

```bash
npx wrangler deploy -c wrangler.staging.jsonc
```

```bash
npx wrangler secret put SETUP_KEY -c wrangler.staging.jsonc
```

Then, from the repository root, with `KEVOS_E2E_SETUP_KEY`, `KEVOS_E2E_EMAIL` and `KEVOS_E2E_PASSWORD` set:

```bash
python cloudflare/mcp/scripts/e2e.py --base https://kevos-cad-staging.kevinjogincom.workers.dev --restart pause
```

## What the end-to-end test checks

The script refuses kevos.com. It plays the owner's browser, an AI app, the SOLIDWORKS add-in on the direct link, and
the Windows Companion on the signed device protocol. The last two are the tests' stand-ins, speaking the same protocol
as the C# code.

| # | Area | Checks |
| --- | --- | --- |
| 1 | Initial setup | `/setup` refused without the key; the form with it; the owner account created |
| 2 | Accounts and sign-in | a wrong password refused; sign-in with email and password; Home shows KEVOS CAD only; the private address and add-in key issued |
| 3 | MCP initialize | the server answers as KEVOS CAD |
| 4 | OAuth | 401 with a Bearer challenge; both metadata documents name staging as issuer and resource; client registration; consent; code with PKCE; token; refresh |
| 5 | Tool discovery | 31 tools, through the private address and through OAuth |
| 6 | CAD command | `sw_status` and `sw_get_document` through the add-in |
| 7 | File upload | a STEP file uploaded through the Worker |
| 8 | Import and export | SOLIDWORKS receives the upload; a STEP export downloads through the Worker |
| 9 | R2 persistence | the data folder is in the bucket (`--r2 local/remote`); always proven by the restores in 11 and 14 |
| 10 | Idle shutdown | the server stops after the idle time while both computers keep polling, and stays stopped; while it sleeps a visitor's page and its style sheet come from the kept copies and a scanner's path gets the 404 page, none of which starts it |
| 11 | Cold restart | the next tool call starts it once; the computers reconnect; the owner's session and the AI app's token come back from R2 |
| 12 | Active command protection | a command that runs past the idle time keeps the server up until it finishes; its result is kept |
| 13 | Concurrent requests | 16 requests at once on a cold server start it once; 8 tool calls at once on a running server |
| 14 | Restart and recovery | `--restart pause`: maintenance stop with SIGTERM, then start; `--restart kill` (local): a crash without SIGTERM; both recover with the data |
| 15 | Companion reconnection | it pairs with email and password, takes commands, and reconnects by itself after 11 and 14; the test unpairs its own computers (E2E-PC...) before it pairs and when it ends, because the store keeps them across runs |

Visitors who are not signed in never start the server or count as work (src/gate.ts): the public pages and their files
come from copies the Worker keeps, and paths the server does not have get its 404 page. Before this (28 Nov 2026), a
scanner that found the workers.dev address fetched a page during a run and kept the server up 5 minutes longer.

`--quick` leaves out 10, 11, 12 and 14. The real Windows Companion's own reconnection is covered by
`solidworks/build.sh test`. Item 5 of the plan below checks it against staging by hand.

## Real Cloudflare plan for the `durable_object` policy (beta)

1. Run the workflow as above. Every end-to-end check must pass.
2. Run it twice more on different days. Note the cold start times (check 11) and any failure.
3. Redeploy while the server runs (run the workflow again during check 12). The Durable Object is made again and must
   take over the running server.
4. Read the Worker logs (Workers & Pages > kevos-cad-staging > Logs): one start per wake, "KEVOS CAD stopped" after
   each idle stop, no exit with code 2.
5. On a Windows PC with SOLIDWORKS, pair the real Companion with staging (its pairing window, the staging address).
   Run `sw_selftest`, wait for an idle stop, then ask for a command.
6. After 48 hours, look at Billing > Usage: Container time only while there was work.

Staging passes when steps 1 to 6 hold. Then the production steps in docs/DNS-MIGRATION.md follow.

## Clean up

Staging costs nothing while it sleeps. To remove it: delete the Worker `kevos-cad-staging` and the bucket
`kevos-cad-staging-data` in the dashboard. Its data is test data only.
