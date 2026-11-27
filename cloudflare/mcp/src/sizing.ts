// The Container's size and the CAD server's memory budget, in one place (Worker config, host and tests read them).
//
// Measured on 27 Nov 2026 with the server image (docs/CLOUDFLARE-SIZING.md): the server at rest with one CAD worker
// warmed about 575 MiB; one CAD worker doing a typical part (boolean, fillets, chamfer, STEP round trip, tessellation)
// about 415 MB at its peak; two heavy jobs at once (a six-part assembly, 30 holes per part, fillets, chamfers, STEP
// round trip, fine tessellation) about 530 MB each and the whole container 1,149 MiB of 3,072 MiB (37 %), no OOM kill,
// with --cpus=1 and two lanes. A worker above OPENSKETCH_WORKER_MAX_MB (800) is replaced after its call, and at most
// OPENSKETCH_CAD_LANES workers live at once, so the worst case is SERVER_MB + CAD_LANES * WORKER_MAX_MB.

/** The instance: 1 vCPU, 3 GiB, 6 GB of disk (the image is about 2 GB). */
export const INSTANCE = { vcpu: 1, memoryMib: 3072, diskMb: 6144 } as const;
/** CAD worker processes alive at once (opensketch/cadworker.py MAX_LANES). */
export const CAD_LANES = 2;
/** A CAD worker bigger than this is replaced after its call (opensketch/cadworker.py WORKER_MAX_MB). */
export const WORKER_MAX_MB = 800;
/** The server process and its overhead, measured at rest with headroom. */
export const SERVER_MB = 650;
/** The image, measured (the instance's disk must hold it, the data folder and files in transit). */
export const IMAGE_MB = 2100;

/** Cloudflare's limits for a custom instance (containers/platform/limits, 27 Nov 2026). */
export const LIMITS = {
  // durable_object scheduling policy
  min: { vcpu: 1 / 16, memoryMib: 256, diskMb: 2000 },
  // a custom instance may not exceed standard-4
  max: { vcpu: 4, memoryMib: 12 * 1024, diskMb: 20_000 },
  // the deprecated default policy also needs at least 1 vCPU and 3 GiB per vCPU
  defaultPolicyMinMemoryPerVcpu: 3072,
};

/** What is wrong with a size, or [] when it fits the limits and the measured workload. */
export function checkSize(i: { vcpu: number; memoryMib: number; diskMb: number }, lanes = CAD_LANES): string[] {
  const out: string[] = [];
  for (const k of ['vcpu', 'memoryMib', 'diskMb'] as const) {
    if (!(i[k] >= LIMITS.min[k])) out.push(`${k} below Cloudflare's minimum ${LIMITS.min[k]}`);
    if (!(i[k] <= LIMITS.max[k])) out.push(`${k} above Cloudflare's maximum ${LIMITS.max[k]}`);
  }
  if (!Number.isInteger(i.memoryMib) || !Number.isInteger(i.diskMb)) out.push('memory and disk must be whole numbers');
  const worst = SERVER_MB + lanes * WORKER_MAX_MB;
  if (worst > i.memoryMib * 0.9) out.push(`worst case ${worst} MiB leaves less than 10 % of ${i.memoryMib} MiB free`);
  if (IMAGE_MB + 1024 > i.diskMb) out.push(`disk ${i.diskMb} MB leaves less than 1 GB beside the ${IMAGE_MB} MB image`);
  if (lanes < 1) out.push('at least one CAD worker');
  return out;
}
