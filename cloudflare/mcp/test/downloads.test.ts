import { describe, expect, it } from 'vitest';
import { handleDownload } from '../src/downloads';

function bucket(files: Record<string, string>) {
  const got: string[] = [];
  return {
    got,
    async get(key: string) {
      got.push(key);
      const v = files[key];
      return v === undefined ? null : { body: new Response(v).body as ReadableStream, size: v.length, etag: 'e1' };
    },
    async head(key: string) {
      got.push(key);
      const v = files[key];
      return v === undefined ? null : { size: v.length, etag: 'e1' };
    },
  };
}

const B = 'https://kevos-cad.example.workers.dev';

describe('downloads', () => {
  it('serves the installer and its checksum from downloads/ in R2', async () => {
    const b = bucket({ 'downloads/KEVOS-CAD-x64.msi': 'MSI', 'downloads/KEVOS-CAD-x64.msi.sha256': 'abc  KEVOS-CAD-x64.msi\n' });
    const r = (await handleDownload(new Request(`${B}/downloads/KEVOS-CAD-x64.msi`), b))!;
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('MSI');
    expect(r.headers.get('content-type')).toBe('application/x-msi');
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="KEVOS-CAD-x64.msi"');
    const s = (await handleDownload(new Request(`${B}/downloads/KEVOS-CAD-x64.msi.sha256`), b))!;
    expect(s.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    const h = (await handleDownload(new Request(`${B}/downloads/KEVOS-CAD-x64.msi`, { method: 'HEAD' }), b))!;
    expect(h.status).toBe(200);
    expect(h.headers.get('content-length')).toBe('3');
  });

  it('is not a way into the data store', async () => {
    const b = bucket({ 'data/users.json': 'secret' });
    for (const p of ['/downloads/../data/users.json', '/downloads/%2e%2e/data/users.json', '/downloads/data/users.json', '/downloads/', '/downloads/.env']) {
      // the URL parser folds "..": such a path is not under /downloads/ any more and goes to the server
      const r = await handleDownload(new Request(`${B}${p}`), b);
      expect(r === null || r.status === 404).toBe(true);
    }
    expect(b.got.every((k) => k.startsWith('downloads/'))).toBe(true);
  });

  it('leaves other paths to the server and refuses writes', async () => {
    const b = bucket({});
    expect(await handleDownload(new Request(`${B}/download/solidworks`), b)).toBeNull();
    expect(await handleDownload(new Request(`${B}/mcp`), b)).toBeNull();
    const r = (await handleDownload(new Request(`${B}/downloads/x.msi`, { method: 'PUT', body: 'x' }), b))!;
    expect(r.status).toBe(405);
  });
});
