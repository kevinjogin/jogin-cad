# KEVOS CAD production deployment (Stage 2)

Production is KEVOS CAD at https://kevos.com. It is deployed only after staging has passed (docs/STAGING.md), only by
hand, and only with the owner's go-ahead at each marked step. This document is the procedure. Nothing in it has been
done yet.

## Architecture

```
AI apps (Claude, ChatGPT, other MCP clients) ── https://kevos.com/mcp (KEVOS CAD's own OAuth, issuer https://kevos.com)
People's browsers ───────────────────────────── https://kevos.com (pages, sign-in, Admin); www.kevos.com goes there
Windows computers (Companion, add-in) ───────── https://kevos.com/v2/ and /mcp/sw/ (signed, outgoing only)
        │
        ▼
Cloudflare Worker kevos-cad (Custom Domain kevos.com; also kevos-cad.kevinjogincom.workers.dev)
  (www and every other subdomain: redirected to https://kevos.com by the zone, before any Worker)
  ├─ /__worker/health and /downloads/* answered by the Worker itself (downloads from R2)
  └─ everything else ─> Durable Object CadHost "main" (durable_object policy; the on-demand gate)
                          └─> Container: the KEVOS CAD server (1 vCPU, 3 GiB, 6 GB; 2 CAD workers)
                                 └─> R2 bucket kevos-cad-data (data/ through the Worker's PersistProxy; downloads/)
```

One backend serves the website, sign-in, OAuth and MCP. No Cloudflare Access or MCP portal stands in front
(docs/MCP-ENDPOINT.md).

## Production and staging are separate

| | Production | Staging |
| --- | --- | --- |
| Worker | `kevos-cad` | `kevos-cad-staging` |
| Address | https://kevos.com (+ workers.dev; subdomains redirect to it) | https://kevos-cad-staging.kevinjogincom.workers.dev only |
| Wrangler configuration | `cloudflare/mcp/wrangler.jsonc` | `cloudflare/mcp/wrangler.staging.jsonc` |
| Durable Object, Container application | of the Worker `kevos-cad` | of the Worker `kevos-cad-staging` |
| R2 bucket (data, accounts, keys, downloads) | `kevos-cad-data` | `kevos-cad-staging-data` |
| Setup key | `PRODUCTION_SETUP_KEY` -> Worker secret `SETUP_KEY` on `kevos-cad` | `STAGING_SETUP_KEY` -> `SETUP_KEY` on `kevos-cad-staging` |
| Accounts, sessions, OAuth clients and tokens, add-in keys, paired computers | in `kevos-cad-data` | in `kevos-cad-staging-data` |
| OAuth issuer | https://kevos.com | the staging address |
| Variables | `OPENSKETCH_PUBLIC_URL` https://kevos.com, `OPENSKETCH_MCP_URL`, `OPENSKETCH_REDIRECT_HOSTS`, `KEVOS_DOWNLOADS_URL`, `CAD_IDLE_MINUTES` 20 | its own, `CAD_IDLE_MINUTES` 5, `CAD_WORKER_NAME` |
| Deploy workflow | `kevos-deploy.yml`: by hand, `DEPLOY`, `main` only | `kevos-staging.yml`: by hand, `STAGING`, `migration/jogin-cloudflare` only |
| Deploy token | `CLOUDFLARE_API_TOKEN` (kevos.com zone: Workers Routes) | `CLOUDFLARE_STAGING_API_TOKEN` (no zone) |

`cloudflare/mcp/test/sizing.test.ts` and `tests/test_isolation.py` check that neither configuration or workflow names
the other's Worker, bucket, address, key or token. Workers secrets belong to one Worker, so a setup key or any other
secret set on one never reaches the other. The only shared things are the Cloudflare account and its plan
(docs/CLOUDFLARE-SECURITY.md).

## Before production (all by the owner)

1. Staging has passed: the staging workflow's live checks and end-to-end test, and the plan in docs/STAGING.md.
2. PR #3 is merged into main (only after its review). Production deploys only from main.
3. The R2 bucket `kevos-cad-data` exists (made 27 Nov 2026, Oceania; the deploy token has no R2 permission).
4. The production token exists (docs/CLOUDFLARE-SECURITY.md) and these repository secrets are set:

   | Secret | What |
   | --- | --- |
   | `CLOUDFLARE_API_TOKEN` | production deploy token: Workers Scripts write, Workers Containers write, Account Settings read; Workers Routes write on the zone kevos.com only |
   | `CLOUDFLARE_ACCOUNT_ID` | already set (shared with staging) |
   | `PRODUCTION_SETUP_KEY` | 16 or more random characters, used nowhere else; for the first deploy only |
   | optional: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `OPENSKETCH_KEY_SECRET`, `OPENSKETCH_ACCESS_CODE` | only if Google sign-in or early access codes are wanted |

## Cutover, step by step (owner, at a quiet time)

1. **The zone** (done 27 Nov 2026, docs/DNS-MIGRATION.md): the MCP Server Portal and its Access application deleted;
   every subdomain, www included, redirected to https://kevos.com (the owner's Page Rules for www and work, and a
   wildcard record with a redirect rule for every other subdomain); Always Use HTTPS on; Email Address Obfuscation off;
   Browser Integrity Check left on (steps 5 and 7 show whether it challenges AI apps or the Companion; if so, turn it off
   for `/mcp*`, `/solidworks/mcp*`, `/oauth/*`, `/.well-known/*`, `/v2/*` and `/mcp/sw/*` only).
