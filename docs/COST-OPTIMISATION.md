# KEVOS CAD hosting cost study

Owner's brief, 27 Nov 2026: reach US$0 a month (Cloudflare Free) or US$5 a month all in (Workers Paid, no usage
charges), keeping all 31 MCP tools, the SOLIDWORKS connection, the Companion, OAuth, accounts, uploads and downloads,
exports, drawings, the website and the dashboard. This is the study only. Nothing here is built, deployed or changed in
Cloudflare. Branch `cost/kevos-free-cloudflare`.

Measurements: `cloudflare/mcp/bench/` (`kernel_bench.py`, `container_peak.py`, `solver_cpu.mjs`), run in the build
session (4 cores, Python 3.13, build123d 0.13, cadquery-ocp 8.0). Prices: Cloudflare's pricing pages read on
27 Nov 2026 (sources at the end).

## 1. Architecture comparison

| | A. Cloudflare Free | B. Workers Paid, US$5 all in | C. Today: Worker + Container | D. Hybrid: TypeScript gateway + kernel Container on demand |
| --- | --- | --- | --- | --- |
| Website, sign-in, OAuth, MCP, computers | TypeScript Worker + one Durable Object (SQLite) | the same | Python server in the Container | TypeScript Worker + one Durable Object (SQLite) |
| CAD kernel (build123d / OpenCascade) | on the SOLIDWORKS PC (KEVOS CAD Engine) | on the SOLIDWORKS PC (KEVOS CAD Engine) | in the Container | Container, started only for kernel work |
| Data | Durable Object SQLite + R2 | Durable Object SQLite + R2 | R2 copy of the data folder | Durable Object SQLite + R2 |
| Container | none | none | 1 vCPU, 3 GiB, 6 GB | 1 vCPU, 1 GiB, 4 GB, minutes a day |
| Monthly cost (section 7) | US$0, but not reliable | US$5.00 | US$6.44 to US$29.99 | US$5.05 to US$10.46 |
| Keeps every function | no (section 2) | yes | yes | yes |
| Work to get there | as B, plus weaker sign-in | large: gateway rewrite and the Windows engine | none (resize: small) | large: gateway rewrite |

## 2. Why Cloudflare Free cannot carry KEVOS CAD reliably

1. **Passwords.** The accounts' scrypt hash (N 2^14, r 8, p 1) needs 36 to 37 ms of CPU, measured in Python and in
   Cloudflare's own runtime (`wrangler dev`, `node:crypto` scryptSync, the same hash byte for byte). Workers Free allows
   10 ms of CPU per request. Every password sign-in, sign-up and Companion pairing would fail. A cheaper hash would
   weaken the existing security, which the brief rules out.
2. **Hard daily caps.** Workers Free and Durable Objects Free each stop at 100,000 requests a day, with errors, until
   00:00 UTC. One computer's long poll and heartbeat make about 4,900 requests a day, so about 15 computers, or a
   crawler burst, would take the service down for the rest of the day.
3. **No Containers on Free.** So Free also needs everything B needs: the TypeScript gateway and the kernel on the PC.
4. The account is on Workers Paid now. Going back is a billing change the brief rules out.

## 3. The 31 tools: where each runs and what it needs

Classes: **A** Workers (TypeScript, no storage); **B** Durable Objects and SQLite (state); **C** the Windows SOLIDWORKS
computer (add-in through the Companion or the direct link); **D** Python with build123d / OpenCascade; **E** a cloud
Container. Today every tool runs inside the Python server in the Container (E), because the server does everything.
"Without a Container" means architecture B.

