# KEVOS CAD

Independent AI-powered CAD automation and SOLIDWORKS MCP service.

Your AI assistant (Claude, ChatGPT or another MCP client) calls KEVOS CAD's tools. The service checks each sketch and
feature with its own CAD kernel (build123d on OpenCascade, and a sketch solver), and the KEVOS CAD add-in builds them as
native, editable SOLIDWORKS features on the person's own computer.

- Service: https://kevos.com (Cloudflare Worker `kevos-cad`)
- AI connector: https://kevos.com/mcp (OAuth 2.1; a private address `/mcp/<key>` for clients that
  cannot sign in)
- Installation guide: [docs/INSTALL.md](docs/INSTALL.md)
- License: AGPL-3.0-only (LICENSE)

## Contents

1. [Architecture](#1-architecture)
2. [Repository](#2-repository)
3. [Local development](#3-local-development)
4. [Tests](#4-tests)
5. [Deployment (Cloudflare)](#5-deployment-cloudflare)
6. [Settings and secrets](#6-settings-and-secrets)
7. [The add-in, the installer and releases](#7-the-add-in-the-installer-and-releases)
8. [GitHub Actions](#8-github-actions)
9. [Cost](#9-cost)
10. [Security rules](#10-security-rules)

## 1. Architecture

```
AI app ──HTTPS /mcp──> Worker kevos-cad ──> Durable Object CadHost   ──> Container: the Python server (FastAPI, MCP, OAuth,
                          │            (on-demand gate)              CAD kernel, CAD workers) ──> R2 kevos-cad-data (data)
Windows computer          │
  KEVOS CAD Companion ──HTTPS /v2/ (signed, outgoing only)──┘
  KEVOS CAD add-in in SOLIDWORKS <──local named pipe── Companion
```

- **Worker `kevos-cad`** (`cloudflare/mcp`): the public gateway. It hands every request to one Durable Object, which runs the
  Container and answers the computers' long polls and heartbeats itself while the server sleeps, so the server runs
  only when there is work (`src/gate.ts`). It serves the published installer from R2 (`/downloads/`) and guards the
  first set-up of a fresh store (`src/setup.ts`).
- **Server** (`opensketch/`, Python 3.12): the MCP server "KEVOS CAD" with 31 tools (`sw_*` and `request_upload`),
  OAuth 2.1 for AI apps, accounts and sign-in (email and password, optional Google), the pages, the computers'
  signed link (`devicebridge.py`, `docs/BRIDGE-PROTOCOL.md`), the add-in's direct link (`swbridge.py`), uploads and
  exports. Heavy CAD work runs in worker processes (`cadworker.py`).
- **Data**: the server's data folder lives in R2 (`kevos-cad-data`, keys `data/<file>`): the supervisor restores it before the
  server starts and copies every change back within 2 s (`opensketch/persist.py`). The Container's disk is never the
  only copy.
- **Windows** (`solidworks/`, .NET Framework 4.8): the add-in (COM `ISwAddin`, Tools > Add-Ins > KEVOS CAD) and the
  KEVOS CAD Companion (tray app, one signed outgoing link, pairing, updates). One MSI installs both (`installer/`).

The feature format (`docs/DOCUMENT.md`) is the contract between the AI, the kernel and the add-in; the bridge protocol
(`docs/BRIDGE-PROTOCOL.md`) between the service, the Companion and the add-in.

## 2. Repository

| Path | What |
| --- | --- |
| `opensketch/` | The server (the package keeps its internal name) |
| `solver/` | The sketch solver (Node) |
| `cloudflare/mcp/` | The Worker `kevos-cad`: gate, data store, downloads, setup guard; `wrangler.jsonc` |
| `solidworks/` | The add-in, the Companion, the launcher, their tests (`build.sh test`) |
| `installer/` | The MSI (WiX 5) and development signing |
| `windows/` | A server on one Windows PC, for development and self-hosting |
| `docs/` | Installation guide, protocols, build, signing, security, troubleshooting, release notes |
| `tests/` | pytest (server, kernel, bridge, installer checks) |

Internal names stay for compatibility: the `opensketch` package and `OPENSKETCH_*` settings, the add-in's COM class
ids, ProgIDs and file names (`OpenSketch.Sw.dll`, `KEVOS.Companion.exe`), registry keys, the install folder, the bridge
protocol's `KEVOS-*` headers and the MSI's UpgradeCode. Everything people read says KEVOS CAD.

## 3. Local development

```bash
python3.12 -m venv .venv && .venv/bin/pip install --require-hashes -r requirements-dev.txt
.venv/bin/python -m opensketch --port 8000          # http://127.0.0.1:8000, the setup page asks for the owner account
```

The whole Cloudflare stack runs locally with Docker: `cd cloudflare/mcp && npm ci && npx wrangler dev`
(`cloudflare/mcp/README.md`, "Local run").

## 4. Tests

```bash
pytest -q                                   # needs node for the sketch solver; the slow end-to-end test needs .NET 8
npm test                                    # the solver
bash solidworks/build.sh test               # add-in, Companion and their tests (.NET 8 SDK)
cd cloudflare/mcp && npm ci && npm run check   # the Worker (Node 22)
```

## 5. Deployment (Cloudflare)

GitHub Actions deploys, nothing else. Staging comes first, production after it passes.

- **Staging** (`.github/workflows/kevos-staging.yml`, by hand, `confirm` = `STAGING`, only the branch `migration/jogin-cloudflare`): the Worker
  `kevos-cad-staging` at https://kevos-cad-staging.kevinjogincom.workers.dev, its own bucket, accounts and setup key,
  a five-minute idle stop, then the end-to-end test. docs/STAGING.md.
- **Production** (`.github/workflows/kevos-deploy.yml`, by hand only, branch `main`, `confirm` = `DEPLOY`; never on a
  push or a merge): the tests, the image built and smoke-tested, the optional server secrets, `wrangler deploy`, the
  production setup key (first deploy only, `PRODUCTION_SETUP_KEY`), then the live checks
  (`.github/scripts/kevos-checks.sh`). It makes no bucket and changes no DNS record. The whole procedure, with the
  cutover, checks, rollback and cost: docs/PRODUCTION-DEPLOYMENT.md.

Before the first production deploy, the owner:

1. turns on the Workers Paid plan on the Cloudflare account (Containers need it);
2. makes the R2 bucket `kevos-cad-data` in the dashboard (the deploy token has no R2 permission:
   docs/CLOUDFLARE-SECURITY.md);
3. adds the repository secrets `CLOUDFLARE_API_TOKEN` (permissions in docs/CLOUDFLARE-SECURITY.md: Workers Scripts and
   Workers Containers write, Account Settings read, Workers Routes write on the zone kevos.com only) and
   `CLOUDFLARE_ACCOUNT_ID`;
4. removes the Cloudflare MCP Server Portal `KEVOS` on kevos.com and its Access application (Zero Trust > Access
   controls; docs/MCP-ENDPOINT.md). KEVOS CAD keeps its own native MCP endpoint https://kevos.com/mcp and its own
   OAuth; no Cloudflare Access goes in front of it;
5. makes the four changes on the zone kevos.com, by hand, in this order (docs/DNS-MIGRATION.md):
   1. turn off the Page Rule `www.kevos.com/*`, which forwards to another site;
   2. turn off the Page Rule `kevos.com/*`, which forwards to another site;
   3. delete the placeholder record `A kevos.com 192.0.2.1`;
   4. delete the placeholder record `A www.kevos.com 192.0.2.1`.

   Page Rules run before Workers, and a Custom Domain cannot be added over an existing record. Every other record stays:
   Proton mail (MX, DKIM, SPF, DMARC), `shop`, and `cados.kevos.com` and the Page Rule `work.kevos.com/*`, which belong
   to another product;
6. runs the production deploy, then sets up a fresh store (`SETUP_KEY`, `cloudflare/mcp/README.md` "First start").
   KEVOS CAD has its own accounts; no other server's data is copied (`docs/ACCOUNT-MIGRATION-PROPOSAL.md`).

Rollback (a release, or the whole domain move): docs/DNS-MIGRATION.md, "Rollback".

## 6. Settings and secrets

| Name | Where | What |
| --- | --- | --- |
| `OPENSKETCH_PUBLIC_URL`, `OPENSKETCH_MCP_URL` | `wrangler.jsonc` vars | The service and connector addresses |
| `KEVOS_DOWNLOADS_URL` | vars | Where the published installer is (`/downloads`) |
| `KEVOS_SUPPORT_URL` | optional | The Support link (default: the troubleshooting guide) |
| `CAD_IDLE_MINUTES` | vars | Minutes without work before the server is stopped (20; staging 5) |
| `CAD_WORKER_NAME` | staging vars | The name the Worker's health answer gives (`kevos-cad-staging`) |
| `SETUP_KEY` | Worker secret, first start only, one per Worker | Lets the owner set up a fresh store |
| `CAD_PAUSED` | Worker secret | Maintenance: 503 and the server stopped |
| `OPENSKETCH_PASSWORD` / `OPENSKETCH_MCP_TOKEN`, `OPENSKETCH_KEY_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `OPENSKETCH_ACCESS_CODE` | optional secrets | Passed to the server when set (seed of private addresses, Google sign-in, early access) |

Repository secrets: `CLOUDFLARE_API_TOKEN` (production) and `CLOUDFLARE_STAGING_API_TOKEN` (staging), with the
permissions in docs/CLOUDFLARE-SECURITY.md; `CLOUDFLARE_ACCOUNT_ID`; for production's first deploy
`PRODUCTION_SETUP_KEY`; for staging `STAGING_SETUP_KEY`, `STAGING_E2E_EMAIL` and `STAGING_E2E_PASSWORD`.

## 7. The add-in, the installer and releases

`solidworks/Directory.Build.props` holds the version (0.15.0). `solidworks.yml` builds and tests the add-in on every
change and the MSI on Windows (`KEVOS-CAD-<version>-x64.msi` and `KEVOS-CAD-x64.msi`); `installer-test.yml` installs,
test-signs and upgrades it on Windows (from 0.13.0, built from ce0c810). Release signing waits for a commercial
certificate (`docs/KEVOS-SIGNING.md`); development signing: `docs/BIZOMAT-DEV-SIGNING.md`. The owner publishes an
installer to R2 (`cloudflare/mcp/README.md`, "Publish the installer").

## 8. GitHub Actions

| Workflow | Starts on | Does |
| --- | --- | --- |
| `tests.yml` | pull request, push to a branch other than `main`, by hand, called by the deploy | pytest (main and slow), npm test, the Worker's check |
| `kevos-deploy.yml` | by hand only (`DEPLOY`), only on `main` | Tests, image smoke test, deploy of the Worker `kevos-cad`, production setup key (first deploy), live checks |
| `kevos-staging.yml` | by hand only (`STAGING`), only on `migration/jogin-cloudflare` | Tests, image smoke test, deploy of `kevos-cad-staging` on workers.dev, live checks, the end-to-end test |
| `solidworks.yml` | push of `solidworks/`, `installer/` or itself, tags, pull request, by hand | Add-in build and tests; the MSI on Windows; releases |
| `installer-test.yml` | pull request and push (not `main`) touching the installer, by hand | Builds, test-signs, installs, upgrades and removes the MSI on Windows |

Ruleset for `main` (`.github/rulesets/main.json`): a pull request with the four `tests.yml` checks, no force push, no
deletion. The owner applies it once: `gh api -X POST repos/kevinjogin/jogin-cad/rulesets --input .github/rulesets/main.json`.

## 9. Cost

Cloudflare Workers Paid is $5 a month and includes 25 GiB-hours of Container memory, 375 vCPU-minutes and 200 GB-hours
of disk; beyond that, memory $0.0000025 per GiB-second, CPU $0.000020 per vCPU-second (billed by use), disk
$0.00000007 per GB-second. The server's instance (1 vCPU, 3 GiB, 6 GB: docs/CLOUDFLARE-SIZING.md) runs only while
there is work. Estimate, with the CPU busy 20 % of the running time on average:

| Running | Per month, plan included |
| --- | --- |
| 2 hours a day | about $6.85 |
| 4 hours a day | about $9.40 |
| 8 hours a day | about $14.60 |
| Always on (never idle) | about $35 |

The Durable Object holding the computers' polls stays within the plan's included requests and duration for a few
computers. Open app pages no longer keep the server awake (they ask only while someone uses them). R2's free tier
covers the data.

## 10. Security rules

- No credentials in the repository, in logs or in pages. Secrets live in GitHub repository secrets and Worker secrets.
- The computer only connects out; every request it sends is signed with a key that never leaves it, and every command
  it receives is signed by the service and checked.
- SOLIDWORKS API calls only on SOLIDWORKS' UI thread; nothing in SOLIDWORKS may let an exception escape a thread.
- Heavy work never runs on the web server's event loop.
- Copy claims only what the code does.
