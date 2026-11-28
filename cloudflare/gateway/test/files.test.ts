// Files in and out (src/files.ts): upload links and their checks, the upload body (gzip, caps, interruptions), take
// and import, downloads with their signed links, each person's share, removal and expiry, and the file tools.
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db';
import { b64decodeStrict, checkFilename, Files, memoryStore, stemOf, UploadError, ArtifactError, MAX_IMPORT_BYTES, PERSON_FILES } from '../src/files';
import { handleMcp } from '../src/mcp/protocol';
import { makeTools, type CallOutcome, type Services } from '../src/tools';
import { memorySql } from './db.test';

const BASE = 'https://gw.test';
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function setup() {
  const db = memorySql();
  migrate(db);
  const store = memoryStore();
  const wakes: number[] = [];
  const files = new Files(db, store, (l) => Buffer.from('secret-' + l), () => 'mcp-token', (t) => wakes.push(t));
  return { db, store, files, wakes };
}

const put = (url: string, body: BodyInit | null, headers: Record<string, string> = {}) => {
  const u = new URL(url);
  return new Request(u, { method: 'PUT', body, headers, duplex: 'half' } as RequestInit);
};

async function upload(files: Files, link: Record<string, unknown>, body: BodyInit | null, headers: Record<string, string> = {}) {
  const u = new URL(link.upload_url as string);
  return files.receive(link.upload_id as string, u.searchParams, put(u.href, body, headers));
}

afterEach(() => vi.useRealTimers());

describe("Python's helpers", () => {
  it("decode base64 strictly with binascii's messages", () => {
    expect(Buffer.from(b64decodeStrict('YWJj')).toString()).toBe('abc');
    expect(b64decodeStrict('').length).toBe(0);
    const cases: [string, string][] = [['abc', 'Incorrect padding'], ['ab!c', 'Only base64 data is allowed'], ['abcd=', 'Excess padding not allowed'],
      ['a===', 'Invalid base64-encoded string: number of data characters (1) cannot be 1 more than a multiple of 4'],
      ['YW Jj', 'Only base64 data is allowed'], ['YQ=', 'Incorrect padding'], ['YQ==YQ==', 'Excess data after padding'], ['=YQ=', 'Leading padding not allowed'],
      ['é', 'string argument should contain only ASCII characters']];
    for (const [s, m] of cases) expect(() => b64decodeStrict(s), s).toThrow(m);
  });
  it('check file names and make download names as Python does', () => {
    expect(checkFilename('bracket.step')).toBe('bracket.step');
    for (const bad of ['a/b', 'a\\b', '.', '..', '', 'x'.repeat(256), 'a\nb']) expect(() => checkFilename(bad)).toThrow('Use a filename without directory components.');
    expect(stemOf('Bracket (rev 2).SLDPRT')).toBe('Bracket_rev_2_SLDPRT');
    expect(stemOf('---')).toBe('---');
    expect(stemOf('!!!')).toBe('export');
  });
});