| # | Tool | Needs | Class (target) | Can move to the PC | Runs without a Container | Consequences |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | sw_status | the computer's session, SOLIDWORKS' document list | B + C | already there | yes | none |
| 2 | sw_get_guide | static text (guide + feature format, generated from the registry) | A | not needed | yes | generated at build time |
| 3 | sw_create_document | SOLIDWORKS | C | already there | yes | none |
| 4 | sw_open_document | SOLIDWORKS | C | already there | yes | none |
| 5 | sw_save | SOLIDWORKS | C | already there | yes | none |
| 6 | sw_get_document | SOLIDWORKS | C | already there | yes | none |
| 7 | sw_add_features | feature registry checks, sketch solver (`solver.js`), prediction on SOLIDWORKS' body (kernel), SOLIDWORKS | A + C + D | prediction: yes (engine) | yes | registry checks ported to TypeScript; solver.js runs as is (0.64 ms CPU for the plate's 6 sketches); prediction runs on the PC, without uploading the STEP |
| 8 | sw_batch | as sw_add_features, rollback in SOLIDWORKS | A + C + D | prediction: yes | yes | as above |
| 9 | sw_delete_items | SOLIDWORKS, the person's confirmation | C | already there | yes | none |
| 10 | sw_undo | SOLIDWORKS | C | already there | yes | none |
| 11 | sw_set_parameter | SOLIDWORKS equations | C | already there | yes | none |
| 12 | sw_set_equation | SOLIDWORKS equations | C | already there | yes | none |
| 13 | sw_insert_component | SOLIDWORKS | C | already there | yes | none |
| 14 | sw_add_mate | SOLIDWORKS | C | already there | yes | none |
| 15 | sw_body_topology | STEP of the body from SOLIDWORKS, kernel (faces, edges, refs) | C + D | yes (engine) | yes | refs come from the same kernel code, so they stay identical |
| 16 | sw_measure_items | STEP, kernel | C + D | yes | yes | none |
| 17 | sw_inspect_design | SOLIDWORKS' own numbers | C | already there | yes | none |
| 18 | sw_preview | screenshot: SOLIDWORKS; render: STEP, kernel tessellation, numpy rasteriser | C (+ D for render) | yes | yes | the PNG goes up once (about 30 to 150 KB) |
| 19 | sw_check_interference | STEP of every part, kernel booleans | C + D | yes | yes | none |
| 20 | sw_find_mate_candidates | STEP, kernel | C + D | yes | yes | none |
| 21 | sw_create_drawing | input checks, SOLIDWORKS | A + C | already there | yes | none |
| 22 | sw_get_drawing | SOLIDWORKS | C | already there | yes | none |
| 23 | sw_edit_drawing | action checks (`DRAWING_ACTIONS`), SOLIDWORKS | A + C | already there | yes | checks ported to TypeScript |
| 24 | sw_export | SOLIDWORKS export (STEP, STL, IGES, X_T, PDF, DWG, DXF, native), a download link | C + R2 | already there | yes | the file goes to R2 instead of the Container's disk; links signed by the Worker |
| 25 | sw_import | the uploaded file, SOLIDWORKS import | R2 + C | already there | yes | uploads go to R2 |
| 26 | sw_standard_part | bd_warehouse (kernel) makes the STEP, SOLIDWORKS imports it | D + C | yes | yes | the part is made on the PC |
| 27 | sw_list_devices | paired computers, sessions | B | not needed | yes | none |
| 28 | sw_command_status | command history | B | not needed | yes | none |
| 29 | sw_cancel_command | command state, a signed cancel to the Companion | B | not needed | yes | none |
| 30 | sw_selftest | orchestration, prediction, topology, interference, SOLIDWORKS | A + B + C + D | kernel steps: yes | yes | the stage logic moves to TypeScript, kernel checks to the engine |
| 31 | request_upload | a one-time upload link | A + R2 | not needed | yes | the upload goes straight to R2 through the Worker |

Totals: 5 tools need only the gateway (2, 27, 28, 29, 31); 17 are SOLIDWORKS commands relayed by the gateway (1, 3 to
6, 9 to 14, 17, 21 to 25); 9 use the kernel (7, 8, 15, 16, 18, 19, 20, 26, 30). In two of the nine, sw_add_features
and sw_batch, the kernel is used only for the optional prediction.

Every tool that uses the kernel already needs the SOLIDWORKS computer online: it reads SOLIDWORKS' body first, or
imports into SOLIDWORKS. Moving the kernel to that computer adds no new dependency on the computer being online.

Other functions that need the gateway, not a tool: pages and dashboard, sign-in (scrypt, Google), invites, Admin,
OAuth (DCR, PKCE, refresh, revoke), pairing and signed device requests (ES256: WebCrypto), the direct link, installer
downloads (already served by the Worker from R2), the self-hosted Windows server (`windows/`, stays Python).

