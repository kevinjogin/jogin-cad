// The 31 MCP tools of the gateway, by name (names, descriptions and schemas come from contract/python-mcp.json).
// Each answers what opensketch/sw_tools.py answers; the text is Python's json.dumps (src/pyjson.ts).
//
// B1: the guide, the computers' list, status, command status and cancel. B3: every SOLIDWORKS command the gateway
// relays (documents, features with the registry check and the sketch solver, batches, edits, parameters, assemblies,
// drawings, screenshots). B4: the kernel tools, in the KEVOS CAD Engine on the computer. B5: files in and out
// (request_upload, sw_import, sw_export, and the download link of every picture), kept in R2 (src/files.ts).

import { dumps, parse, PyFloat } from '../pyjson';
import { ArtifactError, b64decodeStrict, checkFilename, FORMATS, MAX_IMPORT_BYTES, shellQuote, UploadError, type Source } from '../files';
import { TOOLS, text, textResult, type Content, type ToolFn, type ToolResult } from '../mcp/protocol';
import { pyRepr, solve } from './features';
import contract from '../../contract/python-mcp.json';

const GUIDE: string = (contract as unknown as { guide: { structuredContent: { result: string } } }).guide.structuredContent.result;

/** swbridge.NOT_CONNECTED */
export const NOT_CONNECTED = 'SOLIDWORKS is not connected. On the computer: check that the Companion is running and that '
  + 'SOLIDWORKS is open with the add-in loaded (its tab and task pane). Without the Companion, open KEVOS CAD > Status '
  + 'in SOLIDWORKS and connect. The setup steps are on the KEVOS CAD dashboard.';

const NO_DEVICE_NOTE = 'No computer is registered yet. Install KEVOS CAD for SOLIDWORKS on the SOLIDWORKS computer; its '
  + 'Companion opens this site to add the computer.';

/** A file SOLIDWORKS sent with a result. */
export interface ResultFile { name: string; size: number; bytes(): Promise<Uint8Array>; chunks?(): AsyncIterable<Uint8Array> }

/** One command's outcome as swbridge.call gives it: the body {ok, result, error, code} and the files. */
export type CallOutcome = [Record<string, unknown>, Record<string, ResultFile>];

/** A command that did not reach SOLIDWORKS or did not come back (swbridge.BridgeError). */
export class RelayError extends Error {
  constructor(message: string, readonly code: string | null = null) { super(message); }
}

/** What the tools need from the gateway for one signed-in person (the Durable Object gives it). */
export interface Services {
  listDevices(): Record<string, unknown>[];
  directLink(): { connected: boolean; machine?: unknown; version?: unknown; sw_version?: unknown };
  status(device: string | null): Record<string, unknown>;
  commandRecord(id: string): Record<string, unknown> | null;
  cancel(id: string): Promise<Record<string, unknown> | null>;
  /** swbridge.call for this person (throws RelayError). */
  call?(op: string, args: Record<string, unknown>, timeout: number, blobs: Record<string, string> | null, device: string | null, tool: string): Promise<CallOutcome>;
  /** swbridge.addin_too_old */
  addinTooOld?(needed: string, what: string, device: string | null): string | null;
  /** swbridge.await_link (what _routed does before each tool that reaches SOLIDWORKS) */
  awaitLink?(device: string | null): Promise<void>;
  /** Can an `engine` command go to the computer `device` names (or the one picked)? Its context, or why not
   * (docs/BRIDGE-PROTOCOL.md, section 10). */
  engine?(device: string | null): EngineRoute;
  /** This person's files (src/files.ts), with the caller's own address of the service for the links. */
  files?: FileService;
}

/** What the file tools may do for one person. */
export interface FileService {
  requestUpload(filename: string, sizeBytes: number | null): Promise<Record<string, unknown>>;
  take(uploadId: string): Promise<[Uint8Array, { filename: string }]>;
  markImported(uploadId: string, docId: string): Promise<void>;
  publish(src: Source, fmt: string, name: string): Promise<Record<string, unknown>>;
  /** swbridge.add_blob / drop_blob: a file kept for SOLIDWORKS to fetch. */
  addBlob(data: Uint8Array, filename: string): Promise<string>;
  dropBlob(blobId: string): Promise<void>;
}

/** A file SOLIDWORKS (or the engine) sent, as a source to publish without holding it whole when it is big. */
const sourceOfFile = (f: ResultFile): Source => ({
  size: f.size,
  chunks: f.chunks ? () => f.chunks!() : async function* () { yield await f.bytes(); },
});

