// The Container's size (src/sizing.ts) against Cloudflare's limits and the measured CAD workload, and the two Wrangler
// configurations (one per scheduling policy) against it.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CAD_LANES, checkSize, IMAGE_MB, INSTANCE, LIMITS, SERVER_MB, WORKER_MAX_MB } from '../src/sizing';
import { serverEnv } from '../src/settings';

/** Wrangler's JSONC: comments and trailing commas removed (strings kept). */
function jsonc(path: string): any {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8');
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1); i = j; continue;
    }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (ch === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2) + 1; continue; }
    out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

describe('Container size', () => {
  it('is 1 vCPU, 3 GiB and 6 GB with two CAD workers', () => {
    expect(INSTANCE).toEqual({ vcpu: 1, memoryMib: 3072, diskMb: 6144 });
    expect(CAD_LANES).toBe(2);
  });

  it('fits Cloudflare\'s limits for a custom instance under both scheduling policies', () => {
    expect(checkSize(INSTANCE)).toEqual([]);
    expect(INSTANCE.vcpu).toBeGreaterThanOrEqual(1);  // the default policy's minimum
    expect(INSTANCE.memoryMib / INSTANCE.vcpu).toBeGreaterThanOrEqual(LIMITS.defaultPolicyMinMemoryPerVcpu);
  });

  it('holds the worst case of the measured workload with room to spare', () => {
    const worst = SERVER_MB + CAD_LANES * WORKER_MAX_MB;
    expect(worst).toBe(2250);
    expect(worst).toBeLessThanOrEqual(INSTANCE.memoryMib * 0.9);
    expect(INSTANCE.diskMb - IMAGE_MB).toBeGreaterThanOrEqual(1024);
  });

  it('refuses sizes that would not work', () => {
    expect(checkSize({ vcpu: 1, memoryMib: 2048, diskMb: 6144 }).join()).toMatch(/worst case/);  // three lanes' old size
    expect(checkSize(INSTANCE, 3).join()).toMatch(/worst case/);  // a third worker would not fit 3 GiB
    expect(checkSize({ vcpu: 1, memoryMib: 3072, diskMb: 2000 }).join()).toMatch(/image/);
    expect(checkSize({ vcpu: 8, memoryMib: 3072, diskMb: 6144 }).join()).toMatch(/maximum/);
    expect(checkSize({ vcpu: 1, memoryMib: 16 * 1024, diskMb: 6144 }).join()).toMatch(/maximum/);
    expect(checkSize({ vcpu: 1 / 32, memoryMib: 3072, diskMb: 6144 }).join()).toMatch(/minimum/);
    expect(checkSize({ vcpu: 1, memoryMib: 3072.5, diskMb: 6144 }).join()).toMatch(/whole/);
    expect(checkSize(INSTANCE, 0).join()).toMatch(/at least one/);
  });

  it('gives the server the same number of CAD workers and the same worker limit', () => {
    const env = serverEnv({});
    expect(env.OPENSKETCH_CAD_LANES).toBe(String(CAD_LANES));
    expect(env.OPENSKETCH_WORKER_MAX_MB).toBe(String(WORKER_MAX_MB));
  });
});