### Can the kernel run inside Cloudflare without a Container?

- **Python Workers (Pyodide):** no. OpenCascade (cadquery-ocp) is a native library with no WebAssembly build for
  Pyodide.
- **OpenCascade compiled to WebAssembly (opencascade.js) in a Worker:** not realistic. It would mean rewriting about
  5,000 lines of kernel code and build123d's behaviour in JavaScript, within 128 MB of memory per isolate. The kernel's
  results (predictions, refs) would drift from what the add-in and the tests expect.
- **On the SOLIDWORKS PC:** yes. The same Python kernel modules run on Windows (cadquery-ocp has Windows wheels). The
  PC already holds the master copy and is a CAD workstation.

## 4. Measured requirements of the kernel and the server

One case per fresh process. Peak resident memory, CPU seconds, and wall time at a quarter vCPU.

| Case | Peak memory | CPU | At 0.25 vCPU |
| --- | --- | --- | --- |
| Python alone | 14 MiB | 0.02 s | |
| Web server loaded (imports the kernel) | 427 MiB | 3.07 s | about 12 s |
| Kernel loaded (build123d, OpenCascade; 1.5 s import) | 419 MiB | 2.62 s | about 10 s |
| Prediction of a feature on the plate (sw_add_features) | 458 MiB | 3.03 s | about 12 s |
| STEP from SOLIDWORKS read (every reading tool) | 459 MiB | 3.23 s | about 13 s |
| Topology (sw_body_topology) | 458 MiB | 3.24 s | about 13 s |
| Measure two faces (sw_measure_items) | 458 MiB | 3.21 s | about 13 s |
| Preview 960 x 720 (sw_preview) | 471 MiB | 3.52 s | about 14 s |
| Standard part M6 x 20 (sw_standard_part) | 449 MiB | 2.97 s | about 12 s |
| Interference of 2 plates | 457 MiB | 3.32 s | about 13 s |
| Mate candidates of 2 plates | 462 MiB | 3.20 s | about 13 s |
| Heavy: 6 parts with 30 holes each, STEP in, interference, mate candidates, preview | 469 MiB | 5.67 s | about 23 s |
| Whole container: web server + 1 CAD worker process, heavy case (PSS) | 716 MiB | | |
| Whole container: CAD in the server's threads, heavy case (PSS) | 470 MiB | | |
| Supervisor (with the R2 copy loop) | 18 MiB | | |

Each CPU figure includes the kernel's import (2.6 s). Warm, a typical job needs 0.4 s of CPU and the heavy one about
3 s. The jobs themselves add only 40 to 50 MiB. The kernel's import is the memory.

Sketch solver: 0.64 ms of CPU for all six sketches of the self test's plate, worst sketch 0.26 ms. scrypt: 36 to 37 ms.

## 5. The smallest reliable Container (for C and D)

Cloudflare bills memory and disk as provisioned and CPU by active use only. So more vCPU costs nothing while idle,
but each extra GiB costs for every second the container runs.

| Memory | Verdict |
| --- | --- |
| 256 MiB | Impossible: the kernel's import alone needs 420 MiB. |
| 512 MiB | Not reliable: in-process CAD peaks at 470 MiB, plus the supervisor and node, leaving no headroom. A kernel crash would take the web server down with it. |
| 768 MiB | Not reliable with a worker process: 716 MiB + 18 MiB + node is about 95 %. |
| **1 GiB** | **Minimum reliable**: about 780 MiB at the heavy case (76 %) with one worker process. The worker's cap (`OPENSKETCH_WORKER_MAX_MB`) goes from 800 to 550 so that a grown worker is replaced before it endangers the server. |
| 1.5 GiB | The fallback if real customer assemblies grow past the cap. |

- **vCPU: keep 1, not basic's 0.25.** CPU is billed by use, so 0.25 vCPU saves nothing. At 0.25 vCPU a cold start
  needs about 25 s instead of 5 s, and the heavy job about 23 s. With AI apps that stop a tool call after 60 s, that is
  a real risk.