export type EngineRoute = { ok: true; context: Record<string, unknown> } | { ok: false; message: string; code: string | null };

/** The kernel tools the KEVOS CAD Engine runs on the SOLIDWORKS computer, and how long a job may take. */
export const ENGINE_TOOLS: Record<string, number> = {
  sw_body_topology: 600, sw_measure_items: 600, sw_preview: 600, sw_check_interference: 600, sw_find_mate_candidates: 600,
  sw_standard_part: 600, sw_selftest: 900,
};
const PREDICT_TIMEOUT = 600;

const json = (obj: unknown, isError = false): ToolResult => text(dumps(obj), isError);
const DEFAULT_TIMEOUT = 240;
export const DRAWINGS_FROM = '0.9.1';
export const DRAWING_API_FROM = '0.10.0';
export const DEFAULT_NOTES = ['NOTES:', '1. ALL DIMENSIONS IN MILLIMETRES.', '2. DO NOT SCALE DRAWING.', '3. REMOVE BURRS AND SHARP EDGES.', '4. GENERAL TOLERANCES: ISO 2768-m.'];
const SCALE = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/;
const NO_FILES = 'is not available in this version of the service yet.';

const DRAWING_ACTIONS: Record<string, [string[], string[]]> = {
  view: [['orientation', 'at'], ['model']], projected: [['from', 'at'], []],
  section: [['view', 'place'], ['direction', 'label', 'flip', 'through', 'sheet_point', 'fraction']],
  detail: [['view', 'place'], ['radius', 'scale', 'label', 'through', 'sheet_point', 'fraction']],
  move: [['view', 'to'], []], scale: [['view', 'scale'], []], display: [['view', 'style'], []], delete: [['view'], []],
  rename: [['view', 'name'], []], dimensions: [[], ['view']], arrange_dimensions: [[], []], centre_marks: [[], ['view']],
  note: [['text', 'at'], ['height']], properties: [['set'], []], sheet: [[], ['scale', 'projection']], bom: [['view', 'at'], ['type', 'balloons']],
};
const CHOICES: Record<string, string[]> = {
  orientation: ['front', 'top', 'right', 'left', 'bottom', 'back', 'isometric'], direction: ['horizontal', 'vertical'],
  style: ['hidden_removed', 'hidden_visible', 'wireframe', 'shaded', 'shaded_edges'], projection: ['third', 'first'], type: ['top', 'parts', 'indented'],
};

// isinstance(x, (int, float)): a bool is an int in Python
const isNum = (x: unknown) => typeof x === 'number' || typeof x === 'boolean';
const has = (o: object, k: unknown) => typeof k === 'string' && Object.hasOwn(o, k);
const scaleOf = (m: RegExpExecArray) => [new PyFloat(Number(m[1])), new PyFloat(Number(m[2]))];

