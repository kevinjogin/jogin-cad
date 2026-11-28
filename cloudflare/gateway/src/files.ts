// Files in and out (Phase B5): opensketch/uploads.py and opensketch/artifacts.py on R2 and the Durable Object's SQLite.
//
// - Uploads: request_upload gives a one-time link (signed, 10 minutes, no other access); the file's bytes are sent
//   to it with a plain PUT (or POST), gzip allowed, at most 32 MiB; they wait 30 minutes in R2 for
//   sw_import(upload_id), which only the person who asked for the link can use.
// - Downloads ("artifacts"): sw_export's file and sw_preview's picture go to R2 with a signed link valid one hour.
//   The link is the key (no sign-in, no MCP credential in it), as on the Python server.
// - Each person's share: at most 32 downloads and 128 MiB (their oldest make room), 4 open upload links; the whole
//   store a bounded size. Expired files are removed: on each new file, and by the object's alarm at the next expiry.
// - Big files never sit whole in the object's memory: bodies are read as streams and written to R2 in parts of 8 MiB
//   (R2 multipart upload), hashed on the way.
//
// The answers (texts, keys and their order, status codes) are the Python server's own.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { one, type Sql } from './db';

const all = <T>(db: Sql, q: string, ...p: unknown[]): T[] => db.all<T>(q, ...p);

export const LINK_LIFETIME = 600;
export const KEEP = 1800;
export const MAX_PENDING = 4;
export const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
/** R2 holds what the Fly volume could not: the upload area is bigger than the Python server's 192 MiB. */
export const MAX_RESERVED = 1024 * 1024 * 1024;
export const LIFETIME = 3600;
export const MAX_ARTIFACT_BYTES = 128 * 1024 * 1024;
export const MAX_STORED_BYTES = 4 * 1024 * 1024 * 1024;
export const MAX_ARTIFACTS = 2048;
export const PERSON_FILES = 32;
export const PERSON_BYTES = 128 * 1024 * 1024;
/** Big operations (an upload arriving, an export copied, an import read) at the same time, for the whole service:
 * each holds up to one part (8 MiB) or one file (32 MiB) in the object's memory. */
export const MAX_BUSY = 3;
const PART = 8 * 1024 * 1024;
const GRACE = 300;

export const FORMATS: Record<string, string> = {
  osk: 'application/json', step: 'model/step', stl: 'model/stl', png: 'image/png',
  x_t: 'model/x-parasolid', igs: 'model/iges', sldprt: 'application/octet-stream',
  sldasm: 'application/octet-stream', pdf: 'application/pdf',
  slddrw: 'application/octet-stream', dwg: 'image/vnd.dwg', dxf: 'image/vnd.dxf',
};

const ID = /^[0-9a-f]{32}$/;
const NAME = /^[^/\\\x00-\x1f]{1,255}$/u;
const nowS = () => Date.now() / 1000;

export class UploadError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
export class ArtifactError extends Error {}

// ---------------------------------------------------------------------------------------------------- the store

export interface PartWriter { write(chunk: Uint8Array): Promise<void>; finish(): Promise<void>; abort(): Promise<void> }
export interface ObjectStore {
  writer(key: string): PartWriter;
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
  bytes(key: string): Promise<Uint8Array | null>;
  delete(keys: string[]): Promise<void>;
  /** Keys under a prefix (for the sweep of leftovers). */
  list(prefix: string): Promise<string[]>;
}

/** Writes to R2 in parts of exactly PART bytes (R2 wants every part but the last the same size), or with one put
 * when the whole object fits in one part. */