describe('upload links', () => {
  it('take one file, once, and give it only to the person who asked', async () => {
    const { files, store } = setup();
    const link = await files.createUpload('u1', 'box.step', MAX_IMPORT_BYTES, 10, BASE);
    expect(Object.keys(link)).toEqual(['upload_id', 'upload_url', 'method', 'filename', 'expires_at', 'expires_in_seconds', 'max_bytes']);
    expect(link.upload_url).toMatch(/^https:\/\/gw\.test\/mcp\/uploads\/[0-9a-f]{32}\?expires=\d+&signature=[0-9a-f]{64}$/);
    const data = new TextEncoder().encode('ISO-10303-21;');
    const [st, body] = await upload(files, link, data);
    expect(st).toBe(201);
    expect(body).toEqual({ upload_id: link.upload_id, filename: 'box.step', size_bytes: 13, sha256: sha(data), next: `Call sw_import with upload_id "${link.upload_id}" within 30 minutes.` });
    expect([...store.map.keys()]).toEqual([`uploads/${link.upload_id}`]);
    // a second upload to the same link
    expect(await upload(files, link, data)).toEqual([409, { error: 'This upload link was already used. Ask for a new one with request_upload.' }]);
    // someone else's id
    await expect(files.take(link.upload_id as string, 'u2')).rejects.toThrow('Unknown upload_id, or it expired. Ask for a new link with request_upload.');
    const [raw, meta] = await files.take(link.upload_id as string, 'u1');
    expect(Buffer.from(raw).toString()).toBe('ISO-10303-21;');
    expect(meta.filename).toBe('box.step');
    await files.markImported(link.upload_id as string, 'solidworks');
    expect(store.map.size).toBe(0);
    await expect(files.take(link.upload_id as string, 'u1')).rejects.toThrow("That upload was already imported as document 'solidworks'.");
  });

  it('refuse a forged, changed or expired link with 404 or 410, and a bad name or size before making one', async () => {
    const { files } = setup();
    const link = await files.createUpload('u1', 'a.step', MAX_IMPORT_BYTES, null, BASE);
    const u = new URL(link.upload_url as string);
    const id = link.upload_id as string;
    const bad = async (q: string) => files.receive(id, new URLSearchParams(q), put(BASE + '/x', 'x'));
    expect(await bad(`expires=${u.searchParams.get('expires')}&signature=${'0'.repeat(64)}`)).toEqual([404, { error: 'No such upload link.' }]);
    expect(await bad(`expires=${Number(u.searchParams.get('expires')) + 1}&signature=${u.searchParams.get('signature')}`)).toEqual([404, { error: 'No such upload link.' }]);
    expect(await files.receive('f'.repeat(32), u.searchParams, put(BASE + '/x', 'x'))).toEqual([404, { error: 'No such upload link.' }]);
    vi.useFakeTimers({ now: Date.now() + 601_000 });
    expect(await upload(files, link, 'x')).toEqual([410, { error: 'This upload link has expired. Ask for a new one with request_upload.' }]);
    vi.useRealTimers();
    await expect(files.createUpload('u1', '../x', MAX_IMPORT_BYTES, null, BASE)).rejects.toThrow('Use a filename without directory components, e.g. model.step.');
    await expect(files.createUpload('u1', 'x.step', MAX_IMPORT_BYTES, MAX_IMPORT_BYTES + 1, BASE)).rejects.toThrow('The file is 33554433 bytes; imports are limited to 32 MiB.');
  });

  it('allow four open links per person', async () => {
    const { files } = setup();
    for (let i = 0; i < 4; i++) await files.createUpload('u1', `${i}.step`, MAX_IMPORT_BYTES, null, BASE);
    await expect(files.createUpload('u1', 'x.step', MAX_IMPORT_BYTES, null, BASE)).rejects.toThrow(
      'You already have 4 upload links open. Import or let them expire (links last 10 minutes, uploads 30).');
    await files.createUpload('u2', 'x.step', MAX_IMPORT_BYTES, null, BASE);   // another person's share is their own
  });

  it('unzip a gzip body, bounded, and refuse too big, empty, damaged and form bodies', async () => {
    const { files } = setup();
    const data = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
    const l1 = await files.createUpload('u1', 'a.stl', MAX_IMPORT_BYTES, null, BASE);
    const [st, body] = await upload(files, l1, gzipSync(data), { 'content-encoding': 'gzip' });
    expect([st, body.size_bytes, body.sha256]).toEqual([201, data.length, sha(data)]);
    // a small gzip that unpacks past the cap
    const l2 = await files.createUpload('u1', 'b.stl', 1024, null, BASE);
    expect(await upload(files, l2, gzipSync(new Uint8Array(4096)), { 'x-opensketch-gzip': '1' })).toEqual([413, { error: 'The file is bigger than 0 MiB, the import limit.' }]);
    const l3 = await files.createUpload('u1', 'c.stl', MAX_IMPORT_BYTES, null, BASE);
    expect(await upload(files, l3, new Uint8Array(0))).toEqual([400, { error: "The upload is empty. Send the file's bytes as the request body." }]);
    expect(await upload(files, l3, gzipSync(data).subarray(0, 1000), { 'content-encoding': 'gzip' }))
      .toEqual([400, { error: 'The gzip body arrived damaged (or holds more than one stream). Send it again.' }]);
    const corrupt = gzipSync(data);
    corrupt.fill(7, 40, 4000);
    const pieces = (b: Uint8Array) => {   // as an HTTP body arrives: a piece at a time
      let i = 0;
      return new ReadableStream<Uint8Array>({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 1));
          if (i >= b.length) { c.close(); return; }
          c.enqueue(b.subarray(i, i + 65536));
          i += 65536;
        },
      }, { highWaterMark: 0 });
    };
    expect(await upload(files, l3, pieces(corrupt), { 'content-encoding': 'gzip' }))
      .toEqual([400, { error: 'The gzip body arrived damaged. Send it again, or send the file without gzip.' }]);
    expect(await upload(files, l3, 'x', { 'content-type': 'multipart/form-data; boundary=x' }))
      .toEqual([400, { error: "Send the file's bytes as the request body (curl -T file '<link>'), not a form." }]);
    expect(await upload(files, l3, 'x', { 'content-length': String(MAX_IMPORT_BYTES + 2 ** 20 + 1) }))
      .toEqual([413, { error: 'The file is bigger than 32 MiB, the import limit.' }]);
    // the refusals left the link usable
    expect((await upload(files, l3, 'ok'))[0]).toBe(201);
  });

  it('let an interrupted upload be sent again, and keep nothing of it', async () => {
    const { files, store } = setup();
    const link = await files.createUpload('u1', 'big.step', MAX_IMPORT_BYTES, null, BASE);
    const broken = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array(1024)); c.error(new Error('connection reset')); },
    });
    expect(await upload(files, link, broken)).toEqual([400, { error: 'The upload did not finish. Send it again.' }]);
    expect(store.map.size).toBe(0);
    const [st] = await upload(files, link, new Uint8Array(2048));
    expect(st).toBe(201);
  });

  it('refuse a second upload to a link while the first is arriving', async () => {
    const { files } = setup();
    const link = await files.createUpload('u1', 'a.step', MAX_IMPORT_BYTES, null, BASE);
    let release!: () => void;
    const slow = new ReadableStream<Uint8Array>({
      async pull(c) { await new Promise<void>((r) => { release = r; }); c.enqueue(new Uint8Array(10)); c.close(); },
    });
    const first = upload(files, link, slow);
    await new Promise((r) => setTimeout(r, 10));
    expect(await upload(files, link, 'x')).toEqual([409, { error: 'An upload to this link is already in progress.' }]);
    release();
    expect((await first)[0]).toBe(201);
  });

  it('say what is missing when sw_import comes too early or too late', async () => {
    const { files } = setup();
    const link = await files.createUpload('u1', 'a.step', MAX_IMPORT_BYTES, null, BASE);
    await expect(files.take(link.upload_id as string, 'u1')).rejects.toThrow(/^Nothing has been sent to that link yet\. PUT the file to upload_url first \(it is open for \d+ more seconds\)\.$/);
    await expect(files.take('nope', 'u1')).rejects.toThrow('Unknown upload_id.');
    await upload(files, link, 'abc');
    vi.useFakeTimers({ now: Date.now() + 1801_000 });
    await expect(files.take(link.upload_id as string, 'u1')).rejects.toThrow('Unknown upload_id, or it expired.');
  });
});

