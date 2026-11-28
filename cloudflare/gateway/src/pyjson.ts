// JSON the way the Python server writes it, so a tool's text is the same byte for byte (Option B's contract).
//
// The Python tools answer with json.dumps(obj): separators ", " and ": ", every non-ASCII character escaped as \uXXXX,
// and a float written as Python's repr (1.0, 1e-05, 1e+16), an integer without a decimal point. JSON.stringify differs
// in all three, and JSON.parse forgets whether a number was 12 or 12.0. So the gateway reads the add-in's JSON with
// `parse` (a float stays a PyFloat) and writes tool text with `dumps`.

/** A JSON number that was written with a fraction or an exponent: Python reads it as a float. */
export class PyFloat {
  constructor(readonly value: number) {}
  /** JSON.stringify writes the number (the add-in reads 2 and 2.0 alike). */
  toJSON(): number { return this.value; }
}

export type PyValue = null | boolean | number | bigint | string | PyFloat | PyValue[] | { [k: string]: PyValue };

/** A float in Python's repr: the shortest round-trip digits, scientific below 1e-4 and from 1e16. */
export function floatRepr(x: number): string {
  if (Number.isNaN(x)) return 'NaN';
  if (x === Infinity) return 'Infinity';
  if (x === -Infinity) return '-Infinity';
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const sign = x < 0 ? '-' : '';
  // digits and exponent of the shortest representation
  const [mant, expPart] = Math.abs(x).toExponential().split('e');
  const digits = mant.replace('.', '');
  const exp = Number(expPart);  // value = 0.d1d2... x 10^(exp+1) = d1.d2... x 10^exp
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const e = exp < 0 ? `-${String(-exp).padStart(2, '0')}` : `+${String(exp).padStart(2, '0')}`;
    return `${sign}${m}e${e}`;
  }
  if (exp < 0) return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
  const intLen = exp + 1;
  if (digits.length <= intLen) return `${sign}${digits}${'0'.repeat(intLen - digits.length)}.0`;
  return `${sign}${digits.slice(0, intLen)}.${digits.slice(intLen)}`;
}

function quote(s: string, asciiOnly: boolean): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ch = s[i];
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (c < 0x20 || (asciiOnly && c > 0x7e)) out += '\\u' + c.toString(16).padStart(4, '0');
    else out += ch;
  }
  return out + '"';
}

function write(v: unknown, asciiOnly: boolean, itemSep: string, keySep: string): string {
  if (v === null || v === undefined) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v instanceof PyFloat) return floatRepr(v.value);
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') {
    // a JS number made by the gateway: an integer is a Python int, anything else a float
    return Number.isInteger(v) && Math.abs(v) < 2 ** 53 ? String(v) : floatRepr(v);
  }
  if (typeof v === 'string') return quote(v, asciiOnly);
  if (Array.isArray(v)) return '[' + v.map((x) => write(x, asciiOnly, itemSep, keySep)).join(itemSep) + ']';
  if (typeof v === 'object') {
    const parts: string[] = [];
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === undefined) continue;
      parts.push(quote(k, asciiOnly) + keySep + write(x, asciiOnly, itemSep, keySep));
    }
    return '{' + parts.join(itemSep) + '}';
  }
  throw new TypeError(`cannot write ${typeof v} as JSON`);
}

/** Python's json.dumps(obj): what every tool answers with. */
export function dumps(v: unknown): string {
  return write(v, true, ', ', ': ');
}

/** The MCP library's compact envelope (pydantic's model_dump_json): no spaces, UTF-8 kept. */
export function compact(v: unknown): string {
  return write(v, false, ',', ':');
}

/** JSON.parse that keeps a float a float (12.0 stays 12.0 when written again) and big integers exact. */
export function parse(text: string): PyValue {
  let i = 0;
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const fail = (what: string): never => { throw new SyntaxError(`${what} at position ${i}`); };
  const value = (): PyValue => {
    ws();
    const ch = text[i];
    if (ch === '{') {
      i++;
      const o: Record<string, PyValue> = {};
      ws();
      if (text[i] === '}') { i++; return o; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('expected a key');
        const k = str();
        ws();
        if (text[i++] !== ':') fail('expected ":"');
        o[k] = value();
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return o; }
        fail('expected "," or "}"');
      }
    }
    if (ch === '[') {
      i++;
      const a: PyValue[] = [];
      ws();
      if (text[i] === ']') { i++; return a; }
      for (;;) {
        a.push(value());
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return a; }
        fail('expected "," or "]"');
      }
    }
    if (ch === '"') return str();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    if (text.startsWith('NaN', i)) { i += 3; return new PyFloat(NaN); }
    if (text.startsWith('Infinity', i)) { i += 8; return new PyFloat(Infinity); }
    if (text.startsWith('-Infinity', i)) { i += 9; return new PyFloat(-Infinity); }
    const m = /^-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
    if (!m) fail('unexpected character');
    i += m![0].length;
    if (m![1] || m![2]) return new PyFloat(Number(m![0]));
    const n = Number(m![0]);
    return Number.isSafeInteger(n) ? n : BigInt(m![0]);
  };
  const str = (): string => {
    i++;  // the opening quote
    let out = '';
    for (;;) {
      const ch = text[i++];
      if (ch === undefined) fail('unterminated string');
      if (ch === '"') return out;
      if (ch === '\\') {
        const e = text[i++];
        if (e === 'u') { out += String.fromCharCode(parseInt(text.slice(i, i + 4), 16)); i += 4; }
        else out += ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[e] ?? fail('bad escape');
      } else out += ch;
    }
  };
  const v = value();
  ws();
  if (i !== text.length) fail('extra data');
  return v;
}

/** A plain JS value (numbers as numbers) from a parsed one, for code that only reads it. */
export function plain(v: PyValue): unknown {
  if (v instanceof PyFloat) return v.value;
  if (typeof v === 'bigint') return Number(v);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}