export function r2Store(bucket: R2Bucket, root = 'files/'): ObjectStore {
  return {
    writer(key) {
      let buf: Uint8Array[] = [], held = 0, n = 0;
      let mp: R2MultipartUpload | null = null;
      const parts: R2UploadedPart[] = [];
      const take = (size: number) => {
        const out = new Uint8Array(size);
        let at = 0;
        while (at < size) {
          const c = buf[0];
          const k = Math.min(c.length, size - at);
          out.set(c.subarray(0, k), at);
          at += k;
          if (k === c.length) buf.shift(); else buf[0] = c.subarray(k);
        }
        held -= size;
        return out;
      };
      return {
        async write(chunk) {
          if (!chunk.length) return;
          buf.push(chunk);
          held += chunk.length;
          while (held >= PART) {
            mp ??= await bucket.createMultipartUpload(root + key);
            parts.push(await mp.uploadPart(++n, take(PART)));
          }
        },
        async finish() {
          const rest = take(held);
          if (!mp) { await bucket.put(root + key, rest); return; }
          if (rest.length) parts.push(await mp.uploadPart(++n, rest));
          await mp.complete(parts);
        },
        async abort() { buf = []; held = 0; if (mp) await mp.abort().catch(() => {}); },
      };
    },
    async get(key) { const o = await bucket.get(root + key); return o ? { body: o.body, size: o.size } : null; },
    async bytes(key) { const o = await bucket.get(root + key); return o ? new Uint8Array(await o.arrayBuffer()) : null; },
    async delete(keys) { for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000).map((k) => root + k)); },
    async list(prefix) {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const r = await bucket.list({ prefix: root + prefix, cursor });
        for (const o of r.objects) out.push(o.key.slice(root.length));
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
      return out;
    },
  };
}

/** For tests and `wrangler dev` without R2. */
export function memoryStore(): ObjectStore & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    writer(key) {
      let chunks: Uint8Array[] = [];
      return {
        async write(c) { chunks.push(c); },
        async finish() { map.set(key, Buffer.concat(chunks)); chunks = []; },
        async abort() { chunks = []; },
      };
    },
    async get(key) {
      const d = map.get(key);
      if (!d) return null;
      return { size: d.length, body: new ReadableStream({ start(c) { c.enqueue(d); c.close(); } }) };
    },
    async bytes(key) { return map.get(key) ?? null; },
    async delete(keys) { for (const k of keys) map.delete(k); },
    async list(prefix) { return [...map.keys()].filter((k) => k.startsWith(prefix)); },
  };
}

// ---------------------------------------------------------------------------------------------------- Python's helpers

/** base64.b64decode(data, validate=True), with binascii's messages. */
export function b64decodeStrict(data: string): Uint8Array {
  if (/[^\x00-\x7f]/.test(data)) throw new TypeError('string argument should contain only ASCII characters');
  const T = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out: number[] = [];
  let quad = 0, left = 0, pads = 0, padding = false, data_chars = 0;
  for (let i = 0; i < data.length; i++) {
    const ch = data[i];
    if (ch === '=') {
      padding = true;
      if (quad === 0) throw new TypeError(i === 0 ? 'Leading padding not allowed' : 'Excess padding not allowed');
      if (quad >= 2 && quad + ++pads >= 4) {
        if (i + 1 < data.length) throw new TypeError('Excess data after padding');
        return Uint8Array.from(out);
      }
      continue;
    }
    const v = T.indexOf(ch);
    if (v < 0) throw new TypeError('Only base64 data is allowed');
    if (padding) throw new TypeError('Discontinuous padding not allowed');
    pads = 0;
    if (quad === 0) { left = v; quad = 1; }
    else if (quad === 1) { out.push(((left << 2) | (v >> 4)) & 255); left = v & 15; quad = 2; }
    else if (quad === 2) { out.push(((left << 4) | (v >> 2)) & 255); left = v & 3; quad = 3; }
    else { out.push(((left << 6) | v) & 255); quad = 0; }
    data_chars++;
  }
  if (quad === 1) throw new TypeError(`Invalid base64-encoded string: number of data characters (${Math.floor(out.length / 3) * 4 + 1}) cannot be 1 more than a multiple of 4`);
  if (quad !== 0) throw new TypeError('Incorrect padding');
  return Uint8Array.from(out);
}

