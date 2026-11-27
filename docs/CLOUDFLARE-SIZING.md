# Container size on Cloudflare

Measured on 27 Nov 2026 in the build session. Source of truth in code: `cloudflare/mcp/src/sizing.ts` (checked by
`cloudflare/mcp/test/sizing.test.ts`).

## The size

| | Value | Why |
| --- | --- | --- |
| vCPU | 1 | CAD work is one job at a time per person. Two jobs on 1 vCPU took about 24 s each. |
| Memory | 3072 MiB | Worst case is 650 MiB for the server plus 2 x 800 MiB for the workers = 2,250 MiB, which is 73 % of 3,072 MiB. |
| Disk | 6144 MB | The image is about 2.0 GB. The rest holds the data folder and files in transit (uploads, exports). |
| CAD workers | 2 (`OPENSKETCH_CAD_LANES`) | A third worker would not fit 3 GiB in the worst case. |
| Worker limit | 800 MB (`OPENSKETCH_WORKER_MAX_MB`) | A worker bigger than this is replaced after its call. |

The Worker passes both settings to the server (`settings.ts` `serverEnv`).

## Cloudflare's limits for a custom instance

| | Minimum | Maximum |
| --- | --- | --- |
| vCPU | 1/16 (`durable_object` policy), 1 (`default` policy) | 4 |
| Memory | 256 MiB; the `default` policy needs 3 GiB per vCPU | 12 GiB |
| Disk | 2 GB | 20 GB |

1 vCPU with 3 GiB and 6 GB fits under both policies.

## Measurements

Each was run in Docker on the server image, limited with `--memory=3072m --cpus=1` and `OPENSKETCH_CAD_LANES=2`.

| Case | Peak |
| --- | --- |
| Server at rest, one CAD worker warmed | about 575 MiB |
| One CAD worker, a typical part (boolean, fillets, chamfer, STEP round trip, tessellation) | about 415 MB |
| Two heavy jobs at once (a six-part assembly, 30 holes per part, fillets, chamfers, STEP round trip, fine tessellation) | about 530 MB per worker; whole container 1,149 MiB (37 %); no OOM kill |

The earlier size (standard-2: 1 vCPU, 6 GiB, 12 GB, three workers) cost twice as much in memory for headroom that was
never used.

## Changing it

Change `INSTANCE` and `CAD_LANES` in `sizing.ts`, run `npm run check`, and measure again with the heaviest job you
expect. On the `default` policy, `wrangler.default-policy.jsonc` `instance_type` must match. The test checks this.
