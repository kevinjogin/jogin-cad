// The relay tools without a computer: what they send (op, arguments, timeout, device, tool), how they answer a refusal,
// an error and a lost command, and the checks made before anything is sent. scripts/e2e_bridge.py compares the same
// tools with the Python server over HTTP, through the add-in's direct link and a paired computer.
import { describe, expect, it } from 'vitest';
import { handleMcp } from '../src/mcp/protocol';
import { dumps, PyFloat } from '../src/pyjson';
import { makeTools, RelayError, type CallOutcome, type Services } from '../src/tools';
import { versionCmp } from '../src/bridge/swlink';

type Sent = { op: string; args: Record<string, unknown>; timeout: number; device: string | null; tool: string };

function services(reply: (s: Sent) => CallOutcome | Promise<CallOutcome>, version = '0.10.0') {
  const sent: Sent[] = [];
  const waited: (string | null)[] = [];
  const s: Services = {
    listDevices: () => [], directLink: () => ({ connected: true }), status: () => ({ connected: true, machine: 'PC' }),
    commandRecord: () => null, cancel: async () => null,
    awaitLink: async (d) => { waited.push(d); },
    call: async (op, args, timeout, _blobs, device, tool) => { const x = { op, args, timeout, device, tool }; sent.push(x); return reply(x); },
    addinTooOld: (needed, what) => (versionCmp(version, needed) < 0 ? `${what} needs ${needed}` : null),
  };
  return { s, sent, waited };
}