/** mcp_server._check_filename */
export function checkFilename(filename: unknown): string {
  if (typeof filename !== 'string' || !NAME.test(filename) || filename === '.' || filename === '..') {
    throw new TypeError('Use a filename without directory components.');
  }
  return filename;
}

export const shellQuote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

/** The stem artifacts.py gives a download: re.sub(r"[^A-Za-z0-9_-]+", "_", name).strip("_")[:80] or "export". */
export function stemOf(name: string): string {
  const s = name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return [...s].slice(0, 80).join('') || 'export';
}

// ---------------------------------------------------------------------------------------------------- the records

type Upload = { id: string; owner: string; filename: string; state: string; created: number; expires_at: number; cap: number;
  size_bytes: number | null; sha256: string | null; received_at: number | null; keep_until: number | null; doc_id: string | null;
  imported_at: number | null; busy: number };
type Artifact = { id: string; owner: string | null; filename: string; format: string; media_type: string; size_bytes: number;
  sha256: string; doc_id: string; version: number; created: number; expires_at: number };


/** A file to publish: its size and its bytes, one piece after another. */
export interface Source { size: number; chunks(): AsyncIterable<Uint8Array> }
export const sourceOf = (data: Uint8Array): Source => ({ size: data.length, async *chunks() { yield data; } });

export class Files {
  private busyNow = 0;

  constructor(private readonly db: Sql, private readonly store: ObjectStore, private readonly secret: (label: string) => Buffer,
              private readonly mcpToken: () => string, private readonly wake: (atMs: number) => void = () => {}) {}

  // ------------------------------------------------------------------ uploads (uploads.py)

  private uploadSignature(id: string, owner: string, expires: number): string {
    const key = createHmac('sha256', this.secret('upload-link')).update(this.mcpToken()).digest();
    return createHmac('sha256', key).update(`opensketch-upload-v1\n${id}\n${owner}\n${expires}`).digest('hex');
  }

  /** Bytes the upload area holds now: files waiting for sw_import and uploads arriving. */
  private held(): number {
    const r = one<{ n: number | null }>(this.db, "SELECT SUM(size_bytes) AS n FROM uploads WHERE state='received'");
    const arriving = one<{ n: number | null }>(this.db, "SELECT SUM(cap) AS n FROM uploads WHERE state='waiting' AND busy=1");
    return (r?.n ?? 0) + (arriving?.n ?? 0);
  }

  room(): number { return Math.max(0, MAX_RESERVED - this.held()); }

  /** uploads.create: a new one-time upload link for this person. */
  async createUpload(owner: string, filename: string, cap: number, sizeBytes: number | null, base: string): Promise<Record<string, unknown>> {
    if (typeof filename !== 'string' || !NAME.test(filename) || filename === '.' || filename === '..') {
      throw new UploadError('Use a filename without directory components, e.g. model.step.');
    }
    if (sizeBytes !== null && sizeBytes > cap) throw new UploadError(`The file is ${sizeBytes} bytes; imports are limited to ${Math.floor(cap / 2 ** 20)} MiB.`);
    const now = nowS();
    await this.sweep(now);
    const mine = all<Upload>(this.db, "SELECT * FROM uploads WHERE owner=? AND state IN ('waiting','received')", owner);
    if (mine.length >= MAX_PENDING) {
      throw new UploadError(`You already have ${mine.length} upload links open. Import or let them expire `
        + `(links last ${LINK_LIFETIME / 60} minutes, uploads ${KEEP / 60}).`);
    }
    if (this.room() < (sizeBytes || 1)) throw new UploadError('The upload area is full. Try again in a few minutes.');
    const id = randomBytes(16).toString('hex');
    const expires = Math.floor(now) + LINK_LIFETIME;
    this.db.run('INSERT INTO uploads (id, owner, filename, state, created, expires_at, cap) VALUES (?,?,?,?,?,?,?)',
      id, owner, filename, 'waiting', Math.floor(now), expires, Math.floor(cap));
    this.wake((expires + GRACE + 1) * 1000);
    const query = new URLSearchParams({ expires: String(expires), signature: this.uploadSignature(id, owner, expires) }).toString();
    return { upload_id: id, upload_url: `${base}/mcp/uploads/${id}?${query}`, method: 'PUT', filename, expires_at: expires,
      expires_in_seconds: LINK_LIFETIME, max_bytes: cap };
  }

