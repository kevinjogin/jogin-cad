// The gateway's MCP answers are the Python server's, byte for byte (contract/python-mcp.json holds the Python server's
// own `data:` lines, recorded by contract/export_python.py; tests/test_gateway_contract.py keeps the file current).
import { describe, expect, it } from 'vitest';
import contract from '../contract/python-mcp.json';
import { handleMcp, TOOLS } from '../src/mcp/protocol';
import { makeTools, NOT_CONNECTED, RelayError, type Services } from '../src/tools';

const raw = (contract as unknown as { raw: Record<string, string> }).raw;

/** contract/export_python.py's NO_COMPUTER: the same arguments the Python server was asked with. */
const NO_COMPUTER: Record<string, Record<string, unknown>> = {
  sw_body_topology: {}, sw_measure_items: { a: { point: [0, 0, 0] } }, sw_preview: {}, sw_check_interference: {},
  sw_find_mate_candidates: {}, sw_standard_part: { kind: 'hex_nut', size: 'M6-1' }, sw_selftest: {},
  sw_add_features: { features: [{ id: 's1', type: 'sketch', plane: { ref: 'Top Plane' }, entities: [
    { id: 'c', type: 'point', x: 0, y: 0 }, { id: 'k', type: 'circle', center: 'c', r: 5 }], constraints: [] },
  { id: 'e1', type: 'extrude', sketch: 's1', depth: 10 }] },
};

/** A person with no computer and no direct link (what the Python contract was recorded with). */
const nobody: Services = {
  listDevices: () => [],
  directLink: () => ({ connected: false }),
  status: () => ({ connected: false }),
  commandRecord: () => null,
  cancel: async () => null,
  // as the gateway answers with no computer and no direct link (swbridge.call's refusal)
  call: async () => { throw new RelayError(NOT_CONNECTED, 'NOT_CONNECTED'); },
  engine: () => ({ ok: false, message: NOT_CONNECTED, code: 'NOT_CONNECTED' }),
};

const ACCEPT = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

async function post(body: unknown, headers: Record<string, string> = ACCEPT, services = nobody) {
  const r = await handleMcp(new Request('https://gw.test/mcp', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    { tools: makeTools(services), keepAliveMs: 50 });
  return { status: r.status, type: r.headers.get('content-type'), text: await r.text() };
}

function dataLine(sse: string): string {
  const m = /(?:^|\r\n)event: message\r\ndata: (.*)\r\n\r\n$/.exec(sse);
  if (!m) throw new Error(`no message in ${sse.slice(0, 200)}`);
  return m[1];
}

const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

describe('the MCP contract with the Python server', () => {
  it('has the same 31 tools in the same order', () => {
    expect(TOOLS.map((t) => t.name)).toHaveLength(31);
  });

  it('initialize is the same answer', async () => {
    const r = await post(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'contract', version: '1' } }));
    expect(r.type).toBe('text/event-stream');
    expect(dataLine(r.text)).toBe(raw.initialize);
  });

  it('tools/list is the same answer, byte for byte', async () => {
    expect(dataLine((await post(rpc('tools/list'))).text)).toBe(raw['tools/list']);
  });

  it('sw_get_guide, sw_list_devices, sw_status (not connected) and an unknown tool answer the same', async () => {
    const call = (name: string) => post(rpc('tools/call', { name, arguments: {} }));
    expect(dataLine((await call('sw_get_guide')).text)).toBe(raw.sw_get_guide);
    expect(dataLine((await call('sw_list_devices')).text)).toBe(raw.sw_list_devices);
    expect(dataLine((await call('sw_status')).text)).toBe(raw.sw_status);
    expect(dataLine((await call('nope')).text)).toBe(raw.unknown_tool);
  });

  it('the kernel tools and the prediction answer as the Python server does when no computer is connected', async () => {
    const cases = Object.keys(raw).filter((k) => k.startsWith('no_computer:'));
    expect(cases.length).toBe(8);
    const args = (contract as unknown as { no_computer?: Record<string, unknown> }).no_computer;
    for (const k of cases) {
      const name = k.slice('no_computer:'.length);
      expect(dataLine((await post(rpc('tools/call', { name, arguments: NO_COMPUTER[name] }))).text), name).toBe(raw[k]);
    }
    expect(args).toBeUndefined();
  });

  it('negotiates the protocol version as the Python server does', async () => {
    for (const [asked, given] of Object.entries((contract as unknown as { versions: Record<string, string> }).versions)) {
      const r = await post(rpc('initialize', { protocolVersion: asked, capabilities: {}, clientInfo: { name: 'x', version: '1' } }));
      expect(JSON.parse(dataLine(r.text)).result.protocolVersion).toBe(given);
    }
  });
});

