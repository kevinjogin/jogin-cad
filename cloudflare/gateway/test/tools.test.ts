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

  it('say what this build does not have yet', async () => {
    const { s } = services(() => ok({}));
    expect((await call(s, 'sw_body_topology', {})).text).toContain('KEVOS CAD Engine');
    expect((await call(s, 'sw_export', { format: 'step' })).text).toBe('{"error": "sw_export is not available in this version of the service yet."}');
  });
});
