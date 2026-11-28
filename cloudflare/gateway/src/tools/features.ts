// The feature check and the sketch solving that sw_add_features and sw_batch do before anything is sent to
// SOLIDWORKS: opensketch/features.validate (the registry, exported with Python's own texts into the contract) and
// sw_tools._solve with the same solver (opensketch/solver/solver.js, imported as it is).

import contract from '../../contract/python-mcp.json';
// @ts-expect-error: the solver is plain JavaScript (opensketch/solver/solver.js), shared with the Python server
import { solveSketch } from '../../../../opensketch/solver/solver.js';

type Param = { name: string; kind: string; required: boolean; default: unknown; when: Record<string, unknown> | null; min: number | null; max: number | null;
  min_text: string | null; max_text: string | null; options: unknown[] | null; options_text: string | null; describe: string };
const REG = (contract as unknown as { registry: { types: Record<string, Param[]>; other_types: string[]; known: string; pattern_max: number } }).registry;

const isNum = (v: unknown) => typeof v === 'number';
const isV3 = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(isNum);
const missing = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
const PLANE_DOC = '{"ref": "Front Plane"|"Top Plane"|"Right Plane"|<plane or sketch feature id>} or a planar face '
  + '{"type": "face"|"fixed", "origin": [x,y,z], "normal": [x,y,z], "xdir": [x,y,z]}';