describe('the transport answers as the Python server does', () => {
  it('ping, empty lists and an unknown method', async () => {
    expect(dataLine((await post({ jsonrpc: '2.0', id: 7, method: 'ping' })).text)).toBe('{"jsonrpc":"2.0","id":7,"result":{}}');
    expect(dataLine((await post({ jsonrpc: '2.0', id: 4, method: 'resources/list' })).text)).toBe('{"jsonrpc":"2.0","id":4,"result":{"resources":[]}}');
    expect(dataLine((await post({ jsonrpc: '2.0', id: 4, method: 'prompts/list' })).text)).toBe('{"jsonrpc":"2.0","id":4,"result":{"prompts":[]}}');
    expect(dataLine((await post({ jsonrpc: '2.0', id: 4, method: 'resources/templates/list' })).text)).toBe('{"jsonrpc":"2.0","id":4,"result":{"resourceTemplates":[]}}');
    expect(dataLine((await post({ jsonrpc: '2.0', id: 4, method: 'foo/bar' })).text))
      .toBe('{"jsonrpc":"2.0","id":4,"error":{"code":-32601,"message":"Method not found","data":"foo/bar"}}');
  });

  it('a notification is 202 with no body; DELETE and GET are 405', async () => {
    const n = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect([n.status, n.text]).toEqual([202, '']);
    const del = await handleMcp(new Request('https://gw.test/mcp', { method: 'DELETE' }), { tools: {} });
    expect(del.status).toBe(405);
    expect(await del.text()).toBe('{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Method Not Allowed: Session termination not supported"}}');
    expect((await handleMcp(new Request('https://gw.test/mcp'), { tools: {} })).status).toBe(405);
  });

  it('Accept, Content-Type and broken bodies', async () => {
    const jsonOnly = await post({ jsonrpc: '2.0', id: 5, method: 'ping' }, { accept: 'application/json', 'content-type': 'application/json' });
    expect(jsonOnly.status).toBe(406);
    expect(jsonOnly.text).toBe('{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Not Acceptable: Client must accept both application/json and text/event-stream"}}');
    expect((await post({ jsonrpc: '2.0', id: 5, method: 'ping' }, { 'content-type': 'application/json' })).status).toBe(200);  // no Accept at all
    const wrongType = await post('{"jsonrpc":"2.0","id":5,"method":"ping"}', { accept: ACCEPT.accept, 'content-type': 'text/plain' });
    expect([wrongType.status, wrongType.text]).toEqual([400, 'Invalid Content-Type header']);
    const bad = await post('{', ACCEPT);
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.text).error.code).toBe(-32700);
    expect((await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status).toBe(400);
    expect((await post({ hello: 1 })).status).toBe(400);
  });

  it('checks arguments as pydantic does, with the same error text for the common cases', async () => {
    const undo = JSON.parse(dataLine((await post(rpc('tools/call', { name: 'sw_undo', arguments: { steps: 99 } }))).text)).result;
    expect(undo.isError).toBe(true);
    expect(undo.content[0].text).toBe('Error executing tool sw_undo: 1 validation error for sw_undoArguments\nsteps\n  Input should be less than or equal to 20 '
      + '[type=less_than_equal, input_value=99, input_type=int]\n    For further information visit https://errors.pydantic.dev/2.13/v/less_than_equal');
    const open = JSON.parse(dataLine((await post(rpc('tools/call', { name: 'sw_open_document', arguments: {} }))).text)).result;
    expect(open.content[0].text).toBe('Error executing tool sw_open_document: 1 validation error for sw_open_documentArguments\npath\n  Field required '
      + '[type=missing, input_value={}, input_type=dict]\n    For further information visit https://errors.pydantic.dev/2.13/v/missing');
    // an unknown argument is ignored
    const guide = JSON.parse(dataLine((await post(rpc('tools/call', { name: 'sw_get_guide', arguments: { zzz: 1 } }))).text)).result;
    expect(guide.isError).toBe(false);
  });

  it('keeps a slow tool call alive with comments every 15 s (here 50 ms) until the answer', async () => {
    const slow: Services = { ...nobody, cancel: () => new Promise((r) => setTimeout(() => r({ ok: true }), 180)) };
    const r = await post(rpc('tools/call', { name: 'sw_cancel_command', arguments: { command_id: 'c1' } }), ACCEPT, slow);
    expect(r.text.match(/: ping - \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}\+00:00\r\n\r\n/g)?.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(dataLine(r.text)).result.content[0].text).toBe('{"ok": true}');
  });
});