- **Disk: 4 GB.** The image is about 2.0 GB.
- **CAD workers: 1, not 2.** One job at a time per person; the second worker was never used for headroom.
- **No pre-warmed worker.** The owner's agent worker is warmed at start (`server.lifespan`). That costs 2.6 s of CPU
  and 420 MiB per start, but a first job needs it within seconds anyway. Keep warming it when a kernel job is expected:
  in D, the container starts only for one.

The basic instance (1 GiB, 0.25 vCPU, 4 GB) is a valid size but the wrong CPU choice, for the reasons above. The
recommended custom size is 1 vCPU, 1 GiB, 4 GB (`durable_object` policy, which allows custom sizes).

## 6. What wakes the Container today, and what stops it

- **Found on staging, 27 Nov 2026:** kevos.com was attached in the dashboard as a Custom Domain of
  `kevos-cad-staging`. Its crawler and visitor traffic (old site addresses, `/setup`) counts as work, so the staging
  container never went idle. Any public page view starts a 3 GiB container today. Serving the public pages and 404s
  from the Worker (static assets) removes that for C as well.
- The computers' polls and heartbeats do not wake it (the gate), and the app pages poll only while used
  (`static/ui/poll.js`).
- The idle stop works on Cloudflare (14:26, 15:41 and 21:46 UTC). 20 minutes in production; 5 to 10 is enough once
  public pages no longer wake it.
- R2 writes: `persist.py` copies changed files every 2 s while running: a few thousand PUTs a month, inside R2's
  1 million free.

## 7. Monthly cost

Cloudflare's prices (USD):

| | Included in Workers Paid (US$5 a month) | Beyond |
| --- | --- | --- |
| Worker requests / CPU | 10 million / 30 million ms | US$0.30 per million / US$0.02 per million ms |
| Durable Object requests | 1 million | US$0.15 per million |
| Durable Object duration (128 MB, wall time while not hibernating) | 400,000 GB-s | US$12.50 per million GB-s |
| Durable Object SQLite | 25 billion rows read, 50 million written, 5 GB | US$0.001 per million rows read, US$1.00 per million written, US$0.20 per GB-month |
| Container memory | 25 GiB-hours | US$0.0000025 per GiB-s (US$0.009 per GiB-hour) |
| Container CPU (active use) | 375 vCPU-minutes | US$0.000020 per vCPU-s (US$0.072 per vCPU-hour) |
| Container disk | 200 GB-hours | US$0.00000007 per GB-s |
| Container egress, Oceania | 500 GB | US$0.05 per GB |
| R2 (also on Free) | 10 GB-month, 1 million Class A, 10 million Class B, free egress | US$0.015 per GB-month, US$4.50 / US$0.36 per million |
| Workers Logs | 20 million events | US$0.60 per million (Cloudflare Observability pricing from 1 Dec 2026: check again) |

Assumptions:

- 30-day month.
- While the Container runs, 10 % of a vCPU is busy. At 20 % add the difference shown in the previous estimate,
  docs/PRODUCTION-DEPLOYMENT.md.
- Five computers polling all day.
- 3,000 tool calls a month.
- Staging stopped when not testing: it shares the same included use.
- AUD at 1.55 to the USD, plus 10 % GST. The exchange rate is an assumption: check it on the day. A GST-registered
  business that gives Cloudflare its ABN may not be charged GST.

"Running" means the Container runs that many hours a day. For B it means the person works with KEVOS CAD that long:
there is no Container to run.

| Option | Free | Workers Paid only | 2 h a day | 4 h a day | 8 h a day | Always running |
| --- | --- | --- | --- | --- | --- | --- |
| A. Free | US$0 (not reliable, section 2) | | | | | |
| B. Workers Paid, no Container | | **US$5.00** | US$5.00 | US$5.00 | US$5.00 | US$5.00 |
| C. Today (3 GiB, 6 GB) | | | US$6.44 | US$8.56 | US$12.85 | US$29.99 |
| C1. Today, resized (1 GiB, 4 GB, 1 worker) | | | US$5.33 | US$6.34 | US$8.40 | US$16.66 |
| D. Hybrid (kernel Container about half the working time) | | | US$5.05 | US$5.33 | US$6.34 | US$10.46 |

Of each figure, US$5.00 is the Workers Paid subscription. The rest is Container usage beyond the included allowance:

