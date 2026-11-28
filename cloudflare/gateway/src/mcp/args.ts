import { PyFloat } from '../pyjson';
// A tool call's arguments checked against the tool's input schema (contract/python-mcp.json), the way the Python
// server's pydantic models check them: required fields, types, Literal choices (enum), ge/le bounds (minimum,
// maximum), Optional (anyOf with null), lists and dicts. Unknown arguments are ignored and missing ones get their
// default, as pydantic does. A failure answers like the Python server: a tool result with isError and
// "Error executing tool <name>: <n> validation error(s) for <name>Arguments ...". The wording of each line follows
// pydantic's; a value is shown with Python's repr where that is simple (numbers, strings, booleans, None).

export type Schema = {
  type?: string;
  anyOf?: Schema[];
  enum?: unknown[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  minimum?: number;
  maximum?: number;
  default?: unknown;
};

type Problem = { loc: string; msg: string; type: string; input: unknown };

function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  if (typeof v === 'string') return "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  if (Array.isArray(v)) return '[' + v.map(pyRepr).join(', ') + ']';
  if (typeof v === 'object') return '{' + Object.entries(v as object).map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(', ') + '}';
  return String(v);
}

function pyType(v: unknown): string {
  if (v === null || v === undefined) return 'NoneType';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (typeof v === 'string') return 'str';
  if (Array.isArray(v)) return 'list';
  return 'dict';
}

/** The value checked and converted as pydantic (lax mode) would, or problems. */
function check(s: Schema, v: unknown, loc: string, out: Problem[]): unknown {
  if (s.anyOf) {
    // Optional[X]: None, else the first branch that takes it (pydantic tries them in order)
    if (v === null && s.anyOf.some((b) => b.type === 'null')) return null;
    let last: Problem[] = [];
    for (const b of s.anyOf) {
      if (b.type === 'null') continue;
      const p: Problem[] = [];
      const r = check(b, v, loc, p);
      if (!p.length) return r;
      last = p;
    }
    out.push(...last);
    return v;
  }
  if (s.enum) {
    if (s.enum.some((e) => e === v)) return v;
    const opts = s.enum.map((e) => pyRepr(e));
    const choice = opts.length > 1 ? opts.slice(0, -1).join(', ') + ' or ' + opts[opts.length - 1] : opts[0];
    out.push({ loc, msg: `Input should be ${choice}`, type: 'literal_error', input: v });
    return v;
  }
  switch (s.type) {
    case 'string':
      if (typeof v !== 'string') { out.push({ loc, msg: 'Input should be a valid string', type: 'string_type', input: v }); return v; }
      return v;
    case 'boolean':
      if (typeof v === 'boolean') return v;
      if (v === 0 || v === 1) return v === 1;
      if (typeof v === 'string' && /^(true|false|yes|no|on|off|1|0|t|f|y|n)$/i.test(v)) return /^(true|yes|on|1|t|y)$/i.test(v);
      out.push({ loc, msg: 'Input should be a valid boolean', type: 'bool_type', input: v });
      return v;
    case 'integer': {
      let n: number | undefined;
      if (typeof v === 'number' && Number.isInteger(v)) n = v;
      else if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) n = Number(v);
      if (n === undefined || typeof v === 'boolean') {
        const fraction = typeof v === 'number' && !Number.isInteger(v);
        out.push({ loc, msg: fraction ? 'Input should be a valid integer, got a number with a fractional part' : 'Input should be a valid integer',
                   type: fraction ? 'int_from_float' : 'int_type', input: v });
        return v;
      }
      return bounds(s, n, loc, out);
    }
    case 'number': {
      let n: number | undefined;
      if (typeof v === 'number') n = v;
      else if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) n = Number(v);
      if (n === undefined || typeof v === 'boolean') { out.push({ loc, msg: 'Input should be a valid number', type: 'float_type', input: v }); return v; }
      return new PyFloat(bounds(s, n, loc, out));  // a float in Python: 10 arrives as 10.0
    }
    case 'array': {
      if (!Array.isArray(v)) { out.push({ loc, msg: 'Input should be a valid list', type: 'list_type', input: v }); return v; }
      return s.items ? v.map((x, i) => check(s.items!, x, `${loc}.${i}`, out)) : v;
    }
    case 'object': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        out.push({ loc, msg: 'Input should be a valid dictionary', type: 'dict_type', input: v });
        return v;
      }
      if (s.additionalProperties && typeof s.additionalProperties === 'object') {
        const sub = s.additionalProperties;
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, check(sub, x, `${loc}.${k}`, out)]));
      }
      return v;
    }
    case 'null':
      if (v !== null) out.push({ loc, msg: 'Input should be None', type: 'none_required', input: v });
      return null;
    default:
      return v;  // no type: anything (pydantic's Any)
  }
}

function bounds(s: Schema, n: number, loc: string, out: Problem[]): number {
  if (s.minimum !== undefined && n < s.minimum) out.push({ loc, msg: `Input should be greater than or equal to ${s.minimum}`, type: 'greater_than_equal', input: n });
  if (s.maximum !== undefined && n > s.maximum) out.push({ loc, msg: `Input should be less than or equal to ${s.maximum}`, type: 'less_than_equal', input: n });
  return n;
}

export type Checked = { ok: true; args: Record<string, unknown> } | { ok: false; message: string };

/** The arguments with defaults filled in, or the error text the Python server gives. */
export function checkArgs(tool: string, schema: Schema, given: unknown): Checked {
  const input = (given && typeof given === 'object' && !Array.isArray(given) ? given : {}) as Record<string, unknown>;
  const problems: Problem[] = [];
  const args: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    if (name in input && input[name] !== undefined) args[name] = check(prop, input[name], name, problems);
    else if (schema.required?.includes(name)) problems.push({ loc: name, msg: 'Field required', type: 'missing', input });
    else args[name] = typeof prop.default === 'number' && prop.type === 'number' ? new PyFloat(prop.default) : structuredClone(prop.default ?? null);
  }
  if (!problems.length) return { ok: true, args };
  const n = problems.length;
  const lines = problems.map((p) => `${p.loc}\n  ${p.msg} [type=${p.type}, input_value=${pyRepr(p.input)}, input_type=${pyType(p.input)}]\n`
    + `    For further information visit https://errors.pydantic.dev/2.13/v/${p.type}`);
  return { ok: false, message: `Error executing tool ${tool}: ${n} validation error${n > 1 ? 's' : ''} for ${tool}Arguments\n${lines.join('\n')}` };
}