  /** uploads.check_link: the record for a signed, unexpired, unused link. Anything not signed by us is a plain 404. */
  checkLink(id: string, expires: string, signature: string): Upload {
    if (!ID.test(id || '') || !/^[0-9a-f]{64}$/.test(signature || '')) throw new UploadError('No such upload link.', 404);
    const expiry = /^\s*[+-]?\d+\s*$/.test(expires ?? '') ? Number(expires) : NaN;
    if (!Number.isSafeInteger(expiry)) throw new UploadError('No such upload link.', 404);
    const m = one<Upload>(this.db, 'SELECT * FROM uploads WHERE id=?', id);
    const want = m ? Buffer.from(this.uploadSignature(id, m.owner, expiry)) : null;
    if (!m || m.expires_at !== expiry || !want || !timingSafeEqual(want, Buffer.from(signature))) throw new UploadError('No such upload link.', 404);
    if (m.state !== 'waiting') throw new UploadError('This upload link was already used. Ask for a new one with request_upload.', 409);
    if (expiry <= nowS()) throw new UploadError('This upload link has expired. Ask for a new one with request_upload.', 410);
    return m;
  }

  /** PUT/POST /mcp/uploads/<id>: server.py's api_upload. [status, body] */
  async receive(id: string, query: URLSearchParams, request: Request): Promise<[number, Record<string, unknown>]> {
    let link: Upload;
    try { link = this.checkLink(id, query.get('expires') ?? '', query.get('signature') ?? ''); }
    catch (e) { if (e instanceof UploadError) return [e.status, { error: e.message }]; throw e; }
    const cap = Math.min(MAX_IMPORT_BYTES, link.cap || MAX_IMPORT_BYTES);
    if ((request.headers.get('content-type') ?? '').toLowerCase().startsWith('multipart/')) {
      return [400, { error: "Send the file's bytes as the request body (curl -T file '<link>'), not a form." }];
    }
    const gz = (request.headers.get('content-encoding') ?? '').trim().toLowerCase() === 'gzip' || request.headers.get('x-opensketch-gzip') === '1';
    const tooBig = { error: `The file is bigger than ${Math.floor(cap / 2 ** 20)} MiB, the import limit.` };
    const declared = Number(request.headers.get('content-length') ?? '0') || 0;
    if (declared > cap + 2 ** 20) return [413, tooBig];
    // begin: claim the link for this request (a second upload at the same time gets 409)
    // (no await between the check and the update: the object runs them as one step)
    if (!one(this.db, "SELECT id FROM uploads WHERE id=? AND state='waiting' AND busy=0", id)) {
      return [409, { error: 'An upload to this link is already in progress.' }];
    }
    this.db.run('UPDATE uploads SET busy=1 WHERE id=?', id);
    if (this.busyNow >= MAX_BUSY) {
      this.db.run('UPDATE uploads SET busy=0 WHERE id=?', id);
      return [503, { error: 'Too many uploads at once. Try again in a minute.' }];
    }
    this.busyNow++;
    const space = this.room() + cap;   // this link's own claim is counted in held(): give it back to itself
    const full = { error: 'The upload area is full. Try again in a few minutes.' };
    const w = this.store.writer('uploads/' + id);
    const digest = createHash('sha256');
    let size = 0, wire = 0, ok = false;
    const keep = async (data: Uint8Array): Promise<boolean> => {
      size += data.length;
      if (size > cap) return false;
      digest.update(data);
      await w.write(data);
      return true;
    };
    try {
      if (!request.body) return [400, { error: "The upload is empty. Send the file's bytes as the request body." }];
      let body: ReadableStream<Uint8Array> = request.body;
      let counted = body;
      let ended = false;
      if (gz) {
        // count the bytes on the wire before they are unzipped (a small gzip that unpacks to gigabytes stops at the cap)
        const wireCount = new TransformStream<Uint8Array, Uint8Array>({
          transform(c, ctl) { wire += c.length; ctl.enqueue(c); },
          flush() { ended = true; },
        });
        counted = body.pipeThrough(wireCount);
        body = counted.pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>);
      }
      const reader = body.getReader();
      try {
        for (;;) {
          let r: ReadableStreamReadResult<Uint8Array>;
          try { r = await reader.read(); }
          catch (e) {
            if (!gz) return [400, { error: 'The upload did not finish. Send it again.' }];
            // bad data inside the stream is Python's zlib.error; a body that came whole but did not end the gzip stream
            // (cut short, or more than one stream) is its eof check
            // (the decompressor's own error is the same for both: whether the body had ended when it failed tells them apart)
            return [400, { error: ended ? 'The gzip body arrived damaged (or holds more than one stream). Send it again.'
                                        : 'The gzip body arrived damaged. Send it again, or send the file without gzip.' }];
          }
          if (r.done) break;
          if (!gz) wire += r.value.length;
          if (wire > cap + 2 ** 20) return [413, tooBig];
          if (!(await keep(r.value))) return [413, tooBig];
          if (size > space) return [507, full];
        }
      } finally {
        reader.releaseLock();
      }
      if (size === 0) return [400, { error: "The upload is empty. Send the file's bytes as the request body." }];
      await w.finish();
      const sha = digest.digest('hex');
      const now = Math.floor(nowS());
      const still = one(this.db, "SELECT id FROM uploads WHERE id=? AND state='waiting'", id);
      if (still) {
        this.db.run("UPDATE uploads SET state='received', size_bytes=?, sha256=?, received_at=?, keep_until=?, busy=0 WHERE id=?",
          size, sha, now, now + KEEP, id);
      } else {
        await this.store.delete(['uploads/' + id]);
        return [409, { error: 'This upload link was already used. Ask for a new one with request_upload.' }];
      }
      ok = true;
      this.wake((now + KEEP + 1) * 1000);
      return [201, { upload_id: id, filename: link.filename, size_bytes: size, sha256: sha, next: `Call sw_import with upload_id "${id}" within ${KEEP / 60} minutes.` }];
    } catch (e) {
      return [400, { error: 'The upload did not finish. Send it again.' }];
    } finally {
      this.busyNow--;
      if (!ok) {
        await w.abort();
        // a failed or refused upload leaves the link usable until it expires
        this.db.run("UPDATE uploads SET busy=0 WHERE id=? AND state='waiting'", id);
      }
    }
  }

  /** uploads.take: the uploaded bytes for sw_import, if this person's upload is there. */
  async take(id: string, owner: string): Promise<[Uint8Array, Upload]> {
    if (!ID.test(id || '')) throw new UploadError('Unknown upload_id.');
    await this.sweep(nowS());
    const m = one<Upload>(this.db, 'SELECT * FROM uploads WHERE id=?', id);
    if (!m || m.owner !== owner) throw new UploadError('Unknown upload_id, or it expired. Ask for a new link with request_upload.');
    if (m.state === 'imported') throw new UploadError(`That upload was already imported as document ${pyStr(m.doc_id)}.`);
    if (m.state === 'waiting') {
      const left = Math.trunc(m.expires_at - nowS());
      throw new UploadError('Nothing has been sent to that link yet. PUT the file to upload_url first'
        + (left > 0 ? ` (it is open for ${left} more seconds).` : '; it has expired, ask for a new one.'));
    }
    const raw = await this.store.bytes('uploads/' + id);
    if (!raw) throw new UploadError('The uploaded file is gone. Ask for a new link with request_upload.');
    if (createHash('sha256').update(raw).digest('hex') !== m.sha256) throw new UploadError('The uploaded file changed on disk. Ask for a new link and send it again.');
    return [raw, m];
  }

  /** uploads.mark_imported: free the bytes; keep the record a while so a second import says where the first went. */
  async markImported(id: string, docId: string): Promise<void> {
    const now = Math.floor(nowS());
    if (!one(this.db, 'SELECT id FROM uploads WHERE id=?', id)) return;
    this.db.run("UPDATE uploads SET state='imported', doc_id=?, imported_at=? WHERE id=?", docId, now, id);
    await this.store.delete(['uploads/' + id]);
    this.wake((now + KEEP + 1) * 1000);
  }

  // ------------------------------------------------------------------ downloads (artifacts.py)

  private artifactSignature(id: string, filename: string, expires: number): string {
    const key = createHmac('sha256', this.secret('artifact-download')).update(this.mcpToken()).digest();
    return createHmac('sha256', key).update(`opensketch-artifact-v1\n${id}\n${filename}\n${expires}`).digest('hex');
  }

  /** The signed download link of a stored file. */
  link(base: string, a: Pick<Artifact, 'id' | 'filename' | 'expires_at'>): string {
    const query = new URLSearchParams({ expires: String(a.expires_at), signature: this.artifactSignature(a.id, a.filename, a.expires_at) }).toString();
    return `${base}/mcp/artifacts/${a.id}/${a.filename}?${query}`;
  }

  /** artifacts.publish: store a download for `lifetime` seconds; the info and its download_url. */
  async publish(owner: string | null, rec: { id: string; version: number; name: string }, src: Source, fmt: string, name: string,
                base: string, lifetime = LIFETIME): Promise<Record<string, unknown>> {
    if (!Object.hasOwn(FORMATS, fmt) || !src.size) throw new ArtifactError('Unsupported or empty artifact.');
    if (src.size > MAX_ARTIFACT_BYTES) throw new ArtifactError('The artifact exceeds the 128 MiB download limit.');
    const now = nowS();
    await this.sweep(now);
    // this person's oldest downloads make room for the new one
    const mine = all<Artifact>(this.db, 'SELECT * FROM artifacts WHERE owner IS ? ORDER BY created', owner);
    let mineBytes = mine.reduce((n, a) => n + a.size_bytes, 0);
    const drop: Artifact[] = [];
    while (mine.length && (mine.length >= PERSON_FILES || mineBytes + src.size > PERSON_BYTES)) {
      const old = mine.shift()!;
      mineBytes -= old.size_bytes;
      drop.push(old);
    }
    await this.drop(drop);
    const items = all<Artifact>(this.db, 'SELECT * FROM artifacts ORDER BY created');
    const total = () => items.reduce((n, a) => n + a.size_bytes, 0);
    const full = () => items.length >= MAX_ARTIFACTS || total() + src.size > MAX_STORED_BYTES;
    const pngs = items.filter((a) => a.format === 'png');
    while (full() && pngs.length) {   // previews (their picture went back with the answer) before refusing
      const old = pngs.shift()!;
      items.splice(items.indexOf(old), 1);
      await this.drop([old]);
    }
    if (full()) throw new ArtifactError('The download store is full. Retry after older links expire (at most 65 minutes).');
    if (this.busyNow >= MAX_BUSY) throw new ArtifactError('Too many downloads are being prepared at once. Try again in a minute.');
    this.busyNow++;
    const id = randomBytes(16).toString('hex');
    const filename = `${stemOf(name)}_v${rec.version}.${fmt}`;
    const expires = Math.floor(now) + Math.floor(lifetime);
    const w = this.store.writer('artifacts/' + id);
    const h = createHash('sha256');
    let size = 0;
    try {
      for await (const c of src.chunks()) { size += c.length; h.update(c); await w.write(c); }
      if (size !== src.size) throw new ArtifactError('The file changed while it was stored. Try again.');
      await w.finish();
    } catch (e) {
      await w.abort();
      if (e instanceof ArtifactError) throw e;
      throw new ArtifactError('The download could not be stored. Try again.');
    } finally {
      this.busyNow--;
    }
    const a: Artifact = { id, owner, filename, format: fmt, media_type: FORMATS[fmt], size_bytes: size, sha256: h.digest('hex'),
      doc_id: rec.id, version: rec.version, created: now, expires_at: expires };
    this.db.run('INSERT INTO artifacts (id, owner, filename, format, media_type, size_bytes, sha256, doc_id, version, created, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      a.id, a.owner, a.filename, a.format, a.media_type, a.size_bytes, a.sha256, a.doc_id, a.version, a.created, a.expires_at);
    this.wake((expires + GRACE + 1) * 1000);
    return { artifact_id: id, doc_id: rec.id, version: rec.version, filename, format: fmt, media_type: FORMATS[fmt],
      size_bytes: size, sha256: a.sha256, expires_at: expires, download_url: this.link(base, a) };
  }

  /** artifacts.resolve + server.py's api_artifact: the download, or null for every failure (a plain 404). */
  async open(id: string, filename: string, expires: string, signature: string): Promise<{ body: ReadableStream<Uint8Array>; size: number; a: Artifact } | null> {
    if (!ID.test(id) || !/^[A-Za-z0-9_.-]{1,128}$/.test(filename) || !/^[0-9a-f]{64}$/.test(signature)) return null;
    const expiry = /^\s*[+-]?\d+\s*$/.test(expires ?? '') ? Number(expires) : NaN;
    if (!Number.isSafeInteger(expiry) || expiry <= nowS()) return null;
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(this.artifactSignature(id, filename, expiry)))) return null;
    const a = one<Artifact>(this.db, 'SELECT * FROM artifacts WHERE id=?', id);
    if (!a || a.filename !== filename || a.expires_at !== expiry) return null;
    const o = await this.store.get('artifacts/' + id);
    return o ? { ...o, a } : null;
  }

  // ------------------------------------------------------------------ a person's files (the History page)

  /** The person's files the service holds now: downloads with their links, and uploads waiting or imported. */
  list(owner: string, base: string): Record<string, unknown>[] {
    const now = nowS();
    const out: Record<string, unknown>[] = [];
    for (const a of all<Artifact>(this.db, 'SELECT * FROM artifacts WHERE owner=? AND expires_at>? ORDER BY created DESC', owner, now)) {
      out.push({ id: a.id, kind: a.format === 'png' ? 'picture' : 'download', filename: a.filename, format: a.format, size_bytes: a.size_bytes,
        sha256: a.sha256, created: Math.floor(a.created), expires_at: a.expires_at, download_url: this.link(base, a) });
    }
    for (const u of all<Upload>(this.db, 'SELECT * FROM uploads WHERE owner=? ORDER BY created DESC', owner)) {
      const expires = u.state === 'waiting' ? u.expires_at : u.state === 'received' ? u.keep_until! : u.imported_at! + KEEP;
      if (expires < now) continue;
      out.push({ id: u.id, kind: 'upload', filename: u.filename, state: u.state, size_bytes: u.size_bytes, sha256: u.sha256,
        created: u.created, expires_at: expires });
    }
    return out.sort((x, y) => (y.created as number) - (x.created as number));
  }

  /** Remove one of the person's own files before it expires. False when it is not theirs (or gone). */
  async remove(owner: string, id: string): Promise<boolean> {
    if (!ID.test(id)) return false;
    const a = one<Artifact>(this.db, 'SELECT * FROM artifacts WHERE id=? AND owner=?', id, owner);
    if (a) { await this.drop([a]); return true; }
    const u = one<Upload>(this.db, 'SELECT * FROM uploads WHERE id=? AND owner=? AND busy=0', id, owner);
    if (!u) return false;
    this.db.run('DELETE FROM uploads WHERE id=?', id);
    await this.store.delete(['uploads/' + id]);
    return true;
  }

  /** Everything of a person who is removed. */
  async forget(owner: string): Promise<void> {
    await this.drop(all<Artifact>(this.db, 'SELECT * FROM artifacts WHERE owner=?', owner));
    const ups = all<Upload>(this.db, 'SELECT id FROM uploads WHERE owner=?', owner);
    this.db.run('DELETE FROM uploads WHERE owner=?', owner);
    await this.store.delete(ups.map((u) => 'uploads/' + u.id));
  }

  private async drop(list: Artifact[]): Promise<void> {
    if (!list.length) return;
    for (const a of list) this.db.run('DELETE FROM artifacts WHERE id=?', a.id);
    await this.store.delete(list.map((a) => 'artifacts/' + a.id));
  }

  // ------------------------------------------------------------------ expiry

  /** Remove expired links, uploads and downloads (with a grace for a download or upload in flight). Returns the
   * time (ms) of the next expiry, or null when nothing is left. */
  async sweep(now = nowS()): Promise<number | null> {
    const dead = all<Upload>(this.db, `SELECT id FROM uploads WHERE busy=0 AND (
        (state='waiting' AND expires_at + ${GRACE} < ?) OR (state='received' AND keep_until < ?) OR (state='imported' AND imported_at + ${KEEP} < ?))`, now, now, now);
    // an upload whose request died without finishing is let go after the link's grace
    this.db.run(`UPDATE uploads SET busy=0 WHERE busy=1 AND state='waiting' AND expires_at + ${GRACE} * 2 < ?`, now);
    if (dead.length) {
      for (const u of dead) this.db.run('DELETE FROM uploads WHERE id=?', u.id);
      await this.store.delete(dead.map((u) => 'uploads/' + u.id));
    }
    await this.drop(all<Artifact>(this.db, 'SELECT * FROM artifacts WHERE expires_at < ?', now - GRACE));
    const next = one<{ t: number | null }>(this.db, `SELECT MIN(t) AS t FROM (
        SELECT expires_at + ${GRACE} AS t FROM artifacts
        UNION ALL SELECT CASE state WHEN 'waiting' THEN expires_at + ${GRACE} WHEN 'received' THEN keep_until ELSE imported_at + ${KEEP} END FROM uploads)`);
    return next?.t != null ? (next.t + 1) * 1000 : null;
  }

  /** R2 objects with no record (a restart in the middle of a write): removed once a day by the alarm. */
  async sweepLeftovers(): Promise<number> {
    const known = new Set([...all<{ id: string }>(this.db, 'SELECT id FROM uploads'), ...all<{ id: string }>(this.db, 'SELECT id FROM artifacts')].map((r) => r.id));
    const stray = (await this.store.list('')).filter((k) => !known.has(k.split('/').pop() ?? ''));
    await this.store.delete(stray);
    return stray.length;
  }

  /** How much is stored (for the cost report and the health check). */
  usage(): { uploads: number; upload_bytes: number; downloads: number; download_bytes: number } {
    const u = one<{ n: number; b: number | null }>(this.db, "SELECT COUNT(*) AS n, SUM(size_bytes) AS b FROM uploads WHERE state='received'")!;
    const a = one<{ n: number; b: number | null }>(this.db, 'SELECT COUNT(*) AS n, SUM(size_bytes) AS b FROM artifacts')!;
    return { uploads: u.n, upload_bytes: u.b ?? 0, downloads: a.n, download_bytes: a.b ?? 0 };
  }
}

/** Python's repr of a str (for the messages that quote one). */
function pyStr(s: string | null): string {
  if (s === null) return 'None';
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  return q + s.replaceAll('\\', '\\\\').replaceAll(q, '\\' + q).replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t') + q;
}