async function call(s: Services, name: string, args: Record<string, unknown>) {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  const r = await handleMcp(new Request('https://gw.test/mcp', { method: 'POST', body: JSON.stringify(body),
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' } }), { tools: makeTools(s), keepAliveMs: 50 });
  const m = /data: (.*)\r\n\r\n$/.exec(await r.text());
  const res = JSON.parse(m![1]).result;
  return { res, text: res.content[0].text as string, error: !!res.isError };
}

const ok = (result: Record<string, unknown>): CallOutcome => [{ ok: true, result }, {}];

describe('relay tools', () => {
  it('send the op, the arguments without nulls, the timeout and the tool, after waiting for the link', async () => {
    const { s, sent, waited } = services(() => ok({ saved: true }));
    const { text } = await call(s, 'sw_save', { doc: 'Box', device: 'PC' });
    expect(sent).toEqual([{ op: 'save', args: { doc: 'Box' }, timeout: 180, device: 'PC', tool: 'sw_save' }]);
    expect(waited).toEqual(['PC']);
    expect(text).toBe('{"saved": true}');
  });

  it('give floats as Python does, from the schema (10 is 10.0) and from SOLIDWORKS', async () => {
    const { s, sent } = services(() => ok({ volume: new PyFloat(1000), n: 3 }));
    const { text } = await call(s, 'sw_insert_component', { part: 'Pin', position: [10, 0, 2.5] });
    expect(dumps(sent[0].args)).toBe('{"part": "Pin", "position": [10.0, 0.0, 2.5]}');
    expect(text).toBe('{"volume": 1000.0, "n": 3}');
  });

  it('answer a refusal with its partial result and code, and a lost command with its code', async () => {
    const r1 = services(() => [{ ok: false, result: { deleted: [] }, error: 'Has children.', code: 'SW_REFUSED' }, {}]);
    expect(await call(r1.s, 'sw_delete_items', { features: ['F1'] })).toMatchObject({ text: '{"deleted": [], "error_code": "SW_REFUSED", "error": "Has children."}', error: true });
    const r2 = services(() => { throw new RelayError('None of your computers is online (PC).', 'DEVICE_OFFLINE'); });
    expect(await call(r2.s, 'sw_undo', {})).toMatchObject({ text: '{"error_code": "DEVICE_OFFLINE", "error": "None of your computers is online (PC)."}', error: true });
    const r3 = services(() => [{ ok: false, result: null }, {}]);
    expect((await call(r3.s, 'sw_undo', {})).text).toBe('{"error": "SOLIDWORKS could not do it."}');
  });

  it('check features, drawings and batches before anything is sent', async () => {
    const { s, sent } = services(() => ok({}));
    const f = await call(s, 'sw_add_features', { features: [{ id: 'e1', type: 'extrude' }] });
    expect(f.error).toBe(true);
    expect(JSON.parse(f.text).input_problems[0]).toContain('e1: sketch is required');
    const d = await call(s, 'sw_edit_drawing', { actions: [{ do: 'toString' }, { do: 'move', view: 'V', to: [1] }] });
    expect(JSON.parse(d.text).input_problems).toEqual([
      'action 1: do must be one of view, projected, section, detail, move, scale, display, delete, rename, dimensions, arrange_dimensions, centre_marks, note, properties, sheet, bom',
      'action 2 (move): to is [x, y] in sheet mm from the lower left corner']);
    const b = await call(s, 'sw_batch', { steps: [{ tool: 'constructor', args: {} }] });
    expect(JSON.parse(b.text).failed.error).toBe('Use one of sw_add_features, sw_insert_component, sw_add_mate, sw_set_parameter, sw_set_equation with an args object.');
    expect((await call(s, 'sw_create_drawing', { scale: '1:0' })).error).toBe(true);
    expect(sent).toEqual([]);
  });

  it('send drawing scales as floats and refuse an add-in that is too old', async () => {
    const { s, sent } = services(() => ok({}));
    await call(s, 'sw_create_drawing', { scale: '2:1', views: ['front', 'front'] });
    expect(dumps(sent[0].args.scale)).toBe('[2.0, 1.0]');
    expect(sent[0].args.views).toEqual(['front']);
    const old = services(() => ok({}), '0.9.1');
    expect((await call(old.s, 'sw_get_drawing', {})).text).toBe('{"error": "Reading drawings needs 0.10.0"}');
    expect(old.sent).toEqual([]);
  });

  it('return the SOLIDWORKS screenshot as an image', async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const { s } = services(() => [{ ok: true, result: { file: 'shot.png', title: 'Box' } }, { 'shot.png': { name: 'shot.png', size: 4, bytes: async () => png } }]);
    const { res } = await call(s, 'sw_preview', { screenshot: true });
    expect(res.content[1]).toEqual({ data: Buffer.from(png).toString('base64'), mimeType: 'image/png', type: 'image' });
  });

  it('say so when the file store is not there', async () => {
    const { s } = services(() => [{ ok: true, result: { file: 'a.step' } }, { 'a.step': { name: 'a.step', size: 1, bytes: async () => new Uint8Array(1) } }]);
    expect((await call(s, 'sw_export', { format: 'step' })).text).toBe('{"error": "sw_export is not available in this version of the service yet."}');
  });
});

describe('kernel tools in the KEVOS CAD Engine', () => {
  const ctx = { status: { connected: true }, addin_version: '0.15.0', device_name: 'PC' };
  const withEngine = (s: Services) => { s.engine = () => ({ ok: true, context: ctx }); return s; };

  it('a kernel tool runs whole in the engine: one signed engine command, its text and pictures as the tool answers', async () => {
    const png = new Uint8Array([1, 2, 3]);
    const { s, sent } = services(() => [{ ok: true, result: { content: [{ type: 'text', text: '{"view": "top"}' },
      { type: 'image', file: 'engine-1-image.png', mimeType: 'image/png' }], isError: false } },
    { 'engine-1-image.png': { name: 'engine-1-image.png', size: 3, bytes: async () => png } }]);
    const { res } = await call(withEngine(s), 'sw_preview', { view: 'top', width: 300, height: 200, device: 'PC' });
    expect(res.content).toEqual([{ text: '{"view": "top"}', type: 'text' }, { data: 'AQID', mimeType: 'image/png', type: 'image' }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ op: 'engine', timeout: 600, device: 'PC', tool: 'sw_preview' });
    expect(sent[0].args).toMatchObject({ job: 'tool', name: 'sw_preview', context: ctx });
    expect((sent[0].args.arguments as Record<string, unknown>).view).toBe('top');
  });

  it('without an engine the tool says what is needed; unreachable SOLIDWORKS in the Python tool\'s own words', async () => {
    const { s, sent } = services(() => ok({}));
    s.engine = () => ({ ok: false, message: 'This needs the KEVOS CAD Engine on PC.', code: 'ENGINE_REQUIRED' });
    expect((await call(s, 'sw_body_topology', {})).text).toBe('{"error": "This needs the KEVOS CAD Engine on PC."}');
    expect((await call(s, 'sw_preview', {})).text).toBe('{"error": "Cannot preview: This needs the KEVOS CAD Engine on PC."}');
    expect((await call(s, 'sw_standard_part', { kind: 'hex_nut', size: 'M6-1' })).text)
      .toBe('{"error_code": "ENGINE_REQUIRED", "error": "This needs the KEVOS CAD Engine on PC."}');
    s.status = () => ({ connected: false });
    expect((await call(s, 'sw_selftest', {})).text).toContain('"connected": false, "how": "SOLIDWORKS is not connected.');
    expect(sent).toEqual([]);
  });

  it('a job that fails in the engine says so with its code; a lost command in the tool\'s words', async () => {
    const r1 = services(() => [{ ok: false, error: 'Cancelled.', code: 'CANCELLED' }, {}]);
    expect((await call(withEngine(r1.s), 'sw_check_interference', {})).text).toBe('{"error_code": "CANCELLED", "error": "Cancelled."}');
    const r2 = services(() => { throw new RelayError('SOLIDWORKS on PC is still working after 600 s.', 'STILL_RUNNING'); });
    expect((await call(withEngine(r2.s), 'sw_check_interference', {})).text).toBe('{"error": "SOLIDWORKS on PC is still working after 600 s."}');
  });

  it('sw_add_features: the engine predicts on SOLIDWORKS\' body, then the features go with their expectations', async () => {
    const { s, sent } = services((x) => (x.op === 'engine'
      ? [{ ok: true, result: { expect: { e1: { dv: new PyFloat(785.398) } }, why: null } }, {}]
      : ok({ features: [] })));
    const feats = [{ id: 's1', type: 'sketch', plane: { ref: 'Top Plane' }, entities: [{ id: 'c', type: 'point', x: 0, y: 0 },
      { id: 'k', type: 'circle', center: 'c', r: 5 }], constraints: [] }, { id: 'e1', type: 'extrude', sketch: 's1', depth: 10 }];
    const out = JSON.parse((await call(withEngine(s), 'sw_add_features', { features: feats, doc: 'Box' })).text);
    expect(sent.map((x) => x.op)).toEqual(['engine', 'add_features']);
    expect(sent[0].args).toMatchObject({ job: 'predict', doc: 'Box', component: null });
    const sentFeats = sent[1].args.features as Record<string, unknown>[];
    expect(dumps(sentFeats[1].expect)).toBe('{"dv": 785.398}');
    expect(sentFeats[0].expect).toBeUndefined();
    expect(out.prediction).toBeUndefined();
    // predict=false: no engine command at all
    const r2 = services(() => ok({}));
    await call(withEngine(r2.s), 'sw_add_features', { features: feats, predict: false });
    expect(r2.sent.map((x) => x.op)).toEqual(['add_features']);
  });

  it('a prediction that cannot be made never blocks the features', async () => {
    const { s, sent } = services((x) => (x.op === 'engine' ? [{ ok: false, error: 'boom', code: 'SW_EXCEPTION' }, {}] : ok({})));
    const feats = [{ id: 's1', type: 'sketch', plane: { ref: 'Top Plane' }, entities: [{ id: 'c', type: 'point', x: 0, y: 0 },
      { id: 'k', type: 'circle', center: 'c', r: 5 }], constraints: [] }, { id: 'e1', type: 'extrude', sketch: 's1', depth: 10 }];
    const out = JSON.parse((await call(withEngine(s), 'sw_add_features', { features: feats })).text);
    expect(out.prediction).toBe('no prediction: boom');
    expect(sent.map((x) => x.op)).toEqual(['engine', 'add_features']);
  });
});