/** sw_tools._drawing_action: the action checked (scale as two floats), or the problem with the Python text. */
function drawingAction(i: number, a: unknown): [Record<string, unknown> | null, string | null] {
  if (!a || typeof a !== 'object' || Array.isArray(a) || !has(DRAWING_ACTIONS, (a as Record<string, unknown>).do)) {
    return [null, `action ${i + 1}: do must be one of ${Object.keys(DRAWING_ACTIONS).join(', ')}`];
  }
  const act = a as Record<string, unknown>;
  const d = act.do as string;
  const [need, may] = DRAWING_ACTIONS[d];
  const keys = Object.keys(act).filter((k) => k !== 'do');
  const lacking = need.filter((k) => !keys.includes(k)).sort();
  if (lacking.length) return [null, `action ${i + 1} (${d}): needs ${lacking.join(', ')}`];
  const extra = keys.filter((k) => !need.includes(k) && !may.includes(k)).sort();
  if (extra.length) return [null, `action ${i + 1} (${d}): unknown ${extra.join(', ')}`];
  const out: Record<string, unknown> = { ...act };
  for (const k of ['at', 'to', 'place', 'sheet_point', 'fraction']) {
    if (k in out && !(Array.isArray(out[k]) && (out[k] as unknown[]).length === 2 && (out[k] as unknown[]).every(isNum))) {
      return [null, `action ${i + 1} (${d}): ${k} is [x, y]` + (k === 'fraction' ? " (fractions of the view's outline, 0..1)" : ' in sheet mm from the lower left corner')];
    }
  }
  if ('through' in out && !(Array.isArray(out.through) && (out.through as unknown[]).length === 3 && (out.through as unknown[]).every(isNum))) {
    return [null, `action ${i + 1} (${d}): through is a model point [x, y, z] in mm`];
  }
  for (const [k, allowed] of Object.entries(CHOICES)) {
    if (k in out && !(typeof out[k] === 'string' && allowed.includes(out[k] as string))) return [null, `action ${i + 1} (${d}): ${k} is one of ${[...allowed].sort().join(', ')}`];
  }
  if ('scale' in out) {
    if (d === 'scale' && out.scale === 'sheet') out.scale = null;
    else {
      const m = SCALE.exec(String(out.scale));
      if (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0) return [null, `action ${i + 1} (${d}): scale is "a:b", e.g. "2:1"` + (d === 'scale' ? ' or "sheet"' : '')];
      out.scale = scaleOf(m);
    }
  }
  for (const [k, limit] of [['text', 400], ['label', 3], ['name', 60], ['view', 80], ['from', 80], ['model', 260]] as [string, number][]) {
    if (k in out && (typeof out[k] !== 'string' || !(out[k] as string).trim() || (out[k] as string).length > limit)) {
      return [null, `action ${i + 1} (${d}): ${k} is text of up to ${limit} characters`];
    }
  }
  if ('radius' in out && !(isNum(out.radius) && (out.radius as number) >= 1 && (out.radius as number) <= 200)) return [null, `action ${i + 1} (${d}): radius is 1..200 sheet mm`];
  if ('height' in out && !(isNum(out.height) && (out.height as number) >= 1.8 && (out.height as number) <= 20)) {
    return [null, `action ${i + 1} (${d}): height is 1.8..20 mm (3.5 for notes, 5 or 7 for headings)`];
  }
  if (d === 'properties') {
    const props = out.set;
    const bad = !props || typeof props !== 'object' || Array.isArray(props) || !Object.keys(props).length || Object.keys(props).length > 30
      || Object.entries(props as Record<string, unknown>).some(([k, v]) => !k.trim() || k.length > 40 || String(v).length > 200 || /["$@]/.test(k));
    if (bad) return [null, `action ${i + 1} (properties): set is up to 30 fields, names up to 40 characters (no quotes, $ or @), values up to 200`];
  }
  return [out, null];
}

export function makeTools(s: Services): Record<string, ToolFn> {
  const notYet = (name: string, why = 'is not available in this version of the service yet.'): ToolFn => async () => json({ error: `${name} ${why}` }, true);
  const tools: Record<string, ToolFn> = Object.fromEntries(TOOLS.map((t) => [t.name, notYet(t.name)]));
  const dev = (args: Record<string, unknown>) => (args.device as string | null) ?? null;

  /** sw_tools._run: (result, files, error) for one command; a RelayError becomes ({error_code}, {}, message). */
  async function run(tool: string, op: string, args: Record<string, unknown>, device: string | null, timeout = DEFAULT_TIMEOUT,
                     blobs: Record<string, string> | null = null): Promise<[Record<string, unknown> | null, Record<string, ResultFile>, string | null]> {
    if (!s.call) return [null, {}, NOT_CONNECTED];
    const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null && v !== undefined));
    let body: Record<string, unknown>, files: Record<string, ResultFile>;
    try {
      [body, files] = await s.call(op, clean, timeout, blobs, device, tool);
    } catch (e) {
      if (e instanceof RelayError) return [e.code ? { error_code: e.code } : null, {}, e.message];
      throw e;
    }
    if (!body.ok) {
      let out = (body.result && typeof body.result === 'object' && !Array.isArray(body.result) ? body.result : {}) as Record<string, unknown>;
      if (body.code) out = { ...out, error_code: body.code };
      return [out, files, (body.error as string) || 'SOLIDWORKS could not do it.'];
    }
    return [(body.result as Record<string, unknown>) || {}, files, null];
  }

  const simple = (tool: string, op: string, timeout = DEFAULT_TIMEOUT, pick: (a: Record<string, unknown>) => Record<string, unknown> = (a) => a): ToolFn =>
    async ({ args }) => {
      const [res, , err] = await run(tool, op, pick(args), dev(args), timeout);
      return err ? json({ ...(res ?? {}), error: err }, true) : json(res);
    };

  tools.sw_get_guide = async () => textResult(GUIDE);

  tools.sw_list_devices = async () => {
    const out: Record<string, unknown> = { devices: s.listDevices() };
    const v1 = s.directLink();
    if (v1.connected) out.direct_addin = { machine: v1.machine ?? null, version: v1.version ?? null, sw_version: v1.sw_version ?? null };
    if (!(out.devices as unknown[]).length) out.note = NO_DEVICE_NOTE;
    return json(out);
  };

  tools.sw_status = async ({ args }) => {
    const st = s.status(dev(args));
    if (!st.connected) return json({ ...st, how: NOT_CONNECTED });
    if (st.ambiguous) return json(st);
    if (st.via === 'companion' && !(st.solidworks as unknown[] | undefined)?.length) return json(st);
    const [res, , err] = await run('sw_status', 'status', {}, dev(args), 30);
    if (err) return json({ ...st, error: err }, true);
    const out: Record<string, unknown> = { ...st, ...(res ?? {}) };
    const old = s.addinTooOld?.(DRAWINGS_FROM, 'Making drawings', dev(args));
    if (old) out.update_needed = old;
    return json(out);
  };

  tools.sw_command_status = async ({ args }) => {
    const rec = s.commandRecord(String(args.command_id));
    return rec ? json(rec) : json({ error: `No command ${args.command_id} of yours.` }, true);
  };
  tools.sw_cancel_command = async ({ args }) => {
    const rec = await s.cancel(String(args.command_id));
    return rec ? json(rec) : json({ error: `No command ${args.command_id} of yours.` }, true);
  };

  // ---------------------------------------------------------------- documents and edits
  tools.sw_create_document = simple('sw_create_document', 'create_document', DEFAULT_TIMEOUT, (a) => ({ name: a.name, kind: a.kind, folder: a.folder, units: a.units }));
  tools.sw_open_document = simple('sw_open_document', 'open_document', 180, (a) => ({ path: a.path }));
  tools.sw_save = simple('sw_save', 'save', 180, (a) => ({ doc: a.doc, path: a.path }));
  tools.sw_get_document = simple('sw_get_document', 'read', 120, (a) => ({ doc: a.doc, sketches: a.sketches, component: a.component }));
  tools.sw_delete_items = simple('sw_delete_items', 'delete', DEFAULT_TIMEOUT, (a) => ({ doc: a.doc, features: a.features, components: a.components, mates: a.mates, dry_run: a.dry_run }));
  tools.sw_undo = simple('sw_undo', 'undo', DEFAULT_TIMEOUT, (a) => ({ doc: a.doc, steps: a.steps }));
  tools.sw_set_parameter = simple('sw_set_parameter', 'set_parameter', DEFAULT_TIMEOUT, (a) => ({ doc: a.doc, name: a.name, expression: a.expression, remove: a.remove, comment: a.comment }));
  tools.sw_set_equation = simple('sw_set_equation', 'set_equation', DEFAULT_TIMEOUT, (a) => ({ doc: a.doc, target: a.target, expression: a.expression }));
  tools.sw_insert_component = simple('sw_insert_component', 'insert_component', 180, (a) => ({ doc: a.doc, part: a.part, position: a.position, rotation: a.rotation, fixed: a.fixed }));
  tools.sw_inspect_design = simple('sw_inspect_design', 'read', 180, (a) => ({ doc: a.doc, component: a.component, numbers: true }));

  const mateArgs = (a: Record<string, unknown>) => ({
    doc: a.doc ?? null,
    mate: Object.fromEntries(['type', 'refs', 'value', 'align', 'flip', 'planes', 'angle_refs', 'angle_min', 'angle_max', 'min', 'max', 'name']
      .filter((k) => a[k] !== null && a[k] !== undefined).map((k) => [k, a[k]])),
  });
  tools.sw_add_mate = simple('sw_add_mate', 'add_mate', DEFAULT_TIMEOUT, mateArgs);

  // ---------------------------------------------------------------- features (registry check, sketch solver)
  /** One engine job; (result, null) or (null, [message, code]). */
  async function engineJob(job: string, params: Record<string, unknown>, device: string | null, tool: string, timeout: number,
  ): Promise<[Record<string, unknown> | null, Record<string, ResultFile>, [string, string | null, boolean] | null]> {
    const route = s.engine?.(device) ?? { ok: false as const, message: NOT_CONNECTED, code: 'NOT_CONNECTED' };
    if (!route.ok) return [null, {}, [route.message, route.code, false]];
    if (!s.call) return [null, {}, [NOT_CONNECTED, 'NOT_CONNECTED', false]];
    let body: Record<string, unknown>, files: Record<string, ResultFile>;
    try {
      [body, files] = await s.call('engine', { job, ...params, context: route.context }, timeout, null, device, tool);
    } catch (e) {
      if (e instanceof RelayError) return [null, {}, [e.message, e.code, false]];
      throw e;
    }
    // the engine (or the Companion running it) failed: not something the Python server can answer
    if (!body.ok) return [null, files, [(body.error as string) || 'The KEVOS CAD Engine could not do it.', (body.code as string) || null, true]];
    return [(body.result as Record<string, unknown>) ?? {}, files, null];
  }

  /** sw_tools._predict, in the engine: (expect, why). The prediction is a help, never a blocker. */
  async function predict(doc: unknown, component: unknown, feats: Record<string, unknown>[], device: string | null, tool: string): Promise<[Record<string, unknown>, string | null]> {
    const [res, , err] = await engineJob('predict', { doc, component, features: feats }, device, tool, PREDICT_TIMEOUT);
    if (err) return [{}, `no prediction: ${err[0]}`];
    const expect = (res?.expect && typeof res.expect === 'object' ? res.expect : {}) as Record<string, unknown>;
    return [expect, (res?.why as string | null) ?? null];
  }

  const attach = (feats: Record<string, unknown>[], expect: Record<string, unknown>) => {
    for (const f of feats) if (typeof f.id === 'string' && Object.hasOwn(expect, f.id)) f.expect = expect[f.id];
  };

  tools.sw_add_features = async ({ args }) => {
    let feats: Record<string, unknown>[], problems: string[], notes: Record<string, unknown>;
    try { [feats, problems, notes] = solve(args.features as unknown[]); }
    catch (e) { return json({ error: `Could not read the features: ${(e as Error).message}` }, true); }
    if (problems.length) return json({ error: 'Input problems; nothing was sent to SOLIDWORKS.', input_problems: problems }, true);
    let why: string | null = null;
    if (args.predict) {
      const [expect, w] = await predict(args.doc ?? null, args.component ?? null, feats, dev(args), 'sw_add_features');
      attach(feats, expect);
      why = w;
    }
    const [res, , err] = await run('sw_add_features', 'add_features', { doc: args.doc, component: args.component, features: feats, summary: args.summary }, dev(args), 600);
    const out: Record<string, unknown> = { ...(res ?? {}) };
    if (Object.keys(notes).length) out.sketch_solver = notes;
    if (why) out.prediction = why;
    if (err) { out.error = err; return json(out, true); }
    return json(out);
  };

  const BATCH_OPS: Record<string, string> = { sw_add_features: 'add_features', sw_insert_component: 'insert_component', sw_add_mate: 'add_mate',
    sw_set_parameter: 'set_parameter', sw_set_equation: 'set_equation' };
  tools.sw_batch = async ({ args }) => {
    const steps = args.steps as unknown[];
    if (!steps.length) return json({ ok: false, error: 'steps is empty.' }, true);
    if (steps.length > 100) return json({ ok: false, error: 'At most 100 steps per batch.' }, true);
    const send: Record<string, unknown>[] = [];
    const notes: Record<string, unknown> = {};
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i] as Record<string, unknown>;
      const tool = st && typeof st === 'object' && !Array.isArray(st) ? (st.tool as string ?? null) : null;
      // dict(s.get("args") or {}) if isinstance(s.get("args", {}), dict): a missing args is {}, a null one is refused
      const a0 = st && typeof st === 'object' && !Array.isArray(st) ? ('args' in st ? st.args : {}) : null;
      let a = a0 && typeof a0 === 'object' && !Array.isArray(a0) ? { ...(a0 as Record<string, unknown>) } : null;
      if (!has(BATCH_OPS, tool) || a === null) {
        return json({ ok: false, completed: 0, failed: { index: i, tool: tool ?? null, error: `Use one of ${Object.keys(BATCH_OPS).join(', ')} with an args object.` }, rolled_back: true }, true);
      }
      if (!('doc' in a)) a.doc = args.doc ?? null;
      if (tool === 'sw_add_features') {
        let feats: Record<string, unknown>[] = [], problems: string[], n: Record<string, unknown> = {};
        try { [feats, problems, n] = solve((a.features as unknown[]) ?? []); } catch (e) { problems = [`Could not read the features: ${(e as Error).message}`]; }
        if (problems.length) {
          return json({ ok: false, completed: 0, failed: { index: i, tool, error: 'Input problems: ' + problems.join('; ') }, rolled_back: true, note: 'Nothing was sent to SOLIDWORKS.' }, true);
        }
        a.features = feats;
        if (Object.keys(n).length) notes[String(i)] = n;
      }
      if (tool === 'sw_add_mate') a = mateArgs(a);
      send.push({ op: BATCH_OPS[tool!], args: Object.fromEntries(Object.entries(a).filter(([, v]) => v !== null && v !== undefined)) });
    }
    const fsteps = send.filter((st) => st.op === 'add_features' && !(st.args as Record<string, unknown>).component
      && [null, undefined, args.doc].includes((st.args as Record<string, unknown>).doc as string));
    const allf = fsteps.flatMap((st) => (st.args as Record<string, unknown>).features as Record<string, unknown>[]);
    const ids = allf.map((f) => f.id);
    if (allf.length && ids.length === new Set(ids).size) {
      const [expect, why] = await predict(args.doc ?? null, null, allf, dev(args), 'sw_batch');
      attach(allf, expect);
      if (why) notes.prediction = why;
    }
    const [res, , err] = await run('sw_batch', 'batch', { doc: args.doc, steps: send, summary: args.summary, stop_on_warnings: args.stop_on_warnings }, dev(args), 900);
    const out: Record<string, unknown> = { ...(res ?? {}) };
    if (Object.keys(notes).length) out.sketch_solver = notes;
    if (err) { if (!('ok' in out)) out.ok = false; out.error = err; return json(out, true); }
    return json(out, out.ok === undefined ? false : !out.ok);
  };

  // ---------------------------------------------------------------- drawings
  tools.sw_create_drawing = async ({ args }) => {
    const scale = args.scale as string | null;
    const m = scale ? SCALE.exec(scale) : null;
    if (scale && (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0)) return json({ error: 'scale is "a:b" with two positive numbers, for example "1:2" or "2:1".' }, true);
    const props: Record<string, string> = {};
    for (const [k0, v0] of Object.entries((args.properties as Record<string, unknown>) ?? {})) {
      const k = String(k0).trim(), v = String(v0).trim();
      if (!k || k.length > 40 || v.length > 200 || /["$@]/.test(k)) {
        return json({ error: `Title block property ${pyRepr(k.slice(0, 40))}: names up to 40 characters (no quotes, $ or @), values up to 200.` }, true);
      }
      props[k] = v;
    }
    if (Object.keys(props).length > 30) return json({ error: 'At most 30 title block properties.' }, true);
    const notes = args.notes === null || args.notes === undefined ? DEFAULT_NOTES : (args.notes as unknown[]).map((n) => String(n).trim()).filter(Boolean);
    if (notes.length > 12 || notes.some((n) => n.length > 90)) return json({ error: 'notes: at most 12 lines of up to 90 characters.' }, true);
    const views = args.views as string[] | null;
    if (views !== null && views !== undefined && !views.length) return json({ error: 'views: name at least one view, or leave it out for the standard set.' }, true);
    const old = s.addinTooOld?.(DRAWINGS_FROM, 'Making drawings', dev(args));
    if (old) return json({ error: old }, true);
    const a = {
      doc: args.doc, sheet: args.sheet, projection: args.projection, views: views ? [...new Set(views)] : null, scale: m ? scaleOf(m) : null,
      dimensions: args.dimensions, properties: Object.keys(props).length ? props : null, name: args.name, folder: args.folder,
      notes: notes.length ? notes : null, centre_marks: args.centre_marks, overwrite: args.overwrite,
    };
    return simple('sw_create_drawing', 'create_drawing', 600, () => a)({ args, signal: new AbortController().signal });
  };

  tools.sw_get_drawing = async ({ args }) => {
    const old = s.addinTooOld?.(DRAWING_API_FROM, 'Reading drawings', dev(args));
    if (old) return json({ error: old }, true);
    return simple('sw_get_drawing', 'read_drawing', 180, (a) => ({ doc: a.doc }))({ args, signal: new AbortController().signal });
  };

  tools.sw_edit_drawing = async ({ args }) => {
    const actions = args.actions as unknown[];
    if (!actions.length || actions.length > 40) return json({ error: 'actions: 1 to 40 drawing actions.' }, true);
    const checked: Record<string, unknown>[] = [], problems: string[] = [];
    actions.forEach((a, i) => { const [out, p] = drawingAction(i, a); if (p) problems.push(p); else checked.push(out!); });
    if (problems.length) return json({ error: 'Nothing was sent to SOLIDWORKS.', input_problems: problems }, true);
    const old = s.addinTooOld?.(DRAWING_API_FROM, 'Editing drawings', dev(args));
    if (old) return json({ error: old }, true);
    return simple('sw_edit_drawing', 'edit_drawing', 600, (a) => ({ doc: a.doc, actions: checked }))({ args, signal: new AbortController().signal });
  };

  // ---------------------------------------------------------------- the SOLIDWORKS screenshot (sw_preview with screenshot=true)
  tools.sw_preview = async ({ args }) => {
    const w = args.width as number, h = args.height as number;
    if (!(w >= 128 && w <= 1600) || !(h >= 128 && h <= 1600)) return json({ error: 'width and height must be 128..1600.' }, true);
    if (!args.screenshot) return viaEngine('sw_preview', args, (msg) => json({ error: `Cannot preview: ${msg}` }, true));
    const [res, files, err] = await run('sw_preview', 'screenshot', { doc: args.doc, view: args.view, width: w, height: h }, dev(args), 120);
    const f = files[(res?.file as string) ?? ''];
    if (err || !f) return json({ error: err || 'SOLIDWORKS sent no picture.' }, true);
    const raw = await f.bytes();
    const meta = { ...(res ?? {}), ...(await pictureLink(raw, (res?.title as string) || 'SOLIDWORKS')) };
    const content: Content[] = [{ text: dumps(meta), type: 'text' }, { data: Buffer.from(raw).toString('base64'), mimeType: 'image/png', type: 'image' }];
    return { content, isError: false };
  };

  /** sw_preview's artifacts.publish(rec, raw, "png", title): the download_url and expires_at, or nothing when the
   * picture cannot be stored (it still goes back with the answer). */
  async function pictureLink(raw: Uint8Array, title: string): Promise<Record<string, unknown>> {
    if (!s.files) return {};
    try {
      const info = await s.files.publish({ size: raw.length, async *chunks() { yield raw; } }, 'png', title);
      return { download_url: info.download_url, expires_at: info.expires_at };
    } catch (e) {
      if (e instanceof ArtifactError) return {};
      throw e;
    }
  }

  // ---------------------------------------------------------------- the kernel tools: in the KEVOS CAD Engine on the computer
  /** A kernel tool run whole in the engine (the Python server's own code, so its own answer); `unreachable` answers
   * as the Python tool does when SOLIDWORKS cannot be reached. */
  async function viaEngine(tool: string, args: Record<string, unknown>, unreachable: (msg: string, code: string | null) => ToolResult): Promise<ToolResult> {
    const [res, files, err] = await engineJob('tool', { name: tool, arguments: args }, dev(args), tool, ENGINE_TOOLS[tool]);
    if (err) {
      const [msg, code, inEngine] = err;
      // SOLIDWORKS not reached or the command not back: the tool's own words, as the Python server's tool answers
      if (!inEngine) return unreachable(msg, code);
      return json(code ? { error_code: code, error: msg } : { error: msg }, true);
    }
    const content: Content[] = [];
    let picture: Uint8Array | null = null;
    for (const c of (res?.content as Record<string, unknown>[]) ?? []) {
      if (c.type === 'image') {
        const f = files[c.file as string];
        if (!f) return json({ error: 'The KEVOS CAD Engine sent no picture.' }, true);
        picture = await f.bytes();
        content.push({ data: Buffer.from(picture).toString('base64'), mimeType: String(c.mimeType ?? 'image/png'), type: 'image' });
      } else {
        content.push({ text: String(c.text ?? ''), type: 'text' });
      }
    }
    // sw_preview: the engine keeps no files for others to download; the service stores the picture and adds its link
    // as the Python server's sw_preview does (dict(res, download_url=..., expires_at=...))
    if (tool === 'sw_preview' && picture && !res?.isError && content[0]?.type === 'text') {
      const meta = parse(content[0].text);
      if (meta && typeof meta === 'object' && !Array.isArray(meta) && !(meta instanceof PyFloat)) {
        content[0] = { text: dumps({ ...meta, ...(await pictureLink(picture, String((meta as Record<string, unknown>).title || 'SOLIDWORKS'))) }), type: 'text' };
      }
    }
    return { content, isError: !!res?.isError };
  }

  const plainError = (msg: string) => json({ error: msg }, true);
  for (const name of ['sw_body_topology', 'sw_measure_items', 'sw_check_interference', 'sw_find_mate_candidates']) {
    tools[name] = async ({ args }) => viaEngine(name, args, plainError);
  }
  tools.sw_standard_part = async ({ args }) => {
    if (!s.status(dev(args)).connected) return json({ error: NOT_CONNECTED }, true);
    return viaEngine('sw_standard_part', args, (msg, code) => json(code ? { error_code: code, error: msg } : { error: msg }, true));
  };
  tools.sw_selftest = async ({ args }) => {
    const st = s.status(dev(args));
    if (!st.connected) return json({ ...st, how: NOT_CONNECTED }, true);
    return viaEngine('sw_selftest', args, plainError);
  };
  // ---------------------------------------------------------------- files in and out (src/files.ts, R2)
  tools.request_upload = async ({ args }) => {
    const filename = args.filename as string;
    if (!s.files) return textResult(dumps({ error: `Cannot make an upload link: request_upload ${NO_FILES}` }));
    let out: Record<string, unknown>;
    try { out = await s.files.requestUpload(filename, (args.size_bytes as number | null) ?? null); }
    catch (e) {
      if (e instanceof UploadError) return textResult(dumps({ error: `Cannot make an upload link: ${e.message}` }));
      throw e;
    }
    out.how = `curl -sS -T ${shellQuote(filename)} '${out.upload_url}'`;
    out.next = `sw_import(upload_id="${out.upload_id}")`;
    return textResult(dumps(out));
  };

  tools.sw_import = async ({ args }) => {
    if (!s.status(dev(args)).connected) return json({ error: NOT_CONNECTED }, true);  // before holding the file for SOLIDWORKS
    if (!s.files) return json({ error: `sw_import ${NO_FILES}` }, true);
    const uploadId = args.upload_id as string | null;
    let raw: Uint8Array, filename: string;
    try {
      if (uploadId) {
        const [bytes, meta] = await s.files.take(uploadId);
        raw = bytes;
        filename = checkFilename((args.filename as string) || meta.filename);
      } else {
        filename = checkFilename(args.filename);
        if (!args.data) throw new TypeError('Give data or upload_id.');
        raw = b64decodeStrict(args.data as string);
      }
      if (!raw.length || raw.length > MAX_IMPORT_BYTES) throw new TypeError('The file must be 1 byte to 32 MiB.');
    } catch (e) {
      if (e instanceof TypeError || e instanceof UploadError) return json({ error: `Cannot import: ${e.message}` }, true);
      throw e;
    }
    const bid = await s.files.addBlob(raw, filename);
    let res: Record<string, unknown> | null, err: string | null;
    try {
      [res, , err] = await run('sw_import', 'import', { filename, folder: args.folder }, dev(args), 600, { file: bid });
    } finally {
      await s.files.dropBlob(bid);   // SOLIDWORKS has it (or will never fetch it)
    }
    if (uploadId && !err) await s.files.markImported(uploadId, 'solidworks');
    if (err) return json({ ...(res ?? {}), error: err }, true);
    return json(res);
  };

  tools.sw_export = async ({ args }) => {
    const format = args.format as string;
    if (['dwg', 'dxf', 'slddrw'].includes(format)) {
      const old = s.addinTooOld?.(DRAWINGS_FROM, `Exporting ${format.toUpperCase()}`, dev(args));
      if (old) return json({ error: old }, true);
    }
    const [res, files, err] = await run('sw_export', 'export', { doc: args.doc, component: args.component, format }, dev(args), 600);
    const f = files[(res?.file as string) ?? ''];
    if (err || !f || !f.size) return json({ error: err || 'SOLIDWORKS sent no file.' }, true);
    if (!s.files) return json({ error: `sw_export ${NO_FILES}` }, true);
    // a native copy is named for what it is (a drawing asked for as sldprt is still an .slddrw)
    const fmt = typeof res?.format === 'string' && Object.hasOwn(FORMATS, res.format) ? res.format : format;
    let info: Record<string, unknown>;
    try { info = await s.files.publish(sourceOfFile(f), fmt, (res?.title as string) || 'SOLIDWORKS'); }
    catch (e) {
      if (e instanceof ArtifactError) return json({ error: e.message }, true);
      throw e;
    }
    return json({ ...res, ...info });
  };

  // _routed: every tool with a device argument first waits for a computer that is reconnecting after a restart
  for (const t of TOOLS) {
    const props = (t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    if (!('device' in props) || !s.awaitLink) continue;
    const fn = tools[t.name];
    tools[t.name] = async (call) => { await s.awaitLink!(dev(call.args)); return fn(call); };
  }
  return tools;
}