describe('downloads', () => {
  const rec = { id: 'solidworks', version: 0, name: 'SOLIDWORKS' };
  const src = (b: Uint8Array) => ({ size: b.length, async *chunks() { yield b.subarray(0, 3); yield b.subarray(3); } });

  it('store a file with a signed link that opens it, and nothing else', async () => {
    const { files } = setup();
    const data = new TextEncoder().encode('ISO-10303-21; data');
    const info = await files.publish('u1', rec, src(data), 'step', 'Bracket', BASE);
    expect(Object.keys(info)).toEqual(['artifact_id', 'doc_id', 'version', 'filename', 'format', 'media_type', 'size_bytes', 'sha256', 'expires_at', 'download_url']);
    expect(info).toMatchObject({ doc_id: 'solidworks', version: 0, filename: 'Bracket_v0.step', format: 'step', media_type: 'model/step', size_bytes: data.length, sha256: sha(data) });
    const u = new URL(info.download_url as string);
    const [, , , id, name] = u.pathname.split('/');
    const got = await files.open(id, name, u.searchParams.get('expires')!, u.searchParams.get('signature')!);
    expect(Buffer.from(await new Response(got!.body).arrayBuffer()).toString()).toBe('ISO-10303-21; data');
    // a changed name, expiry or signature, or another id, opens nothing
    expect(await files.open(id, 'other.step', u.searchParams.get('expires')!, u.searchParams.get('signature')!)).toBeNull();
    expect(await files.open(id, name, String(Number(u.searchParams.get('expires')) + 1), u.searchParams.get('signature')!)).toBeNull();
    expect(await files.open(id, name, u.searchParams.get('expires')!, '0'.repeat(64))).toBeNull();
    expect(await files.open('0'.repeat(32), name, u.searchParams.get('expires')!, u.searchParams.get('signature')!)).toBeNull();
    vi.useFakeTimers({ now: Date.now() + 3601_000 });
    expect(await files.open(id, name, u.searchParams.get('expires')!, u.searchParams.get('signature')!)).toBeNull();
  });

  it("keep each person's share: their oldest make room; others' stay", async () => {
    const { files } = setup();
    const one = new Uint8Array([1]);
    const theirs = await files.publish('u2', rec, src(new Uint8Array(4)), 'stl', 'Theirs', BASE);
    const ids: string[] = [];
    for (let i = 0; i < PERSON_FILES + 2; i++) ids.push((await files.publish('u1', rec, src(new Uint8Array([1, 2, 3, i])), 'stl', `p${i}`, BASE)).artifact_id as string);
    const mine = files.list('u1', BASE).map((f) => f.id);
    expect(mine.length).toBe(PERSON_FILES);
    expect(mine).not.toContain(ids[0]);
    expect(mine).not.toContain(ids[1]);
    expect(files.list('u2', BASE).map((f) => f.id)).toEqual([theirs.artifact_id]);
    await expect(files.publish('u1', rec, src(new Uint8Array(0)), 'stl', 'x', BASE)).rejects.toThrow('Unsupported or empty artifact.');
    await expect(files.publish('u1', rec, { size: 129 * 2 ** 20, async *chunks() { yield one; } }, 'stl', 'x', BASE)).rejects.toThrow('The artifact exceeds the 128 MiB download limit.');
    await expect(files.publish('u1', rec, src(one), 'exe', 'x', BASE)).rejects.toBeInstanceOf(ArtifactError);
  });

  it('remove only the owner\'s own file, and forget a removed person', async () => {
    const { files, store } = setup();
    const a = await files.publish('u1', rec, src(new Uint8Array(8)), 'pdf', 'Drawing', BASE);
    expect(await files.remove('u2', a.artifact_id as string)).toBe(false);
    expect(await files.remove('u1', a.artifact_id as string)).toBe(true);
    expect(store.map.size).toBe(0);
    await files.publish('u1', rec, src(new Uint8Array(8)), 'pdf', 'Drawing', BASE);
    const link = await files.createUpload('u1', 'a.step', MAX_IMPORT_BYTES, null, BASE);
    await upload(files, link, 'abc');
    expect(store.map.size).toBe(2);
    await files.forget('u1');
    expect(store.map.size).toBe(0);
    expect(files.list('u1', BASE)).toEqual([]);
  });
});

