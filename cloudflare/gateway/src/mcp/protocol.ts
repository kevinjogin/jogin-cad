// MCP over Streamable HTTP, stateless, answering exactly as the Python server does (contract/python-mcp.json and the
// wire answers recorded from it on 28 Nov 2026):
//
// - POST with one JSON-RPC message. A request is answered as an event stream: `event: message` with the compact JSON
//   answer, and while a tool still works a comment every 15 s (`: ping - <time>`), so a proxy never cuts a call that
//   waits minutes for SOLIDWORKS (Cloudflare closes a silent connection after 100 s). A notification or a response
//   gets 202 with an empty body.
// - Accept must name both application/json and text/event-stream when given (406 otherwise); Content-Type must be
//   application/json (400); a body that is not JSON is a parse error (400, -32700); a batch or a non-message is a
//   validation error (400, -32602).
// - GET answers 405: the gateway keeps no stream open for server messages (the Python server held one open, which
//   would keep the Durable Object awake and billed). The specification lets a server answer 405 here.
// - DELETE answers 405 (no sessions to end), as the Python server does.

import { compact } from '../pyjson';
import { checkArgs, type Schema } from './args';
import contract from '../../contract/python-mcp.json';

export type Content =
  | { text: string; type: 'text' }
  | { data: string; mimeType: string; type: 'image' };

export type ToolResult = { content: Content[]; isError: boolean; structuredContent?: Record<string, unknown> };

export interface ToolCall {
  args: Record<string, unknown>;
  /** Aborted when the AI app goes away. */
  signal: AbortSignal;
}

export type ToolFn = (call: ToolCall) => Promise<ToolResult>;

type ToolDef = { name: string; inputSchema: Schema; outputSchema?: unknown };

export const TOOLS: ToolDef[] = (contract as unknown as { tools: ToolDef[] }).tools;
export const INITIALIZE = (contract as unknown as { initialize: Record<string, unknown> }).initialize;
const VERSIONS = (contract as unknown as { versions: Record<string, string> }).versions;
const SUPPORTED = Object.entries(VERSIONS).filter(([a, b]) => a === b).map(([a]) => a);
const LATEST = VERSIONS['2099-01-01'];
export const KEEPALIVE_MS = 15_000;

const SSE_HEADERS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' };

function rpcError(status: number, code: number, message: string): Response {
  return new Response(compact({ jsonrpc: '2.0', id: null, error: { code, message } }), {
    status, headers: { 'content-type': 'application/json' },
  });
}

/** A text result as the Python tools give one (text first, then type: the MCP library's field order). */
export function text(s: string, isError = false): ToolResult {
  return { content: [{ text: s, type: 'text' }], isError };
}

/** A tool that returns a str in Python: its text plus structuredContent {"result": text}. */
export function textResult(s: string): ToolResult {
  return { content: [{ text: s, type: 'text' }], isError: false, structuredContent: { result: s } };
}

function negotiate(asked: unknown): string {
  return typeof asked === 'string' && SUPPORTED.includes(asked) ? asked : LATEST;
}

function pythonTime(d: Date): string {
  // sse-starlette writes datetime.now(timezone.utc): 2026-11-28 01:55:00.123456+00:00
  return d.toISOString().replace('T', ' ').replace('Z', '000+00:00');
}

/** One request's answer as an event stream, with keep-alive comments until the answer is ready. */
function stream(answer: Promise<unknown>, keepAliveMs: number): Response {
  const enc = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const w = writable.getWriter();
  (async () => {
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      timer = setInterval(() => { w.write(enc.encode(`: ping - ${pythonTime(new Date())}\r\n\r\n`)).catch(() => {}); }, keepAliveMs);
      const msg = await answer;
      clearInterval(timer);
      await w.write(enc.encode(`event: message\r\ndata: ${compact(msg)}\r\n\r\n`));
    } catch {
      // the client went away
    } finally {
      clearInterval(timer);
      await w.close().catch(() => {});
    }
  })();
  return new Response(readable, { status: 200, headers: SSE_HEADERS });
}

export interface McpOptions {
  tools: Record<string, ToolFn>;
  keepAliveMs?: number;
  /** For waitUntil: the answer keeps working after the response has started. */
  waitUntil?: (p: Promise<unknown>) => void;
}

async function callTool(opts: McpOptions, params: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const name = String(params.name ?? '');
  const def = TOOLS.find((t) => t.name === name);
  const fn = opts.tools[name];
  if (!def || !fn) return text(`Unknown tool: ${name}`, true);
  const checked = checkArgs(name, def.inputSchema, params.arguments);
  if (!checked.ok) return text(checked.message, true);
  try {
    return await fn({ args: checked.args, signal });
  } catch (e) {
    return text(`Error executing tool ${name}: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}

async function answer(opts: McpOptions, msg: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const id = msg.id;
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  switch (msg.method) {
    case 'initialize':
      return ok({ ...INITIALIZE, protocolVersion: negotiate(params.protocolVersion) });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call':
      return ok(await callTool(opts, params, signal));
    case 'resources/list':
      return ok({ resources: [] });
    case 'resources/templates/list':
      return ok({ resourceTemplates: [] });
    case 'prompts/list':
      return ok({ prompts: [] });
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found', data: msg.method } };
  }
}

/** The MCP endpoint for one caller who has already been signed in (the caller's tools are in opts). */
export async function handleMcp(request: Request, opts: McpOptions): Promise<Response> {
  if (request.method === 'GET') return rpcError(405, -32600, 'Method Not Allowed: this server keeps no event stream for server messages');
  if (request.method === 'DELETE') return rpcError(405, -32600, 'Method Not Allowed: Session termination not supported');
  if (request.method !== 'POST') return rpcError(405, -32600, 'Method Not Allowed');
  const accept = request.headers.get('accept');
  if (accept && !(accept.includes('application/json') && accept.includes('text/event-stream')) && !accept.includes('*/*')) {
    return rpcError(406, -32600, 'Not Acceptable: Client must accept both application/json and text/event-stream');
  }
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return new Response('Invalid Content-Type header', { status: 400 });
  }
  let msg: unknown;
  try {
    msg = JSON.parse(await request.text());
  } catch (e) {
    return rpcError(400, -32700, `Parse error: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || (msg as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
    return rpcError(400, -32602, 'Validation error: not a JSON-RPC 2.0 message');
  }
  const m = msg as Record<string, unknown>;
  const isRequest = typeof m.method === 'string' && ('id' in m) && (typeof m.id === 'string' || typeof m.id === 'number');
  if (!isRequest) {
    if (typeof m.method === 'string' || 'result' in m || 'error' in m) {
      return new Response(null, { status: 202, headers: { 'content-type': 'application/json' } });
    }
    return rpcError(400, -32602, 'Validation error: not a JSON-RPC 2.0 message');
  }
  const pending = answer(opts, m, request.signal);
  opts.waitUntil?.(pending.catch(() => {}));
  return stream(pending, opts.keepAliveMs ?? KEEPALIVE_MS);
}