export function pyRepr(v: unknown): string {
  if (typeof v === 'string') return v.includes("'") && !v.includes('"') ? `"${v}"` : `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  return String(v);
}

function active(p: Param, feat: Record<string, unknown>, params: Param[]): boolean {
  if (!p.when) return true;
  for (const [k, want] of Object.entries(p.when)) {
    const q = params.find((x) => x.name === k);
    const have = k in feat ? feat[k] : q ? q.default : null;
    if (Array.isArray(want) ? !want.some((w) => w === have) : have !== want) return false;
  }
  return true;
}

function checkValue(p: Param, v: unknown): string | null {
  const k = p.kind;
  if (['length', 'angle', 'number', 'int'].includes(k)) {
    if (!isNum(v)) return 'must be a number';
    const n = v as number;
    if (k === 'int' && Math.trunc(n) !== n) return 'must be a whole number';
    if (p.min !== null && n < p.min) return `must be at least ${p.min_text}`;
    if (p.max !== null && n > p.max) return `must be at most ${p.max_text}`;
  } else if (k === 'bool') {
    if (typeof v !== 'boolean') return 'must be true or false';
  } else if (['string', 'sketch', 'sketch_line'].includes(k)) {
    if (typeof v !== 'string' || !v) return 'must be a non-empty string';
  } else if (k === 'enum') {
    if (!(p.options ?? []).some((o) => o === v)) return 'must be one of ' + p.options_text;
  } else if (k === 'axis') {
    const o = v as Record<string, unknown>;
    if (!(typeof v === 'string' && ['X', 'Y', 'Z'].includes(v.toUpperCase()))
        && !(v && typeof v === 'object' && !Array.isArray(v) && isV3(o.dir) && (o.dir as number[]).some(Boolean) && (o.origin === null || o.origin === undefined || isV3(o.origin)))) {
      return 'must be "X", "Y", "Z" or {"origin": [x,y,z], "dir": [x,y,z]} (origin defaults to the part origin)';
    }
  } else if (k === 'plane') {
    const o = v as Record<string, unknown>;
    if (!v || typeof v !== 'object' || Array.isArray(v) || !(o.ref || (isV3(o.origin) && isV3(o.normal)))) return 'must be ' + PLANE_DOC;
  } else if (k === 'faces') {
    if (!Array.isArray(v) || !v.every((x) => x && typeof x === 'object' && isV3((x as Record<string, unknown>).center))) return 'must be a list of {"center": [x,y,z], "normal": [x,y,z]}';
  } else if (k === 'edges') {
    if (!Array.isArray(v) || !v.every((x) => x && typeof x === 'object' && isV3((x as Record<string, unknown>).mid))) return 'must be a list of {"mid": [x,y,z]}';
  } else if (k === 'features') {
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return 'must be a list of feature ids';
  } else if (k === 'direction') {
    if (!(typeof v === 'string' && ['X', 'Y', 'Z'].includes(v.toUpperCase())) && !(v && typeof v === 'object' && !Array.isArray(v) && ('edge' in v || 'vector' in v))) {
      return 'must be "X", "Y", "Z", {"edge": {"mid": [x,y,z]}} or {"vector": [x,y,z]}';
    }
  } else if (k === 'object') {
    if (v !== null && v !== undefined && (typeof v !== 'object' || Array.isArray(v))) return 'must be an object';
  }
  return null;
}

/** features.validate: readable problems with one feature's input (empty when fine). */
export function validate(feat: unknown): string[] {
  if (!feat || typeof feat !== 'object' || Array.isArray(feat)) return ['each feature must be an object'];
  const f = feat as Record<string, unknown>;
  const t = f.type as string;
  const label = (f.name || f.id || t || 'feature') as string;
  if (REG.other_types.includes(t)) return [];
  const params = REG.types[t];
  if (!params) return [`${label}: unknown feature type ${pyRepr(t)}; known types: ${REG.known}`];
  const out: string[] = [];
  for (const p of params) {
    if (!active(p, f, params)) continue;
    const v = f[p.name];
    if (missing(v)) { if (p.required) out.push(`${label}: ${p.name} is required (${p.describe})`); continue; }
    const why = checkValue(p, v);
    if (why) out.push(`${label}: ${p.name} ${why}`);
  }
  if (t === 'linear_pattern' || t === 'circular_pattern') {
    const n = (x: unknown, d: number) => { const v = Number(x ?? d); return Number.isFinite(v) ? Math.trunc(v) : NaN; };
    let total = n(f.count || 1, 1) * (t === 'linear_pattern' && f.direction2 ? n(f.count2 || 2, 2) : 1);
    if (Number.isNaN(total)) total = 0;
    if (total > REG.pattern_max) out.push(`${label}: makes ${total} instances; a pattern can make at most ${REG.pattern_max}`);
  }
  return out;
}

/** solve_cli.mjs for one batch of sketches: {id: {dof, status, solved, conflicts, under[, entities][, error]}} */
export function solveSketches(sketches: Record<string, unknown>[], entities: boolean): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const s of sketches) {
    const sketch = { entities: structuredClone((s.entities as unknown[]) ?? []), constraints: structuredClone((s.constraints as unknown[]) ?? []) };
    try {
      const r = solveSketch(sketch);
      const under: string[] = [];
      for (const [id, state] of r.entityState as Map<string, string>) {
        const e = (sketch.entities as Record<string, unknown>[]).find((x) => x.id === id);
        if (state === 'under' && e && !e.ref && e.type !== 'point') under.push(id);
      }
      const row: Record<string, unknown> = { dof: r.dof, status: r.status, solved: r.ok, conflicts: [...r.conflicts], under };
      if (r.error) row.error = r.error;
      if (entities) row.entities = sketch.entities;
      out[s.id as string] = row;
    } catch (e) {
      out[s.id as string] = { error: String(e) };
    }
  }
  return out;
}

/** sw_tools._solve: (features with solved coordinates, input problems, per-sketch solver notes). */
export function solve(feats: unknown[]): [Record<string, unknown>[], string[], Record<string, unknown>] {
  const problems: string[] = [];
  const out = structuredClone(feats) as Record<string, unknown>[];
  for (const f of out) {
    problems.push(...validate(f));
    if (f && typeof f === 'object' && f.type === 'sketch') {
      const ents = f.entities;
      if (!Array.isArray(ents) || !ents.length) problems.push(`${f.name || f.id || 'sketch'}: a sketch needs entities`);
    }
  }
  const sks = out.filter((f) => f && typeof f === 'object' && f.type === 'sketch' && Array.isArray(f.entities));
  const notes: Record<string, unknown> = {};
  if (sks.length && !problems.length) {
    const solved = solveSketches(sks.map((s) => ({ id: s.id, entities: s.entities ?? [], constraints: s.constraints ?? [] })), true);
    for (const f of sks) {
      const r = solved[f.id as string] ?? {};
      if (r.error) { problems.push(`${f.name || f.id}: the sketch cannot be solved (${r.error})`); continue; }
      if (r.status === 'over' || (Array.isArray(r.conflicts) && r.conflicts.length)) {
        problems.push(`${f.name || f.id}: over defined (conflicting: ${pyList(r.conflicts)})`);
        continue;
      }
      if (r.entities) f.entities = r.entities;
      notes[f.id as string] = Object.fromEntries(['dof', 'status', 'under'].filter((k) => r[k] !== undefined && r[k] !== null).map((k) => [k, r[k]]));
    }
  }
  return [out, problems, notes];
}

function pyList(v: unknown): string {
  return Array.isArray(v) ? '[' + v.map((x) => (typeof x === 'string' ? `'${x}'` : String(x))).join(', ') + ']' : pyRepr(v);
}
