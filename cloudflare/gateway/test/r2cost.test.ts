// R2 operations per file operation, measured on the real R2 code path (r2Store) with a counting bucket: the numbers
// in docs/COST-OPTIMISATION.md section 9. Class A: put, multipart create/part/complete, list. Class B: get, head.
// Deletes are free.
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db';
import { Files, r2Store, MAX_IMPORT_BYTES } from '../src/files';
import { memorySql } from './db.test';

function countingBucket() {
  const objects = new Map<string, Uint8Array>();
  const n = { classA: 0, classB: 0, deletes: 0, bytesStored: 0 };
  const bucket = {
    async put(k: string, v: Uint8Array) { n.classA++; objects.set(k, new Uint8Array(v)); },
    async get(k: string) {
      n.classB++;
      const v = objects.get(k);
      if (!v) return null;
      return { size: v.length, body: new Response(v).body, async arrayBuffer() { return v.buffer.slice(v.byteOffset, v.byteOffset + v.length); } };
    },
    async head(k: string) { n.classB++; return objects.has(k) ? {} : null; },
    async delete(k: string | string[]) { for (const x of [k].flat()) { n.deletes++; objects.delete(x); } },
    async list(o: { prefix: string }) { n.classA++; return { objects: [...objects.keys()].filter((k) => k.startsWith(o.prefix)).map((key) => ({ key, size: objects.get(key)!.length })), truncated: false }; },
    async createMultipartUpload(k: string) {
      n.classA++;
      const parts: Uint8Array[] = [];
      return {
        async uploadPart(i: number, d: Uint8Array) { n.classA++; parts[i - 1] = new Uint8Array(d); return { partNumber: i, etag: String(i) }; },
        async complete() { n.classA++; objects.set(k, Buffer.concat(parts)); },
        async abort() {},
      };
    },
  };
  return { bucket: bucket as unknown as R2Bucket, n, objects };
}

const BASE = 'https://gw.test';

async function measure(what: (f: Files) => Promise<void>) {
  const db = memorySql();
  migrate(db);
  const c = countingBucket();
  const files = new Files(db, r2Store(c.bucket), (l) => Buffer.from(l), () => 't');
  await what(files);
  return c.n;
}

const put = (files: Files, link: Record<string, unknown>, data: Uint8Array) => {
  const u = new URL(link.upload_url as string);
  return files.receive(link.upload_id as string, u.searchParams, new Request(u, { method: 'PUT', body: data }));
};
const src = (b: Uint8Array) => ({ size: b.length, async *chunks() { yield b; } });
const rec = { id: 'solidworks', version: 0, name: 'S' };

describe('R2 operations per file operation (the cost)', () => {
  it('an upload of 1 MiB and its import: 1 put, 1 get', async () => {
    const n = await measure(async (f) => {
      const l = await f.createUpload('u', 'a.step', MAX_IMPORT_BYTES, null, BASE);
      await put(f, l, new Uint8Array(2 ** 20));
      await f.take(l.upload_id as string, 'u');
      await f.markImported(l.upload_id as string, 'solidworks');
    });
    expect(n).toMatchObject({ classA: 1, classB: 1 });
  });

  it('an upload of 30 MiB: one multipart upload of four 8 MiB parts (6 class A), then 1 get', async () => {
    const n = await measure(async (f) => {
      const l = await f.createUpload('u', 'a.step', MAX_IMPORT_BYTES, null, BASE);
      expect((await put(f, l, new Uint8Array(30 * 2 ** 20)))[0]).toBe(201);
      await f.take(l.upload_id as string, 'u');
    });
    expect(n).toMatchObject({ classA: 1 + 4 + 1, classB: 1 });
  });

  it('a download of 40 MiB stored and fetched once: 7 class A, 1 class B', async () => {
    const n = await measure(async (f) => {
      const info = await f.publish('u', rec, src(new Uint8Array(40 * 2 ** 20)), 'x_t', 'Box', BASE);
      const u = new URL(info.download_url as string);
      const [, , , id, name] = u.pathname.split('/');
      const o = await f.open(id, name, u.searchParams.get('expires')!, u.searchParams.get('signature')!);
      await o!.body.cancel();
    });
    expect(n).toMatchObject({ classA: 1 + 5 + 1, classB: 1 });
  });

  it('a picture (sw_preview) of 200 KB: 1 put', async () => {
    const n = await measure(async (f) => { await f.publish('u', rec, src(new Uint8Array(200_000)), 'png', 'shot', BASE); });
    expect(n).toMatchObject({ classA: 1, classB: 0 });
  });

  it('the daily sweep of leftovers: 1 list per 1000 objects; expiry removes for free', async () => {
    const n = await measure(async (f) => { await f.sweepLeftovers(); await f.sweep(Date.now() / 1000 + 10 ** 6); });
    expect(n).toMatchObject({ classA: 1, classB: 0 });
  });
});