2. **Detach `kevos.com` from the Worker that holds it**: since 28 Nov 2026 the staging Worker `kevos-cad-staging`
   (temporary, for inspection), before that the placeholder `msp` (Workers & Pages > that Worker > Settings > Domains & Routes).
   Wrangler does not take a hostname attached to another Worker. kevos.com is down from here until step 3 passes.
3. **Deploy**: Actions > Deploy KEVOS CAD (kevos-cad) > Run workflow, branch `main`, `confirm` = `DEPLOY`. The run
   tests, builds and smoke-tests the image, deploys the Worker (Wrangler attaches the Custom Domain kevos.com, with its
   DNS record and certificate), sets `SETUP_KEY` from `PRODUCTION_SETUP_KEY`, then runs the live checks: the Worker
   answers, the server starts with the commit, `/mcp` answers KEVOS CAD's own Bearer challenge, the OAuth issuer is
   https://kevos.com, the metadata names https://kevos.com/mcp, a computer's poll is taken.
4. **First account**: open https://kevos.com/setup?key=<the production setup key> in a browser, create the owner
   account, then delete the key: the repository secret `PRODUCTION_SETUP_KEY`, and the Worker secret
   (`npx wrangler secret delete SETUP_KEY` in `cloudflare/mcp`, or the dashboard).
5. **MCP connection**: in an AI app, add the connector https://kevos.com/mcp, sign in with the owner account, allow
   it, and call `sw_status`. Expect KEVOS CAD's own sign-in page (no Cloudflare login) and the 31 tools.
6. **Installer**: upload `KEVOS-CAD-x64.msi` and its `.sha256` to `kevos-cad-data` under `downloads/` (dashboard,
   R2 > kevos-cad-data > Upload). https://kevos.com/downloads/KEVOS-CAD-x64.msi then serves it.
7. **Windows Companion**: install the MSI on the SOLIDWORKS computer, pair it in the Companion's window with
   https://kevos.com and the owner's email and password, open SOLIDWORKS, then in the AI app call `sw_list_devices`
   (the computer is online) and `sw_selftest`. Leave it idle 25 minutes: the server stops, the computer stays
   connected; the next call starts it again.
8. **Checks**: email to an address at kevos.com still arrives; https://shop.kevos.com still opens the shop;
   https://www.kevos.com/docs goes to https://kevos.com/docs.

## Rollback

- **A bad release:** `npx wrangler deployments list` and `npx wrangler rollback <version-id>` in `cloudflare/mcp`.
  This puts the Worker back; whether it also puts back the Container image is to be confirmed on staging, so the sure
  way is to revert the bad commit on main and run the deploy again. The data in R2 is untouched by either.
- **Stop at once:** set the Worker secret `CAD_PAUSED` to `1` (every page 503, the server copies its last changes to
  R2 and stops); `0` starts it again.
- **Undo the domain move:** docs/DNS-MIGRATION.md, "Rollback": remove the Custom Domain kevos.com from kevos-cad and
  give it back to msp (or whatever should answer there). The portal is not put back.
- **The data:** before the cutover there is none. Afterwards, copy `kevos-cad-data/data/` somewhere safe before any
  risky change (dashboard download, or an S3 client with a token limited to that bucket).

## Monthly cost (estimate)

Cloudflare bills in USD. Assumptions: 1 vCPU, 3 GiB, 6 GB; CPU busy 20 % of the running time; 30-day month; prices
and included use of Workers Paid as of 27 Nov 2026 (25 GiB-hours memory, 375 vCPU-minutes, 200 GB-hours disk, 10 million
Worker requests, 1 million Durable Object requests and 400,000 GB-seconds, R2's free tier). The included use is per
account, so staging's few hours a month count against it too (about US$0.45 a month beyond it at 10 hours).

| Production running | Workers Paid | Memory | CPU | Disk | Other | USD | AUD at 1.55 | AUD with 10 % GST |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2 h a day | 5.00 | 1.40 | 0.41 | 0.04 | 0.00 | 6.85 | 10.62 | 11.68 |
| 4 h a day | 5.00 | 3.02 | 1.28 | 0.13 | 0.00 | 9.42 | 14.60 | 16.06 |
| 8 h a day | 5.00 | 6.26 | 3.01 | 0.31 | 0.00 | 14.57 | 22.58 | 24.84 |
| Always on | 5.00 | 19.22 | 9.92 | 1.04 | 0.00 | 35.17 | 54.51 | 59.96 |

"Other" is Worker and Durable Object requests (the computers' polls: about 150,000 a month each, inside the plan for
about six computers), R2 storage and operations and egress, all inside the included use for this size. The exchange
rate is an assumption: check it on the day. A GST-registered business that gives Cloudflare its ABN may not be charged
GST or can claim it back. A card may add a foreign-currency fee.

## Known gaps before production

- Staging has not run on real Cloudflare yet: the `durable_object` policy (beta), the real cold start, the idle stop
  and the `pause` restart are proven locally only.
- The production image (Debian) is built and smoke-tested only in GitHub Actions; the build session's network could
  not reach Debian's mirrors.
- Whether the production token also needs Zone DNS write for the Custom Domains shows on the first deploy; add it for
  kevos.com only if Wrangler asks.
- Whether `wrangler rollback` also restores the Container image: to be tried on staging.
- A real SOLIDWORKS against the Cloudflare service has not been tested yet (step 9).
