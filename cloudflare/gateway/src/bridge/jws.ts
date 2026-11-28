// ES256 JWS and JWK for the bridge protocol (docs/BRIDGE-PROTOCOL.md): devicebridge.py's crypto on WebCrypto.
// A compact JWS is base64url(header).base64url(payload).base64url(r || s); WebCrypto's ECDSA signature is r || s
// already (the Python server converts from DER). Header and payload are the Python server's canonical JSON (sorted
// keys, no spaces, UTF-8 kept), so a thumbprint, a hash or a signature is the same on both servers.

import { createHash } from 'node:crypto';
import { PyFloat, type PyValue } from '../pyjson';

export function b64u(data: Uint8Array | string): string {
  return Buffer.from(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).toString('base64url');
}

export function b64uDec(s: string): Uint8Array {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  return new Uint8Array(Buffer.from(s, 'base64url'));
}

/** json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False) */
export function canon(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v instanceof PyFloat) {
    return canonFloat(v.value);
  }
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 2 ** 53 ? String(v) : canonFloat(v);
  if (typeof v === 'string') return JSON.stringify(v).replace(/[  ]/g, (c) => c);  // JSON.stringify keeps UTF-8 as Python does
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  const o = v as Record<string, unknown>;
  return '{' + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canon(o[k])).join(',') + '}';
}

function canonFloat(x: number): string {
  // Python's float repr (the same rule as pyjson.floatRepr)
  // imported lazily to keep this file small
  return floatRepr(x);
}

import { floatRepr } from '../pyjson';

export const sha256Hex = (data: Uint8Array | string) => createHash('sha256').update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest('hex');

export type Jwk = { kty: string; crv: string; x: string; y: string; d?: string; kid?: string; alg?: string; use?: string };

/** RFC 7638 JWK thumbprint */
export function thumbprint(jwk: Jwk): string {
  return b64u(createHash('sha256').update(canon({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest());
}

/** A P-256 public key from a JWK; anything else is refused (WebCrypto refuses points off the curve). */
export async function publicKey(jwk: unknown): Promise<CryptoKey> {
  const j = jwk as Jwk;
  if (!j || typeof j !== 'object' || j.kty !== 'EC' || j.crv !== 'P-256') throw new Error('The key must be an EC P-256 JWK.');
  if (b64uDec(j.x ?? '').length !== 32 || b64uDec(j.y ?? '').length !== 32) throw new Error("The key's x and y must be 32 bytes each.");
  return crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
}

export function jwsParts(compact: string, max = 4 * 1024 * 1024): { header: Record<string, unknown>; payload: Uint8Array; input: Uint8Array; sig: Uint8Array } {
  if (typeof compact !== 'string' || compact.length > max || compact.split('.').length !== 3) throw new Error('not a compact JWS');
  const [h, p, s] = compact.split('.');
  const header = JSON.parse(Buffer.from(b64uDec(h)).toString('utf8'));
  if (!header || typeof header !== 'object' || Array.isArray(header)) throw new Error('bad JWS header');
  return { header, payload: b64uDec(p), input: new TextEncoder().encode(h + '.' + p), sig: b64uDec(s) };
}

export async function jwsVerify(compact: string, key: CryptoKey): Promise<{ header: Record<string, unknown>; payload: Uint8Array }> {
  const { header, payload, input, sig } = jwsParts(compact);
  if (header.alg !== 'ES256' || sig.length !== 64) throw new Error('only ES256 is accepted');
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, input);
  if (!ok) throw new Error('signature does not verify');
  return { header, payload };
}

export async function jwsSign(key: CryptoKey, header: Record<string, unknown>, payload: string): Promise<string> {
  const input = b64u(canon(header)) + '.' + b64u(payload);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
  return input + '.' + b64u(new Uint8Array(sig));
}

/** The gateway's command key: made once, kept as a JWK (with d) in the database; a Python server's PEM imports. */
export class SigningKey {
  private priv: CryptoKey | null = null;
  private jwk: Jwk | null = null;

  constructor(private readonly load: () => string | undefined, private readonly store: (jwkJson: string) => void) {}

  async ready(): Promise<void> {
    if (this.priv) return;
    let saved = this.load();
    if (!saved) {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
      saved = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
      this.store(saved);
    }
    const j = JSON.parse(saved) as Jwk;
    this.priv = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, d: j.d, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const pub: Jwk = { kty: 'EC', crv: 'P-256', x: j.x, y: j.y };
    this.jwk = { ...pub, kid: thumbprint(pub), alg: 'ES256', use: 'sig' };
  }

  /** gateway_jwk(): the public key with its kid. */
  get publicJwk(): Jwk {
    if (!this.jwk) throw new Error('the signing key is not loaded');
    return this.jwk;
  }

  /** sign_message(payload, typ) */
  async sign(payload: unknown, typ: string): Promise<string> {
    await this.ready();
    return jwsSign(this.priv!, { alg: 'ES256', typ, kid: this.jwk!.kid }, canon(payload));
  }
}

/** A Python server's bridge-signing-key.pem (PKCS8 P-256) as the JWK this gateway keeps (for an import). */
export async function jwkFromPem(pem: string): Promise<string> {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const k = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  return JSON.stringify(await crypto.subtle.exportKey('jwk', k));
}

export type { PyValue };