describe('expiry', () => {
  it('removes expired links, uploads and downloads, and asks for the alarm at the next expiry', async () => {
    const { files, store, wakes } = setup();
    const t0 = Date.now();
    const link = await files.createUpload('u1', 'a.step', MAX_IMPORT_BYTES, null, BASE);
    await upload(files, link, 'abc');
    await files.publish('u1', { id: 'solidworks', version: 0, name: 'S' }, { size: 2, async *chunks() { yield new Uint8Array(2); } }, 'png', 'shot', BASE);
    expect(wakes.length).toBeGreaterThan(0);
    expect(store.map.size).toBe(2);
    expect(await files.sweep(t0 / 1000 + 60)).not.toBeNull();
    expect(store.map.size).toBe(2);
    // the upload waits 30 minutes; the download lasts an hour and five minutes' grace
    await files.sweep(t0 / 1000 + 1802);
    expect([...store.map.keys()].map((k) => k.split('/')[0])).toEqual(['artifacts']);
    expect(await files.sweep(t0 / 1000 + 3600 + 302)).toBeNull();
    expect(store.map.size).toBe(0);
  });

  it('removes objects with no record (a restart in the middle of a write)', async () => {
    const { files, store } = setup();
    store.map.set('uploads/' + 'a'.repeat(32), new Uint8Array(1));
    await files.publish('u1', { id: 'solidworks', version: 0, name: 'S' }, { size: 1, async *chunks() { yield new Uint8Array(1); } }, 'png', 'x', BASE);
    expect(await files.sweepLeftovers()).toBe(1);
    expect(store.map.size).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------- the tools

function toolServices(reply: (op: string, args: Record<string, unknown>, blobs: Record<string, string> | null) => CallOutcome) {
  const { files, store } = setup();
  const blobs = new Map<string, Uint8Array>();
  const s: Services = {
    listDevices: () => [], directLink: () => ({ connected: true }), status: () => ({ connected: true }),
    commandRecord: () => null, cancel: async () => null,
    call: async (op, args, _t, b) => reply(op, args, b),
    addinTooOld: () => null,
    files: {
      requestUpload: (f, n) => files.createUpload('u1', f, MAX_IMPORT_BYTES, n, BASE),
      take: (id) => files.take(id, 'u1'),
      markImported: (id, d) => files.markImported(id, d),
      publish: (src, fmt, name) => files.publish('u1', { id: 'solidworks', version: 0, name: 'SOLIDWORKS' }, src, fmt, name, BASE),
      addBlob: async (data) => { const id = 'b' + blobs.size; blobs.set(id, data); return id; },
      dropBlob: async (id) => { blobs.delete(id); },
    },
  };
  return { s, files, store, blobs };
}

async function call(s: Services, name: string, args: Record<string, unknown>) {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  const r = await handleMcp(new Request('https://gw.test/mcp', { method: 'POST', body: JSON.stringify(body),
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' } }), { tools: makeTools(s), keepAliveMs: 50 });
  const m = /data: (.*)\r\n\r\n$/.exec(await r.text());
  const res = JSON.parse(m![1]).result;
  return { res, text: res.content[0].text as string, error: !!res.isError };
}

describe('file tools', () => {
  it('request_upload, PUT, sw_import: the file reaches SOLIDWORKS once, and the upload is freed', async () => {
    const seen: [string, Record<string, unknown>, Record<string, string> | null][] = [];
    const t = toolServices((op, args, b) => { seen.push([op, args, b]); return [{ ok: true, result: { doc: 'C:\\x\\box.SLDPRT', kind: 'part' } }, {}]; });
    const r = await call(t.s, 'request_upload', { filename: "o'brien.step", size_bytes: 3 });
    const out = JSON.parse(r.text);
    expect(r.res.structuredContent).toEqual({ result: r.text });
    expect(out.how).toBe(`curl -sS -T 'o'\\''brien.step' '${out.upload_url}'`);
    expect(out.next).toBe(`sw_import(upload_id="${out.upload_id}")`);
    await upload(t.files, out, 'abc');
    const imp = await call(t.s, 'sw_import', { upload_id: out.upload_id });
    expect(imp).toMatchObject({ text: '{"doc": "C:\\\\x\\\\box.SLDPRT", "kind": "part"}', error: false });
    expect(seen).toEqual([['import', { filename: "o'brien.step" }, { file: 'b0' }]]);
    expect(t.blobs.size).toBe(0);
    expect(t.store.map.size).toBe(0);
    expect((await call(t.s, 'sw_import', { upload_id: out.upload_id })).text).toBe(`{"error": "Cannot import: That upload was already imported as document 'solidworks'."}`);
    expect((await call(t.s, 'sw_import', { filename: 'a.step', data: 'abc' })).text).toBe('{"error": "Cannot import: Incorrect padding"}');
    expect((await call(t.s, 'sw_import', { filename: 'a.step' })).text).toBe('{"error": "Cannot import: Give data or upload_id."}');
    expect((await call(t.s, 'sw_import', { filename: 'a/b', data: 'YQ==' })).text).toBe('{"error": "Cannot import: Use a filename without directory components."}');
    expect((await call(t.s, 'request_upload', { filename: 'a/b' })).text).toBe('{"error": "Cannot make an upload link: Use a filename without directory components, e.g. model.step."}');
  });

  it('sw_export: the file goes to R2 with its link; the answer is the result followed by the download', async () => {
    const data = new TextEncoder().encode('%PDF-1.7');
    const t = toolServices(() => [{ ok: true, result: { file: 'out.pdf', format: 'pdf', title: 'Bracket', size: 8 } },
      { 'out.pdf': { name: 'out.pdf', size: data.length, bytes: async () => data } }]);
    const r = await call(t.s, 'sw_export', { format: 'pdf' });
    const out = JSON.parse(r.text);
    expect(Object.keys(out)).toEqual(['file', 'format', 'title', 'size', 'artifact_id', 'doc_id', 'version', 'filename', 'media_type', 'size_bytes', 'sha256', 'expires_at', 'download_url']);
    expect(out).toMatchObject({ filename: 'Bracket_v0.pdf', media_type: 'application/pdf', size_bytes: 8, sha256: sha(data) });
    const none = toolServices(() => [{ ok: true, result: { file: 'missing' } }, {}]);
    expect((await call(none.s, 'sw_export', { format: 'step' })).text).toBe('{"error": "SOLIDWORKS sent no file."}');
  });

  it('sw_preview: the picture comes back with its download link', async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const t = toolServices(() => [{ ok: true, result: { file: 'shot.png', title: 'Box' } }, { 'shot.png': { name: 'shot.png', size: 4, bytes: async () => png } }]);
    const r = await call(t.s, 'sw_preview', { screenshot: true });
    const meta = JSON.parse(r.text);
    expect(Object.keys(meta)).toEqual(['file', 'title', 'download_url', 'expires_at']);
    expect(meta.download_url).toMatch(/^https:\/\/gw\.test\/mcp\/artifacts\/[0-9a-f]{32}\/Box_v0\.png\?expires=/);
    expect(r.res.content[1]).toEqual({ data: Buffer.from(png).toString('base64'), mimeType: 'image/png', type: 'image' });
  });
});