| | 2 h | 4 h | 8 h | Always |
| --- | --- | --- | --- | --- |
| C: memory / CPU / disk | 1.40 / 0 / 0.04 | 3.02 / 0.41 / 0.13 | 6.26 / 1.28 / 0.31 | 19.22 / 4.73 / 1.04 |
| C1: memory / CPU / disk | 0.32 / 0 / 0.01 | 0.86 / 0.41 / 0.07 | 1.94 / 1.28 / 0.19 | 6.26 / 4.73 / 0.68 |

In AUD with GST: US$5.00 = AUD 8.53; 5.05 = 8.61; 5.33 = 9.09; 6.34 = 10.81; 6.44 = 10.98; 8.40 = 14.32;
8.56 = 14.60; 10.46 = 17.83; 12.85 = 21.91; 16.66 = 28.40; 29.99 = 51.13.

### Is US$5 all in really achievable? Yes, with B, under these conditions

B's usage for five computers and 3,000 tool calls a month, against the included allowance:

| | Use | Included |
| --- | --- | --- |
| Worker requests | about 755,000 (polls 518,000, heartbeats 216,000, MCP and pages) | 10 million |
| Worker CPU | about 1 ms each | 30 million ms |
| Durable Object requests | about 755,000 | 1 million |
| Durable Object duration | at most 324,000 GB-s | 400,000 |
| SQLite | far below | |
| R2 | far below | |
| Logs | far below | |

The conditions:

1. **One Durable Object holds every computer's session and the long polls.** An object is billed for wall time,
   shared by all its requests, so one always-awake object costs at most 128 MB x 30 days = 324,000 GB-s, inside the
   400,000 included, however busy it is. One object per person would cost about US$3 to US$4 a month for every person
   beyond the first. If the fleet grows, the Companion moves to hibernating WebSockets instead: no duration while idle, and
   incoming messages count at 20 to 1.
2. **Up to about six computers fit the included Durable Object requests.** Beyond that, each computer adds about
   US$0.02 a month (150,000 requests). 50 computers cost about US$1 a month more.
