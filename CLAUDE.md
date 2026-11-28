# CLAUDE.md

Guidance for AI coding agents (and people) working in this repository.

## What this repo is

KEVOS CAD: an independent AI-powered CAD automation and SOLIDWORKS MCP service (owner, 27 Nov 2026: first named JOGIN
CAD that day, then KEVOS CAD in kevos.com's style, at https://kevos.com, the main KEVOS site). AI apps (Claude,
ChatGPT and other MCP clients) call the `sw_` MCP tools; the server checks each sketch and feature with its own
build123d/OpenCascade kernel and sketch solver, queues the work, and the KEVOS CAD add-in in SOLIDWORKS (`solidworks/`,
C#) builds native SOLIDWORKS features on the person's own computer. Service: https://kevos.com
(Cloudflare Worker `kevos-cad` with the Custom Domain kevos.com, every subdomain redirected there by the zone; `cloudflare/mcp`; the zone kevos.com
is on the owner's Cloudflare account, which also holds other products' zones and Workers: touch none of them, and never
the record `cados.kevos.com`, which points at BIZOMAT's Fly app). License: AGPL-3.0-only.

This repository (kevinjogin/jogin-cad, private) started on 27 Nov 2026 from kevinjogin/bizomat-cad main (98b984f), the
code of BIZOMAT CAD Automation (CADOS by KEVOS before). KEVOS CAD is a separate product: never access, change or deploy
anything of BIZOMAT (its repositories, website, ERP, its Fly app `cados`, its Cloudflare resources), and never add ERP
or BIZOMAT functions here. The BIZOMAT ERP link, its status reports, the document scan, Sign in with BIZOMAT, the Fly
deployment and the BIZOMAT laptop scripts were removed on that day.

Internal names stay for compatibility (existing installs, keys and data depend on them): the `opensketch` package and
`OPENSKETCH_*` settings, cookies, the add-in's COM class ids and ProgIDs, its file names (`OpenSketch.Sw.dll`,
`OpenSketchSW.exe`, `KEVOS.Companion.exe`, `BIZOMAT.bmp`), registry keys (`HKCU\Software\OpenSketch`,
`Software\KEVOS\Bridge`), the install folder `C:\Program Files\KEVOS\Bridge`, the Run value "KEVOS Companion", the
pipe `KEVOS.Bridge.<SID>`, the bridge protocol's `KEVOS-*` headers, the MCP tool names, `cados.css`, and the MSI's
UpgradeCode. Everything people read says KEVOS CAD.

## Rules

- After completing any phase or significant change, update this file to reflect the current state before committing.
- Test before committing: `pytest -q` (needs node for the sketch solver; the slow end-to-end test needs the .NET 8 SDK)
  and `npm test` (the solver alone); the add-in and Companion with `bash solidworks/build.sh test` (.NET 8 SDK); the
  Worker with `cd cloudflare/mcp && npm ci && npm run check` (Node 22, python3). For page changes, check the page in
  Chromium with Playwright at desktop and phone width.
- No emojis anywhere. Plain language, short sentences, little text on pages.
- Brand: KEVOS CAD (owner, 27 Nov 2026). Never "OpenSketch", "CADOS", "JOGIN", "BIZOMAT" or "CAD Automation" in
  anything people read (pages, MCP server name, messages, the add-in, the Companion, the installer); real file paths and
  names stay. The look is kevos.com's: paper #fbfaf7, ink #1c1b19, muted #69665f, accent #c2410c (hover #9a3412) for
  buttons and links, 8 px buttons, 14 px cards, one font (Inter Tight), light theme; the KEVOS logo's colours: orange
  #d24400 for the K and the wordmark, navy #002884 for dark panels, blue #3366ff for diagrams only. Header: the official
  KEVOS wordmark (`brand.WORDMARK_PATH`, kevos.com's file, with the registered mark) and "CAD". The mark is the KEVOS K
  in orange on a light tile: `brand.K_PATH` / `brand.mark_svg` for pages and the favicon,
  `solidworks/src/Core/BrandArt.cs` `KPath` (the same polygons; `tests/test_installer.py` checks they are equal) for the
  add-in and the Companion; the icons, the add-in's 16 px bitmap and the sharing image are rendered from them. Description:
  "Independent AI-powered CAD automation and SOLIDWORKS MCP service." Footer: `brand.copyright_line()` ("(c) <year>
  KEVOS CAD. All rights reserved."), Documentation, Privacy, Support (`KEVOS_SUPPORT_URL`, else /docs#troubleshooting).
  One design system: tokens in `static/ui/kevos-tokens.css`, components in `static/ui/cados.css`, shared
  head/header/footer in `brand.py`; fonts served from `opensketch/static/fonts` (no third-party requests). Copy claims
  only what the code does.
- The feature format (`docs/DOCUMENT.md`, the registry in `opensketch/features/`) is the contract between the AI,
  the kernel and the add-in. Change it there first, then the kernel, then the add-in. The bridge protocol
  (`docs/BRIDGE-PROTOCOL.md`) is the contract between the service, the Companion and the add-in: change it there first,
  then `devicebridge.py`, then `solidworks/src/Core/Bridge2`, and keep `tests/bridge_fakes.py` and BridgeProbe in step.
- SOLIDWORKS API calls only on SOLIDWORKS' UI thread (Host marshals); never from the Companion (it may only start
  SOLIDWORKS or ask it once to LoadAddIn) and never from a service. Code that runs inside SOLIDWORKS must never let an
  exception escape a thread: it would close SOLIDWORKS.
- Heavy work never runs on the web server's event loop: OpenCascade goes through the person's "agent" CAD worker
  (`cadworker.lane_for(person, "agent")`), node and big file writes through threads.
- No personal, client or confidential details in code, comments, tests or docs. No credentials anywhere in the
  repository. Nothing public links to GitHub (the repository is private). Downloads are served by the Worker from R2.
- CI: `tests.yml` (pytest main and `-m slow`, npm test, the Worker's check) on pull requests and non-main pushes;
  `kevos-staging.yml` (by hand, `STAGING`, only on the branch `migration/jogin-cloudflare`; GitHub registers it through
  its copy on main) deploys the isolated staging Worker `kevos-cad-staging` and runs the end-to-end test
  (docs/STAGING.md); `kevos-deploy.yml` is the only way to production, by hand only (`DEPLOY`, main; never on a push or a merge:
  owner, 27 Nov 2026): tests, image build and smoke test, then `wrangler deploy`, the production setup key from the
  secret PRODUCTION_SETUP_KEY on standard input (first deploy only), and live checks; secrets CLOUDFLARE_API_TOKEN and
  CLOUDFLARE_ACCOUNT_ID; it skips with a warning without them. The procedure: docs/PRODUCTION-DEPLOYMENT.md. Neither
  makes a bucket or changes DNS: buckets and the kevos.com zone are set up outside them (docs/DNS-MIGRATION.md); the
  deploy tokens hold no R2 permission (docs/CLOUDFLARE-SECURITY.md);
  `solidworks.yml` (add-in, MSI on Windows, releases); `installer-test.yml` (install, test-sign, upgrade from 0.13.0 on
  Windows). Ruleset for main: `.github/rulesets/main.json` (the owner applies it with `gh api`, README section 8).
  Python pins in requirements.txt (image) and requirements-dev.txt (CI), with hashes.
- Never create paid infrastructure or change a plan; never deploy untested changes.

## Current state (server 0.8, KEVOS CAD for SOLIDWORKS 0.16.0, 28 Nov 2026)

- Cloudflare (`cloudflare/mcp`, Worker `kevos-cad`, https://kevos.com, `workers_dev` on): every request
  goes to one Durable Object `CadHost` (`src/host.ts`, instance "main") on Cloudflare's `durable_object` scheduling
  policy (beta; `@cloudflare/containers` supports only the deprecated `default` one): it starts the Container itself
  (`ctx.container.start`, `src/lifecycle.ts`) with the image built from the Dockerfile and the size in `src/sizing.ts`
  (1 vCPU, 3072 MiB, 6144 MB; the server runs `OPENSKETCH_CAD_LANES=2` workers of at most 800 MB; measured in
  docs/CLOUDFLARE-SIZING.md), routes the data store with `interceptOutboundHttp` to `PersistProxy`, stops it with
  SIGTERM then destroy after 30 s. The policy cannot change after the first deploy (docs/CLOUDFLARE-SCHEDULING.md);
  `CadServer` (`src/legacy.ts`, `wrangler.default-policy.jsonc`) is the tested fallback on the `default` policy. The
  on-demand gate (`src/gate.ts`): while the server sleeps the Durable Object
  answers the computers' long polls (`GET /v2/device/next`, `GET /mcp/sw/next`: held up to 25 s, then 204) and
  heartbeats (`POST /v2/device/status`: 200 {}); any other request starts the server and releases the held polls, so the
  computers reconnect within a second; while it runs, polls pass through but are not activity; after `CAD_IDLE_MINUTES`
  (20) without work the next poll, or the Durable Object's alarm every minute, stops it (SIGTERM), but only after the
  server's `/healthz` says no CAD command is running (`busy`, `server.busy_count`; unknown counts as busy); the last
  work time is kept in the Durable Object's storage; Cloudflare's inactivity timeout (idle + 10 min) is the safety net. `OPENSKETCH_WAKE_GRACE` (30, set by the Worker; default 0) makes
  the first tool call of each person in the 3 minutes after a start wait for a computer (`swbridge.await_link`, called
  by `_routed` tools and `swbridge.call`). `/downloads/<name>` is served from R2 `downloads/` without the server
  (`src/downloads.ts`). A fresh store is set up only with the Worker secret `SETUP_KEY` (`src/setup.ts`: /setup only
  from the browser that opened `/setup?key=`; it also lets the server start empty). Data: `opensketch/persist.py`
  restores the data folder from R2 `kevos-cad-data` (`data/<name>`) through the Worker's outbound handler
  (`http://persist.kevos.internal`, `src/persist.ts`) and copies changes back every 2 s; it refuses to start on an
  empty store unless `OPENSKETCH_PERSIST_EMPTY_OK`. A fresh store is the only approved start: the earlier Fly copy tool
  was removed (27 Nov 2026) so no other product's accounts or keys come in wholesale; a future per-person move is only a
  proposal (`docs/ACCOUNT-MIGRATION-PROPOSAL.md`). Tests: `cloudflare/mcp/test` (vitest).
  Cloudflare account (read on 27 Nov 2026): subdomain kevinjogincom; Workers Paid turned on by the owner that day; no
  Worker `kevos-cad` or `kevos-cad-staging` and no Container application yet; the buckets `kevos-cad-staging-data` (owner)
  and `kevos-cad-data` (13:57 UTC, owner's approval), both Oceania (earlier reads also listed `bizomat-mcp-data`, BIZOMAT's, which KEVOS CAD
  never uses); the Workers `msp` (an earlier placeholder for this product), `throbbing-block-6c61` and
  `workos-platform-preview` (the owner deletes the ones not needed). The zone kevos.com (about 14:00 UTC, 27 Nov 2026;
  docs/DNS-MIGRATION.md): `kevos.com` is a Custom Domain of the placeholder Worker `msp` ("Hello from msp!", attached by
  the owner at 13:42 UTC) until the cutover detaches it and the production deploy attaches it to `kevos-cad`; every
  subdomain goes to https://kevos.com (owner, 27 Nov 2026): the owner's Page Rules for `www` and `work` (A 192.0.2.1
  proxied each) and, made with the owner's approval, a proxied wildcard `*.kevos.com` A 192.0.2.1 and the redirect rule
  "KEVOS CAD: all subdomains to https://kevos.com" (`http.host ne "kevos.com"`, 301, same path and query); the Page Rule
  `kevos.com/*` (to another site) disabled; the MCP Server Portal `KEVOS` and its Access application deleted (13:55
  UTC, owner's approval); Always Use HTTPS on, Email Address Obfuscation off (13:53 UTC, owner's approval); Browser
  Integrity Check on. Untouched: Proton mail, `shop` (Payhip, DNS only, so never redirected) and `cados.kevos.com`,
  whose A record was removed that day (not by KEVOS CAD). `wrangler.jsonc` therefore lists the Custom Domain
  `kevos.com` only. Owner's decision (27 Nov 2026, docs/MCP-ENDPOINT.md): KEVOS CAD uses its own native MCP endpoint
  https://kevos.com/mcp and its own OAuth (issuer https://kevos.com); never Cloudflare Access or a portal in front of
  `/mcp`, the OAuth paths or `/v2/`.
  The live checks (`kevos-checks.sh`) require KEVOS CAD's own Bearer challenge and issuer (`tests/test_live_checks.py`).
  Nothing deployed from here.
  Staging (`wrangler.staging.jsonc`, docs/STAGING.md): Worker `kevos-cad-staging` on workers.dev only (no route, no
  zone), bucket `kevos-cad-staging-data`, its own SETUP_KEY, accounts, OAuth issuer and keys, `CAD_IDLE_MINUTES` 5,
  `CAD_WORKER_NAME` kevos-cad-staging; same code, image, host class, policy and migration as production
  (`test/sizing.test.ts`). `/__worker/health?server=1` reports `server` {running, starts, lastWorkAt, workInFlight,
  heldPolls} from the Durable Object (`serverState`) without starting or touching the server.
  `cloudflare/mcp/scripts/e2e.py` is the repeatable end-to-end test (15 areas, local `wrangler dev` or staging; it
  refuses kevos.com). Its first run (27 Nov 2026) found a real fault: requests that arrived while a cold server was
  starting saw the container "running" before the server listened and failed with 503 (14 of 16). The gate now forwards
  only when the server answers (`ContainerLifecycle.ready`; `CadServer` likewise); requests during a start wait for the
  same start (`test/lifecycle.test.ts`).
  First real staging runs (27 Nov 2026): the idle stop worked (14:26, 15:41, 21:46 UTC), but one alarm ended with
  "Promise will never complete" in the middle of a check, and that copy of the Durable Object never stopped its server
  again (19:27 to 21:46); and a deploy kept the running container of the earlier image. Now an unfinished idle check is
  forgotten after 30 s and an unfinished stop after the grace plus 60 s (`gate.ts`), a start past its limit begins
  again, the alarm sets the next alarm first and asks a running server that is not known to answer (`recheck`), and
  the image a container started from is kept (`image` in the Durable Object's storage): after a deploy the old server
  is stopped before the next work (or by the alarm), unless a CAD command still runs on it. `?server=1` reports
  `ready`, `gate` and `current`.
- MCP (`mcp_server.py`): one MCPServer "KEVOS CAD" with INSTRUCTIONS and 31 tools (every `sw_` tool in `sw_tools.py`
  and `sw_selftest.py`, plus `request_upload`), at `/mcp` and `/solidworks/mcp` (Bearer, OAuth) and `<path>/<key>` (the
  private address). Stateless Streamable HTTP, event-stream answers with a comment every 15 s.
- OAuth (`mcpauth.py`): DCR, client metadata documents (`safefetch.py`), PKCE S256, refresh rotation, revoke; one
  connection per person and app.
- Sign-in (`auth.py`, `accounts.py`, `oauth.py`): accounts with scrypt passwords, invites, optional Google sign-in
  (secret encrypted with `secretbox.py`), optional early access code, suspension, owner-set passwords, a suggested
  strong password on new-account forms. `auth.mode`: accounts, setup (no account and reachable by others) or open (no
  account, this machine only). No /reset page: the owner resets people on Admin, and their own password with
  `python -m opensketch --reset-password EMAIL`. Accounts made by Sign in with BIZOMAT on the earlier server have no
  password: the owner sets one on Admin.
- Computers (`devicebridge.py`): pairing (`/v2/devices/pair/*`, `/devices/pair`, email and password in the Companion's
  window), signed device requests (`KEVOS-Device` JWS, ES256), the service's command key (`bridge-signing-key.pem`),
  SQLite `bridge.sqlite` (its `company` column is kept for old data and never used), `/v2/device/*`,
  `/v2/bridge/update.json`, `/api/devices`, `/api/commands`. The add-in's direct link (`swbridge.py`, per-person key
  `oss_...`). `swbridge.call(..., device=)` picks a paired computer, else the direct link.
- Pages: `/` (product page, or Home when signed in), `/overview`, `/docs`, `/privacy` (says the service runs on
  Cloudflare), the app (`app_pages.py`: Home, CAD Assistant, SOLIDWORKS, Tools, History, Settings, Admin for the owner),
  sign-in pages (`auth.PAGE`). The installer download `/download/solidworks` (signed in) redirects to
  `OPENSKETCH_INSTALLER_URL`, else serves `<data>/downloads/KEVOS-CAD-x64.msi`, else the release record's `msi_url`,
  else `brand.installer_url()` (`KEVOS_DOWNLOADS_URL`, default `<service>/downloads/KEVOS-CAD-x64.msi`).
- Windows: add-in 0.16.0 (`solidworks/Directory.Build.props`; 0.16.0 adds the KEVOS CAD Engine; 0.14.0 was JOGIN CAD): the KEVOS CAD tab, menu and task
  pane (the JOGIN CAD, BIZOMAT, CADOS and KEVOS tabs are removed at start), Tools > Add-Ins title KEVOS CAD, default service address
  https://kevos.com for the direct link and the Companion's pairing window. `DeviceConfig.CurrentAddress`
  keeps every saved address: no computer is moved from another service by itself. Installer
  (`installer/KEVOS-Bridge.wxs`): "KEVOS CAD for SOLIDWORKS" by KEVOS CAD, Start menu folder KEVOS CAD,
  `KEVOS-CAD-<version>-x64.msi` and `KEVOS-CAD-x64.msi`; UpgradeCode, component GUIDs, COM ids, folders, registry keys
  and the Run value unchanged (upgrades 0.13 and earlier in place). Development signing still uses the existing
  certificate `CN=BIZOMAT Development` (CB6DBE74...) on the owner's PC (`docs/BIZOMAT-DEV-SIGNING.md`).
- Wake-ups (27 Nov 2026): the app pages poll through `static/ui/poll.js` (every 4 s only while the page is visible and
  used in the last 2 minutes; nothing otherwise; one request on return; doubling back-off with jitter to 60 s after
  errors; `tests/js/poll.test.mjs`). The Companion keeps its session after a network error (no hello, which would wake
  the server) and says hello only when the service answers 409 (restarted); the direct link likewise, back-off to 60 s.
  The Companion's tray menu has Connect / Disconnect (`CompanionEngine.SetConnected`, saved as `disconnected` in its
  config): disconnected, it sends nothing at all; a running command finishes and its result is delivered first.
- Verified on 27 Nov 2026 in the build session: pytest 422 passed, 1 skipped (the slow C# end-to-end test included);
  `npm test` 16; the Worker's check (82 tests); `solidworks/build.sh test` (39 .NET tests); `scripts/e2e.py` against
  `wrangler dev` with the staging configuration (local Container and R2, `--restart kill --r2 local`): 50 of 50 checks
  after the readiness fix (the first run: 48 of 50, the start-up fault and a too strict check of its own). Its
  `--restart pause` mode needs real Cloudflare and is not yet run; the image smoke test (every server check;
  the local image had no add-in package). The whole stack under `wrangler dev` (Worker, Durable Object gate, local R2,
  the Container; the image built on Ubuntu 24.04 because that session's network allowed no Debian mirror), 27 of 27
  checks: polls and heartbeats answered without starting the server, guarded setup, MCP initialize and 31 tools, OAuth
  metadata and registration, a stand-in add-in on the direct link (status, a command, upload and import, export and
  download), data in R2, the idle stop while the add-in kept polling, the wake on work with the add-in reconnecting
  (first call connected after 4.7 s), the account restored from R2; again on `CadHost` (`durable_object` policy, the
  final code): 27 of 27, cold start 4.9 s, first call after the wake 8.1 s. Not yet: a deploy (Workers Paid), the production
  Debian image built and smoke-tested by kevos-deploy.yml, a copy of any earlier data, a real SOLIDWORKS against the
  Cloudflare service.

- Cost study (branch `cost/kevos-free-cloudflare`, 27 Nov 2026, study only, nothing built): `docs/COST-OPTIMISATION.md`
  (the 31 tools mapped to Workers, Durable Objects, the SOLIDWORKS computer, the kernel; measured kernel memory and CPU;
  costs of Free, Workers Paid at US$5, today's Container, a resized one and a hybrid; recommendation: a TypeScript
  gateway with one Durable Object and the kernel on the SOLIDWORKS PC). Benchmarks: `cloudflare/mcp/bench/`. Waits for
  the owner's approval before any change.
- Option B, the owner's decision (28 Nov 2026; branch `cost/kevos-free-cloudflare` only; no deploy, no cutover without
  the owner's approval): `cloudflare/gateway` is KEVOS CAD's gateway as a TypeScript Worker with one SQLite Durable
  Object `Gateway` ("main"), R2 for files, no Container; the CAD kernel moves to the Windows KEVOS CAD Engine; the
  Python server stays for self-hosting. Phase B1 done: `contract/python-mcp.json` is the Python server's own MCP output
  (`contract/export_python.py`; `tests/test_gateway_contract.py` keeps it current), and the gateway answers initialize,
  tools/list (the 31 tools), sw_get_guide, sw_list_devices, sw_status (not connected) and an unknown tool with the
  same bytes (`test/contract.test.ts`); tool text is Python's json.dumps (`src/pyjson.ts`: separators, escapes,
  float repr), arguments are checked as pydantic does (`src/mcp/args.ts`), answers are event streams with a
  `: ping` comment every 15 s (`src/mcp/protocol.ts`); GET /mcp answers 405 (no open stream to keep the object
  awake). SQLite migrations in `src/db.ts`. CI job "Cloudflare gateway (cloudflare/gateway)". Phase B2 (sign-in and OAuth): `src/auth/accounts.ts` (accounts.py on SQLite; the Python server's scrypt
  hashes sign in unchanged, `test/fixtures/python-users.json` made by accounts.py), `src/auth/oauth.ts` (mcpauth.py),
  `src/auth/pages.ts` (the sign-in, consent and notice pages filled into the Python server's own template,
  `contract/pages.json` by `contract/export_pages.py`; byte-for-byte tests), `src/auth/web.ts` (the sign-in gate and
  its flows, rate limits, same-site check, private address and secrets; never "open": without an account /setup
  answers only the browser that opened /setup?key=<SETUP_KEY>, and without SETUP_KEY it stays closed). The Worker reads
  small bodies before handing them to the Durable Object. `scripts/e2e_auth.py` against `wrangler dev`: 20 of 20
  (setup, sign-in, OAuth, MCP with the token byte for byte, refresh, revoke). Not yet: Google sign-in and the account
  APIs (B5). Phase B3 (computers and relay tools, 28 Nov 2026): `src/bridge/jws.ts` (ES256 JWS with WebCrypto, Python's
  canonical JSON, the command key kept as a JWK in meta `bridge-signing-key`, a Python PEM imports),
  `src/bridge/devices.ts` (devicebridge.py: pairing, device proofs, signed commands and cancels, long polls, acks,
  progress, chunked files in R2 `bridge-files/`, kept 10 minutes after a command ends so the tool can read them, then
  swept), `src/bridge/swlink.ts` (swbridge.py: the direct link, `oss_` keys, routing to a paired computer),
  `src/bridge/routes.ts` (`/v2/*`, `/mcp/sw/*`, `/api/devices`, `/api/commands` with catalog titles from the contract,
  `/devices/pair`), `/api/sw`, `/api/sw/key`, `/api/solidworks` in `src/gateway.ts`, and every SOLIDWORKS relay tool in
  `src/tools/index.ts` (the registry check and the same sketch solver `opensketch/solver/solver.js` before sending; the
  drawing checks; the screenshot). Floats as Python: the schema's numbers become floats (10 is 10.0), the add-in's
  results are read with `pyjson.parse` and commands are written with `pyjson.compact`. `KEVOS_WAKE_GRACE` (default 30 s):
  after the object starts, each person's first SOLIDWORKS call waits for a computer to reconnect.
  `scripts/e2e_bridge.py` starts the Python server and the gateway side by side and compares every answer: 58 of 58
  (no computer; the direct link with add-ins 0.9.1 and 0.10.0; a paired computer with signed polls, chunked files,
  refusals, command status and cancel; the pairing page and its confirmation byte for byte). Differences on purpose:
  `sw_add_features` and `sw_batch` say there is no prediction (B4: the kernel moves to the computer); a screenshot
  has no download link (B5); the kernel tools and `sw_export`, `sw_import`, `request_upload` answer that this build
  does not have them yet.
  Phase B4 (the KEVOS CAD Engine, 28 Nov 2026; docs/BRIDGE-PROTOCOL.md section 10, protocol 2.1): the CAD kernel runs on
  the SOLIDWORKS computer. `opensketch/engine.py` runs the Python server's own tool code unchanged (so it answers what the
  server answers) as `python -I -B -m opensketch.engine`, JSON lines on standard input and output, no port, one job at a
  time; `swbridge.LOCAL` and `inspection.SOLVER` (unset in a server) send its SOLIDWORKS work to the Companion and its
  sketch solves to the service (`POST /v2/device/solve`, only for an engine command open on that computer: the engine
  has no JavaScript). The gateway sends a signed `engine` command (job `tool` for sw_body_topology, sw_measure_items,
  sw_preview rendered, sw_check_interference, sw_find_mate_candidates, sw_standard_part, sw_selftest; job `predict`
  for sw_add_features and sw_batch) only to a computer that announces `engine` protocol 1 in hello/status; otherwise
  the tools say what is needed, and unreachable SOLIDWORKS answers in the Python server's words (contract
  `no_computer:*`). Companion: `solidworks/src/Core/Bridge2/EngineHost.cs` (starts `engine\python.exe -I -m
  opensketch.engine` from the install folder on the first job, announces from `engine.json` without starting it,
  below-normal priority, no PYTHON* settings, the allow-list of SOLIDWORKS operations per job (section 10.4; the same
  table in tests/engine_host.py, checked by tests/test_engine_package.py), files only inside the job's spool folder,
  cancel then end after 10 s, time limit, idle stop after 15 minutes, replaced above 1.5 GB, restarted after a crash);
  `CompanionEngine` runs engine commands and each SOLIDWORKS operation the engine asks for as a sub-command to the
  add-in (its own id, the parent's AI app and expiry; the add-in's checks and confirmations apply). Package:
  `installer/engine/build_engine.py` (the PSF's CPython 3.12.10 from NuGet, pinned SHA-256; requirements.txt's pins
  without `EXCLUDE`, Windows wheels only; the opensketch code; engine.json) and `smoke_engine.py`; the MSI installs it
  as `<install folder>\engine` (`installer/KEVOS-Bridge.wxs` group Engine, `build.ps1 -Engine`, LZX); CI's installer
  job builds and smoke-tests it on Windows. Measured from the real Windows wheels: 8,402 files, 537 MiB installed,
  about 173 MiB (LZMA) to 222 MiB (deflate) compressed. Add-in and Companion 0.16.0. Tests: tests/test_engine.py (11:
  every kernel tool and the prediction byte for byte against the Python server on SimSW, the three self-test stages,
  allow-list, folder, cancel, restart, no port; also passed in an environment with only the engine's packages),
  9 .NET EngineTests (a stand-in engine for the protocol; the real engine makes a standard part), scripts/e2e_bridge.py
  87 of 87 (the B3 58, 26 kernel checks, 3 security checks), scripts/e2e_companion.py 12 of 12 (the real C#
  Companion, add-in link and engine against the Python server, and after a Companion restart). Not yet: a real
  SOLIDWORKS with the engine. The MSI's engine carries bytecode for the modules it imports (`build_engine.precompile`,
  unchecked-hash .pyc made by the engine's own Python on Windows: about 3 s to load the kernel instead of about 7), and
  the Companion starts it with -B so nothing is written into the install folder. `smoke_engine.py` checks hello against
  engine.json, a real job, a cancel before the start and one while it waits for SOLIDWORKS, the next job on the same
  engine, a clean exit (code 0) and an untouched engine folder. installer-test.yml builds the MSI with the engine:
  `test-install.ps1 -Engine` (files, .pyc, the smoke test on the installed engine, everything removed on uninstall)
  and `test-upgrade.ps1 -Engine` (0.13.0 upgraded to an MSI with the engine; the engine describes itself). CI on Windows (solidworks.yml run 28, 0f05cfd): the engine built (9,036 files, 554 MiB), the smoke test passed
  on CPython 3.12.10, `KEVOS-CAD-0.16.0-x64-UNSIGNED.msi` 214,112,104 bytes. The MCP contract is exported on the
  server's own Python, 3.12 (`export_python.py` refuses another: from 3.13 Python strips docstring indentation, so
  every tool description changed; the contract had been made on 3.13 and CI failed on it).
  Phase B5 (files, pages and the account APIs, 28 Nov 2026): `src/files.ts` (uploads.py and artifacts.py on R2 and the
  object's SQLite: one-time signed upload links, PUT/POST `/mcp/uploads/<id>` streamed to R2 in 8 MiB parts (multipart),
  gzip unzipped with a bound, 32 MiB, refusals and their texts as Python's; `sw_import` (upload_id or base64, Python's
  strict base64 messages) hands the file to SOLIDWORKS as a blob; `sw_export` and every `sw_preview` picture (the
  screenshot and the engine's rendered one) stored with a signed link `/mcp/artifacts/<id>/<name>` valid an hour (the same
  signature scheme, keys and order as Python); each person 32 downloads and 128 MiB (their oldest make room), 4 open
  links; files from the computer are copied part by part, never whole in memory; at most 3 big transfers at once;
  expiry by the object's alarm at the next expiry and a daily sweep of R2 objects with no record). The person's files:
  `GET /api/files`, `DELETE /api/files/<id>` (owner only), shown on History (Files) on both servers (the Python server has
  the same API: `artifacts.list_for/remove`, `uploads.list_for/remove`). `src/app.ts`: every page of the signed-in app
  (for the owner and for a member), the product page, the docs and the 404 page, exported from the Python server
  (`contract/pages.json`, `export_pages.py`; the docs also for a plain http address), the account and admin APIs app.js
  calls (`/api/account*`, `/api/admin/people`, invites, add, password, suspend, remove (with their files), apps,
  `/api/connect/new_address`), `/download/solidworks` (and `.sha256`) and `/api/sw/download` from R2; Google sign-in is
  answered as not available. The static files are Workers static assets (`wrangler.jsonc` "assets": the Python server's
  `opensketch/static`): no Worker request, nothing wakes. `/downloads/<name>` from R2 in the Worker (`src/downloads.ts`).
  Tests: 74 vitest (18 for files, 5 measuring R2 operations per file operation, `test/r2cost.test.ts`);
  `scripts/e2e_bridge.py` side by side with the Python server: the B3/B4 checks, every file check (uploads and their
  refusals, a 30 MiB upload, an upload cut off half way, imports through the direct link and a paired computer, a 40 MiB
  export in chunks, downloads with forged, renamed, re-dated and unsigned links, the screenshot's link, a gateway
  restart with the downloads, the files list and a waiting upload kept) and every page and account API: 184 of 184
  (28 Nov 2026; transfers on the build machine: a 30 MiB upload 0.4 s, a 40 MiB export in chunks 1.6 s, its download
  0.6 s, a gateway restart 1.6 s). pytest 442 passed, 2 skipped; the History page checked in Chromium at desktop and
  phone width.
  Cost: docs/COST-OPTIMISATION.md section 11 (US$5.00 a month for the use of section 7; R2 about 5,000 Class A and
  2,000 Class B operations a month; polls write nothing to SQLite; spending limits and alerts assessed, nothing changed).
  Release checks still open: a real SOLIDWORKS with the engine on the owner's PC, and a commercial code-signing
  certificate for the installer (Smart App Control blocks the self-signed one; it is never to be turned off).

## SOLIDWORKS add-in and tools

- Shape: AI app -> `/mcp` -> `sw_` tools -> `swbridge` queue -> the add-in long-polls the server over outgoing HTTPS
  and runs each command in SOLIDWORKS. SOLIDWORKS is the master copy; the server keeps no document for it.
- `swbridge.py`: per-person key `oss_...` = HMAC(data secret, person + counter) (`key_for`, `new_key`, `resolve`);
  one session per person (a new hello replaces the old one; 409 with reason restarted / replaced / closed); routes
  `/mcp/sw/hello`, `GET /mcp/sw/next` (held 25 s), `/mcp/sw/result`, `/mcp/sw/file` (gzip bodies),
  `/mcp/sw/blob/{id}`; connected = polled in the last 70 s; a tool waits 240 s by default.
- `sw_tools.py`: features are checked by the registry and each sketch is solved by `solver/solver.js` (over-defined
  refused before sending); `_predict` rebuilds them with the kernel on SOLIDWORKS' current body (STEP) and sends
  `expect` {dv, bbox, tool_bbox, plane, range} per feature; the add-in remakes a feature flipped when SOLIDWORKS read
  the direction the other way. Reading tools run on a STEP of the body, cached per person and part by SOLIDWORKS'
  update stamp. `sw_get_guide` = SW_GUIDE + docformat.GUIDE.
- Drawings (`sw_create_drawing` in `sw_tools.py`, `solidworks/src/Addin/Drawings.cs`): a native .SLDDRW of a saved
  part or assembly from the user's default drawing template, saved next to the model. Sheet A4 to A0 (the
  template's own sheet wins; a note says so), third angle (default, AS 1100) or first angle; the standard views
  (Create3rdAngleViews2 / Create1stAngleViews2) plus an isometric in the free upper right, or named views on a grid;
  the largest preferred scale that fits (from the model's box) unless given; SOLIDWORKS' automatic view scaling is
  turned off while placing views and put back; model dimensions marked for drawing (InsertModelAnnotations3);
  title block fields as the drawing's custom properties. The result lists each view's outline and notes (views off
  the sheet, no dimensions, unsaved model). A half-made drawing is closed. sw_export takes pdf (all sheets), dwg and
  dxf (active sheet) and slddrw from a drawing; sw_preview of a drawing needs screenshot=true. The API calls were
  checked against the SOLIDWORKS 2022 interop (30.5.1). First real run (0.9.0): views placed by SOLIDWORKS fell off
  the sheet at 2:1, and a drawing sheet counted as an open sketch for NotWhileTheUserEdits (now skipped for
  drawings). 0.9.1 sets the views out itself (`ArrangeStandard`: a 25 mm gap from the front view, the group centred
  in the left two thirds above a 65 mm title band, the isometric centred to the right; notes when they do not fit),
  turns on SOLIDWORKS' automatic centre marks and centre lines, auto-arranges each view's dimensions, writes the
  general notes it is sent (`DEFAULT_NOTES`: units, do not scale, deburr, ISO 2768-m) bottom left, and replaces a
  drawing of the same name with overwrite=true. SW_GUIDE has the drafting practice (AS 1100.101/201, ISO 128,
  ISO 129-1) the AI follows: dimension sketches from datums, fewest views, preferred scales, check by screenshot and
  remake. The add-in is 0.10.0
  (`solidworks/Directory.Build.props`; bump it whenever the add-in learns a command). Its hello sends its version and
  the DLL's path; `swbridge.addin_too_old` makes sw_create_drawing, the dwg/dxf/slddrw exports and sw_status
  (`update_needed`) say which add-in is loaded and how to update, before anything is sent. `solidworks.yml` replaces
  the `addin-latest` GitHub release with every main build (private: for the owner). The update message points at
  `swbridge.addin_download()`: `OPENSKETCH_ADDIN_URL`, else this server's own package (`/api/sw/download`).
- Drawing API (0.10.0; `sw_get_drawing`, `sw_edit_drawing` in `sw_tools.py`, `solidworks/src/Addin/DrawingEdits.cs`):
  read the sheet, views (type, orientation, scale, outline in sheet mm, display, dimension count, model) and title
  block fields; change a drawing with up to 40 actions run in order (`DRAWING_ACTIONS` lists each one's keys and is
  checked on the server before anything is sent): view, projected (CreateUnfoldedViewAt3), section (a cutting line
  drawn in the view through a model point via ModelToViewTransform, or a fraction of the outline, then
  CreateSectionViewAt5), detail (a circle, then CreateDetailViewAt4), move, scale (or back to the sheet's), display,
  delete, rename, dimensions (InsertModelAnnotations3 on one view or all), arrange_dimensions, centre_marks
  (AutoInsertCenterMarks2), note (CreateText2), properties, sheet (scale, projection), bom (InsertBomTable4 with the
  first BOM template in SOLIDWORKS' file locations, then AutoBalloon5). A failing action stops the list; the result
  says which, with what was done before it. `sw_get_drawing` ran in a real SOLIDWORKS on 15 Nov 2026; `sw_edit_drawing` not yet.
- `sw_selftest.py`: stages plate / shapes / assembly in `Documents\OpenSketch\selftest` (the plate stage ends with its drawing and a PDF of it), each step ok / check /
  failed with the reason; the first thing to run on a new PC. Tests run it against SimSW, a stand-in add-in built
  on the kernel and mate solver.
- Add-in (`solidworks/`, .NET Framework 4.8 x64, SOLIDWORKS 2022 interop embedded; version in
  `Directory.Build.props`, 0.13.2: TLS 1.2 for the direct link inside SOLIDWORKS; 0.13.1: the Companion's pause and resume fix): Core (Json, Geom, SketchPlan, BridgeClient; Bridge2: Crypto (ES256 JWS, JWK),
  Wire (ids, times, 4-byte-length frames), ReplayGuard, PipeLink (the add-in's pipe client: reader thread for pings and
  cancels, one worker for commands, outbox across reconnects, at-most-once by command id), CloudLink and
  CompanionEngine (the Companion's core: signed long poll, verification, routing to a SOLIDWORKS session, spool,
  persistent outbox, heartbeats), Destructive), Addin (Entry: KEVOS CAD menu (title KEVOS CAD in Tools > Add-Ins), KevosUi CommandManager group and KEVOS CAD tab (removes the old KEVOS tab), CadosPane task pane (state, Connect/Disconnect, prompts to copy, confirmation setting, activity, links); Host:
  the direct link and the Companion link, UI-thread snapshot of documents, document events, modal-dialog check,
  Safety confirmation of destructive ops; CompanionPipe: the pipe client that checks its server is the installed
  Companion; ConnectForm; Settings in HKCU\Software\OpenSketch and HKCU\Software\KEVOS\Bridge; Log in
  %LOCALAPPDATA%\OpenSketch\SolidWorks; Commands, Files, Pick, Sketches, Features, Edits with Journal rollback,
  Assembly), App `OpenSketchSW.exe` (Install for me = per-user COM registration + the launcher macro
  `Documents\OpenSketch\OpenSketch.swb`; Remove; "Connect to the open SOLIDWORKS" from outside, direct link only).
  The COM ids are unchanged (existing registrations and the macro keep working); the add-in's title is KEVOS CAD.
- KEVOS CAD Companion (`solidworks/src/Companion`, `KEVOS.Companion.exe`, net48, compiles Core, no SOLIDWORKS reference):
  tray app, one per Windows user, starts at sign-in (HKLM Run from the MSI; per-user opt-out flag), pairing window,
  device key in CNG (TPM first, not exportable), the pipe `\\.\pipe\KEVOS.Bridge.<SID>` (first instance, user-only
  DACL, remote clients rejected, clients must be SLDWORKS.exe with the installed add-in), SOLIDWORKS detection and the
  LoadAddIn fallback, removal of old per-user OpenSketch registrations, crash restart, logs in
  %LOCALAPPDATA%\KEVOS\Bridge\logs, diagnostics, updater (gateway-signed manifest, hash, Authenticode, same publisher,
  the person asked). `--pair`, `--diagnose`, `--unpair`, `--startup on|off`, `--exit`.
- Installer (`installer/KEVOS-Bridge.wxs`, `installer/build.ps1`): WiX 5 per-machine x64 MSI "KEVOS CAD for
  SOLIDWORKS" (UpgradeCode unchanged: upgrades every earlier version in place), `KEVOS-CAD-<version>-x64.msi` plus the
  stable `KEVOS-CAD-x64.msi`; built and (with secrets) signed by the `installer` job in `solidworks.yml` on Windows;
  releases `bridge-latest` and `bridge-v<version>` (private). Public copies: the owner puts them in R2 (`kevos-cad-data`,
  `downloads/<name>`, cloudflare/mcp/README.md "Publish the installer"), served at `<service>/downloads/`. `build.ps1`'s
  `release.json` points there. `tests/test_installer.py` keeps the MSI, the add-in code and the download link in step.
  `build.ps1` signs with a store certificate by thumbprint (`-CertThumbprint`/KEVOS_SIGN_THUMBPRINT) or a `.pfx` (CI);
  `sign-development.ps1` makes or finds the development certificate, signs the three own binaries and the MSI, checks
  them, writes a report and backs up (`-Backup`); it never exports a private key. Installer backups of earlier releases
  stay in `backups/installer/` (never overwritten).
## Known limits

- The add-in has been compiled against the SOLIDWORKS 2022 interop and its link tested against a real server; it has
  not yet been run on many real SOLIDWORKS installs. Unconfirmed: SOLIDWORKS listing a per-user (HKCU) add-in at all
  (hence the macro and outside-exe routes), `.swb` macros on every install, AddDimension2 text position, obsolete
  calls kept for 2022 (FeatureFillet3, FeatureLinearPattern5, AddMate5, InsertProtrusionSwept4).
- No prediction for features that name existing SOLIDWORKS features (mirror / pattern of a tree feature). One
  SOLIDWORKS link per person. Equations are written for all configurations. Commands can arrive while SOLIDWORKS
  shows a modal dialog (only an open sketch is detected). SOLIDWORKS run as administrator ignores the per-user
  registration. Plain numbers in equations are in the document's unit.
- Large assemblies are slow to read: each read exports a STEP of the bodies that changed.
- Account admin page (`/admin`) covers people, passwords, invites and open sign-up; early access codes and Google
  sign-in setup are still API only (`/api/account/settings`, `/api/account/google`).
- On Cloudflare: a state file over 64 MiB is not copied to R2 (logged; `bridge.sqlite` grows with the command
  history); files in transit (uploads, exports, file chunks) do not survive a container stop (the idle stop counts from
  the end of the last work); a container killed without SIGTERM loses up to 2 s of changes. Not yet deployed: the
  account is on the Workers Free plan and Containers need Workers Paid (the owner's decision); the whole stack has been
  run locally only (see Current state).
- Pause and resume (15 Nov 2026): the Companion posts its status beside the held long poll (`PushStatusSoon` in
  `CompanionEngine.SetPaused`), so the gateway sees a resume within about 0.5 s. Before, it waited for the poll (up to
  25 s), the AI's commands were refused as PAUSED meanwhile, and `tests/test_bridge_e2e.py` failed about one run in
  three; the test now requires pause and resume to be seen within 5 s.
- 27 Nov 2026, the owner's PC: Windows' Application Control (Smart App Control) blocked KEVOS.Companion.exe ("An
  Application Control policy has blocked this file"; it ignores the self-signed development certificate), so the
  computer went offline, and the direct link in SOLIDWORKS failed its TLS handshake: .NET Framework inside SLDWORKS.exe
  offers only SSL 3 and TLS 1.0 unless the registry says otherwise. 0.13.2 adds TLS 1.2 itself
  (`BridgeClient.EnsureModernTls`, used by every HTTP client of the add-in and the Companion). The Companion stays
  blocked under Smart App Control until the installer has a commercial signature (docs/KEVOS-SIGNING.md).
- On the owner's PC (15 Nov 2026): 0.13.0 upgraded in place to the CI-built 0.13.1 (same device id, still paired, the
  Companion reported 0.13.1 and online).
- First run in a real SOLIDWORKS (15 Nov 2026, 23:10 to 23:45 UTC; SOLIDWORKS 2022 SP5, 30.5.0, on the owner's PC, add-in
  and Companion 0.13.1, through the Companion and the MCP from an AI app): a part (fully defined sketch, extrude, hole,
  fillets: each volume exactly as the kernel predicted), a batch rolled back after a failing step (volume back to the
  last digit), a delete not done without the person's approval, a global variable, save, a STEP export, an assembly
  (insert, concentric and coincident mates, no interference), a drawing (A3, 2:1, third angle, 4 views, 18 dimensions,
  notes, title block properties) and its PDF, a SOLIDWORKS screenshot and a command's history in `sw_command_status`;
  the owner then reported pause and resume and the add-in's reconnection after Tools > Add-Ins off and on as working
  (not watched remotely). Results and what was not tested: `docs/KEVOS-TEST-REPORT.md` section 4. Found:
  `sw_selftest` cannot finish from an AI app that ends a tool call after 60 s (Claude's did): the stage stops with the
  call, after its first step, and leaves an unsaved part; a fillet with its prediction (the body read back as STEP)
  took over 60 s; one status read took 39 s (the Companion took the command after 12 s, the add-in answered 26 s later
  with six documents open); the owner's default drawing template has no sheet format, so no title block shows.
- The release MSI is built only by CI; no MCP progress notifications
  (JSON responses), progress is in `sw_command_status`; ChatGPT and Grok connectors untested; the gateway is one
  process (SQLite, live sessions in memory).
- App sign-in (OAuth) is tested with the MCP Python SDK client; not yet with every AI app's connector.
- The `ai` extra in pyproject.toml (anthropic) is no longer used; drop it the next time the pins are regenerated.
## Next

1. Make `sw_selftest` survive an AI app's 60 s tool limit (run each stage in the background and report progress), and
   make the slow reads faster (a fillet's prediction, a status read with many documents open).
1. Finish the KEVOS checklist (`docs/KEVOS-TEST-REPORT.md` section 4): the items still marked not tested.
1. Run the self test on more real SOLIDWORKS installs and fix from the reports.
2. Tune SW_GUIDE from what the AI gets wrong on real work.
3. Early access and Google sign-in settings on the Admin page.