describe('Wrangler configuration', () => {
  const main = jsonc('../wrangler.jsonc');
  const legacy = jsonc('../wrangler.default-policy.jsonc');

  it('the Worker is kevos-cad at kevos.com, one CadHost on the durable_object policy', () => {
    expect(main.name).toBe('kevos-cad');
    expect(main.workers_dev).toBe(true);
    expect(main.containers).toHaveLength(1);
    const c = main.containers[0];
    expect(c.class_name).toBe('CadHost');
    expect(c.scheduling_policy).toBe('durable_object');
    expect(c.images.server.dockerfile).toBe('../../Dockerfile');
    // the size is set by the host in code (ctx.container.start), not here
    expect(c.instance_type).toBeUndefined();
    expect(main.durable_objects.bindings).toEqual([{ name: 'CAD', class_name: 'CadHost' }]);
    expect(main.migrations[0].new_sqlite_classes).toEqual(['CadHost']);
    expect(main.r2_buckets.map((b: { binding: string; bucket_name: string }) => [b.binding, b.bucket_name]))
      .toEqual([['DATA', 'kevos-cad-data']]);
  });

  it('the fallback on the default policy has the same size and one instance', () => {
    expect(legacy.name).toBe('kevos-cad');
    const c = legacy.containers[0];
    expect(c.class_name).toBe('CadServer');
    expect(c.scheduling_policy ?? 'default').toBe('default');
    expect(c.instance_type).toEqual({ vcpu: INSTANCE.vcpu, memory_mib: INSTANCE.memoryMib, disk_mb: INSTANCE.diskMb });
    expect(c.max_instances).toBe(1);
    expect(legacy.durable_objects.bindings).toEqual([{ name: 'CAD', class_name: 'CadServer' }]);
  });

  it('both keep the server asleep after 20 idle minutes and name no other product', () => {
    for (const cfg of [main, legacy]) {
      expect(cfg.vars.CAD_IDLE_MINUTES).toBe('20');
      expect(JSON.stringify(cfg)).not.toMatch(/bizomat|cados|\bjogin|\bmsp\b/i);
    }
  });

  it('both serve KEVOS CAD at kevos.com only and touch no other host of the zone (subdomains redirect at the edge)', () => {
    for (const cfg of [main, legacy]) {
      expect(cfg.routes).toEqual([{ pattern: 'kevos.com', custom_domain: true }]);
      expect(cfg.vars.OPENSKETCH_PUBLIC_URL).toBe('https://kevos.com');
      expect(cfg.vars.OPENSKETCH_MCP_URL).toBe('https://kevos.com/mcp');
      expect(cfg.vars.OPENSKETCH_REDIRECT_HOSTS.split(',')).toEqual(['www.kevos.com', 'kevos-cad.kevinjogincom.workers.dev']);
      expect(cfg.r2_buckets).toEqual([{ binding: 'DATA', bucket_name: 'kevos-cad-data' }]);
    }
  });
});

describe('Staging configuration (wrangler.staging.jsonc)', () => {
  const main = jsonc('../wrangler.jsonc');
  const staging = jsonc('../wrangler.staging.jsonc');
  const STAGING_URL = 'https://kevos-cad-staging.kevinjogincom.workers.dev';

  it('is its own Worker and bucket; it answers as kevos.com (the owner attached it) and keeps workers.dev as an alias', () => {
    expect(staging.name).toBe('kevos-cad-staging');
    expect(staging.workers_dev).toBe(true);
    // a deploy never attaches, moves or detaches a domain: kevos.com is attached by the owner in the dashboard
    expect(staging.routes).toEqual([]);
    expect(staging.r2_buckets).toEqual([{ binding: 'DATA', bucket_name: 'kevos-cad-staging-data' }]);
    expect(staging.vars.CAD_WORKER_NAME).toBe('kevos-cad-staging');
    expect(staging.vars.OPENSKETCH_PUBLIC_URL).toBe('https://kevos.com');
    expect(staging.vars.OPENSKETCH_MCP_URL).toBe('https://kevos.com/mcp');
    expect(staging.vars.KEVOS_DOWNLOADS_URL).toBe('https://kevos.com/downloads');
    expect(staging.vars.OPENSKETCH_ALIAS_HOSTS).toBe(new URL(STAGING_URL).host);
  });

  it('never names the production bucket or any other product, and holds no secret', () => {
    const { OPENSKETCH_PUBLIC_URL, OPENSKETCH_MCP_URL, KEVOS_DOWNLOADS_URL, ...rest } = staging.vars;
    const text = JSON.stringify({ ...staging, vars: rest });
    // kevos.com only as its own address (the three settings above), never as a route, zone or bucket
    expect(text).not.toMatch(/"kevos-cad-data"|kevos\.com|bizomat|cados|\bjogin|\bmsp\b/i);
    expect(staging.vars.OPENSKETCH_REDIRECT_HOSTS).toBeUndefined();
    for (const k of ['SETUP_KEY', 'OPENSKETCH_PASSWORD', 'OPENSKETCH_MCP_TOKEN', 'GOOGLE_CLIENT_SECRET', 'CAD_PAUSED'])
      expect(staging.vars[k]).toBeUndefined();
  });

  it('stops its idle server after five minutes', () => {
    expect(staging.vars.CAD_IDLE_MINUTES).toBe('5');
  });

  it('runs exactly what production runs: the same host, policy, image and migration', () => {
    expect(staging.main).toBe(main.main);
    expect(staging.compatibility_date).toBe(main.compatibility_date);
    expect(staging.compatibility_flags).toEqual(main.compatibility_flags);
    expect(staging.containers).toEqual(main.containers);
    expect(staging.durable_objects).toEqual(main.durable_objects);
    expect(staging.migrations).toEqual(main.migrations);
  });

  it('production names no staging resource', () => {
    expect(JSON.stringify(main)).not.toMatch(/staging/);
  });
});