3. **The Durable Object writes to SQLite on change, never on each poll.**
4. **Spending limits** for Workers and Durable Objects (Cloudflare's spend management) make US$5 a ceiling, not just
   an estimate. They block requests beyond it, so they are set a little above it.
5. **Staging stays off when no test runs.** Its Container would use the same included allowance.

## 8. Recommendation

**Target: B, Workers Paid at US$5 all in, without a Container.** It is the only option that is both US$5 and
predictable. It keeps every function, and it makes the kernel tools faster: SOLIDWORKS' STEP no longer travels to the
cloud, and the workstation's CPU is faster than a shared cloud vCPU.

The way there, each step separately approved and tested on staging:

0. **Now (small; on the migration branch, only with approval):**
   - Resize to 1 vCPU, 1 GiB, 4 GB with one worker (C1).
   - Serve the public pages and 404s from the Worker, so crawlers never start the Container.
   - Lower the idle time to 10 minutes.
   - Fix the replacement of an outdated container. It is decided in the constructor today and must also be decided at
     start: on 27 Nov 2026 the redeployed staging kept the 2d0e88b server.
   - Result: always-on falls from about US$30 to US$17, and a working day of 4 hours costs about US$6.34.
1. **The KEVOS CAD Engine on Windows.** The Companion starts it locally. The server sends the kernel work to the
   computer when the engine is present, else does it itself as today. It works with today's Python server, so it can
   ship and be proven before anything else moves.
2. **The TypeScript gateway:**
   - Worker, one Durable Object with SQLite, R2 and static assets.
   - It is checked against the Python server's own test suite (most of it talks HTTP) and against the same tool schemas.
   - Then the Container is removed.
   - Production starts on it, or moves to it with a one-time import of the data folder into SQLite.
3. **Optional:** hibernating WebSockets for the Companion, once there are more than about six computers.

Production now: production is not live yet. It can launch on C1 and move to B later, with an import of the accounts,
tested on staging. Or it can wait for B and then needs no data move at all. That is the owner's choice.

## 9. Code changes B needs

| Part | Change |
| --- | --- |
| `cloudflare/mcp` | gateway modules: accounts and sessions (scrypt through `node:crypto`, the same hashes), invites, Google sign-in, Admin APIs; the OAuth server (port of `mcpauth.py`: DCR, client metadata documents, PKCE S256, refresh rotation, revoke); MCP Streamable HTTP with the 31 tools, schemas generated from today's Python tools so they stay identical, keep-alive comments every 15 s; computers (`devicebridge.py`: pairing, ES256 JWS by WebCrypto, command key, signed commands and cancels, history in SQLite, long polls in the Durable Object); the direct link (`swbridge.py`); uploads and exports in R2 with expiry and signed links; feature and drawing-action checks (port, or a schema generated from the registry); `solver.js` imported as is; the guide generated at build time |
| Pages | the public pages, app shell and design system as static assets; the app's data from the same JSON APIs; the CSP and the `/cad`-style prefix logic no longer needed |
| Windows | `KEVOS CAD Engine`: embedded Python 3.12 with the pinned kernel packages and the `opensketch` kernel modules, one entry point that reads JSON lines on standard input and runs only an allow-list of named functions (predict, topology, measure, preview, interference, mate candidates, standard part); the Companion starts it on the first kernel job and stops it after 15 idle minutes; it gets STEP from the add-in over the existing pipe; no network port |
| Bridge protocol | `docs/BRIDGE-PROTOCOL.md` first: commands `kernel.*` (signed like every command), the engine's version in hello; then `tests/bridge_fakes.py` and BridgeProbe |
| Installer | the engine in the MSI (about 120 to 150 MB more), every binary signed |
| Kept | the Python server for the self-hosted Windows server (`windows/`), the kernel, the add-in |

## 10. Risks and testing

| Risk | How it is met |
| --- | --- |
| The TypeScript gateway behaves differently from the Python server (OAuth, pairing, errors) | Run the existing pytest suite against both over HTTP; compare tool schemas and recorded answers; staging with `scripts/e2e.py` (extended) before production |
| Two implementations of the gateway (cloud TypeScript, self-hosted Python) drift apart | One contract suite for both; or retire self-hosting later (the owner's decision) |
| The engine on Windows: packaging, and Smart App Control blocking unsigned DLLs | Commercial signing of every file (already needed for the Companion, docs/KEVOS-SIGNING.md); test on a clean Windows with Smart App Control on |
| Older Companions without the engine | the kernel tools say which version is needed and how to update, as `addin_too_old` does today; the cloud kernel stays until every computer is updated (D as a bridge) |
| One Durable Object is a single point and single-threaded | ample for hundreds of computers; its SQLite has point-in-time recovery; sharding by person later costs duration (section 7) unless WebSockets hibernate |
| The PC's memory | about 450 MiB only while the engine runs; it stops after 15 idle minutes |
| Customer data | B starts from a fresh store, or a one-time import tested on staging; R2 and SQLite backups before every move; nothing is deleted until the owner says so |
| Prices change (Workers Logs from 1 Dec 2026) | spending limits; a monthly look at the billing usage page |

Testing at each step: unit tests, the contract suite, a staging deploy with its end-to-end test, the KEVOS checklist
in a real SOLIDWORKS (docs/KEVOS-TEST-REPORT.md), then a week of staging's billing usage before production.

## 11. Verified with B5 (28 Nov 2026)

What B5 added to the gateway (files in R2, the pages, the account APIs) and what was checked against the US$5 target.
Measured in code and tests on the branch `cost/kevos-free-cloudflare`; nothing is deployed, so no bill shows it yet.

**The Durable Object.** Still one object (`Gateway`, "main"), awake while computers poll, so its duration stays at most
128 MB x 30 days = 324,000 GB-s, inside the 400,000 included. Uploads and downloads stream through that same object
(in 8 MiB parts), so they add requests, not duration. Condition 3 of section 7 holds: a long poll or a heartbeat writes
nothing to SQLite (`src/bridge/devices.ts`: the last-seen time is written on hello only; one-time proof ids are kept in
memory). A file adds a few rows (one record per upload or download, removed when it expires).

**Pages.** The style sheets, scripts, fonts and icons are Workers static assets (`wrangler.jsonc` "assets"): Cloudflare
serves them without running the Worker, so they are not billed as requests and never wake the object. A page view is one
Worker request and one object request; the app pages poll only while visible and used (`static/ui/poll.js`).

**R2, measured per operation** (`cloudflare/gateway/test/r2cost.test.ts`, the real R2 code with a counting bucket):

| Operation | Class A (writes, lists) | Class B (reads) |
| --- | --- | --- |
| An upload up to 8 MiB, then its import | 1 | 1 |
| An upload of 30 MiB (multipart, four 8 MiB parts), then its import | 6 | 1 |
| A download of 40 MiB, stored and fetched once | 7 | 1 |
| A picture (sw_preview, about 200 KB) | 1 | 0 |
| A file from the computer, per 32 MiB chunk (B3: put and count the parts), then put together | 2, plus 1 | 2 |
| The daily sweep of leftovers | 1 per 1,000 objects | 0 |
| Expiry (every file is removed after 10 minutes to an hour) | deletes are free | |

For the month of section 7 (3,000 tool calls), with a generous mix of 300 exports, 300 pictures and 100 uploads: about
5,000 Class A and 2,000 Class B operations, against 1 million and 10 million included. Every file is removed within an
hour (downloads), 30 minutes (uploads) or 10 minutes (files from the computer), and each person holds at most 128 MiB,
so storage stays far below the 10 GB-month included; the whole store is capped at 4 GiB. Egress from R2 is free.

**Result.** B with files, pages and the account APIs stays at **US$5.00 a month** (Workers Paid alone; US$5.50 with
GST, about AUD 8.53 at 1.55) for the use in section 7: every line of the table in section 7 is unchanged or far below its
allowance. Beyond about six computers, each adds about US$0.02 a month in object requests.

**Not verified yet.** The real bill: the account's billing usage and spend policies could not be read from here (HTTP
403: the connection has no billing permission). The figures above are Cloudflare's published prices applied to measured
operation counts, not an invoice. And while kevos.com is attached to the staging Worker (since 28 Nov 2026), staging's
Container runs whenever someone works on kevos.com: after the included 25 GiB-hours of memory and 375 vCPU-minutes
(about six to eight hours of the 3 GiB instance a month), about US$0.10 an hour it runs. B has no Container; the staging
Container is removed only after B5 passes and the owner approves the cutover.

### Spending limits and alerts (assessment, 28 Nov 2026, read only)

- **Alert in place:** the notification "Billing Budget Alert" (type billing_budget_alert, email), on since 21 Aug 2026,
  at a total spend of US$0.01. It warns of any charge, including the US$5 subscription itself each month.
- **Spending limits:** not readable from here (403). Cloudflare's spending limits for Workers and Durable Objects (since
  13 Nov 2026) block usage when the limit is reached; stored data and the subscription do not count. A limit that is hit
  stops KEVOS CAD (MCP calls and the computers' polls are refused), so it needs headroom.
- **Recommended, for the owner to set in the dashboard** (Billing, then Spending limits and Notifications):
  1. A Workers and Durable Objects spending limit of US$5 above the subscription: never reached by B's expected use
     (section 7), but it stops a runaway loop or an attack from costing more than a coffee.
  2. Two more budget alerts, at US$6 and US$10 a month, so the alert that matters is not lost among the monthly US$0.01 one.
  3. Until the cutover: stop staging when no test runs (detach kevos.com, or the Worker's CAD_PAUSED) so its Container
     stays inside the included hours.
  None of these was changed from here.

## Sources

- https://developers.cloudflare.com/containers/platform/pricing/ (memory and disk provisioned, CPU by active use; egress)
- https://developers.cloudflare.com/durable-objects/platform/pricing/ (SQLite storage, duration and hibernation; the
  compute table's figures, requests and GB-s, were not returned by the documentation search in the build session:
  check them on the page before deciding)
- https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/ (eviction, pending operations)
- https://developers.cloudflare.com/workers/platform/limits/ (Free: 100,000 requests a day, 10 ms CPU)
- https://developers.cloudflare.com/workers/platform/pricing/ (Workers, Workers Logs)
- https://developers.cloudflare.com/r2/pricing/
