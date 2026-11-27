// Public downloads of JOGIN CAD for SOLIDWORKS: GET or HEAD /downloads/<name> answers the R2 object downloads/<name>
// (the installer, its .sha256 and the release record), without starting the server. The repositories and their
// releases are private, so this is where people and the Companion's updater fetch the installer. Files are put there
// by the owner (README, "Publish the installer"); the server never writes this prefix (src/persist.ts takes data/ only).

export const PREFIX = '/downloads/';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface Bucket {
  get(key: string): Promise<{ body: ReadableStream; size: number; etag?: string; uploaded?: Date } | null>;
  head(key: string): Promise<{ size: number; etag?: string; uploaded?: Date } | null>;
}

function typeOf(name: string): string {
  if (name.endsWith('.msi')) return 'application/x-msi';
  if (name.endsWith('.zip')) return 'application/zip';
  if (name.endsWith('.json')) return 'application/json';
  return 'text/plain; charset=utf-8';
}

/** The answer for a /downloads/ path, or null when the path is not one. */
export async function handleDownload(request: Request, bucket: Bucket): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PREFIX)) return null;
  const name = url.pathname.slice(PREFIX.length);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  if (!NAME.test(name) || name.includes('..')) return new Response('not found', { status: 404 });
  const key = `downloads/${name}`;
  const full = request.method === 'HEAD' ? null : await bucket.get(key);
  const o = full ?? (request.method === 'HEAD' ? await bucket.head(key) : null);
  if (!o) return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  const headers: Record<string, string> = {
    'content-type': typeOf(name),
    'content-length': String(o.size),
    // the stable names change with every release
    'cache-control': 'public, max-age=300',
    'x-content-type-options': 'nosniff',
  };
  if (name.endsWith('.msi') || name.endsWith('.zip')) headers['content-disposition'] = `attachment; filename="${name}"`;
  if (o.etag) headers.etag = `"${o.etag}"`;
  return new Response(full ? full.body : null, { status: 200, headers });
}
