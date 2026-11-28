// The 31 MCP tools of the gateway, by name (the names, descriptions and schemas come from contract/python-mcp.json).
// Each answers what opensketch/sw_tools.py answers; the text is Python's json.dumps (src/pyjson.ts).
//
// Phase B1 (28 Nov 2026) has the tools that need no SOLIDWORKS command: the guide, the computers' list, the status
// without a connected computer, command status and cancel. The relay tools (B3), the kernel tools through the
// KEVOS CAD Engine (B4) and the file tools (B5) come in later phases; until then they answer that this build does not
// have them yet.

import { dumps } from '../pyjson';
import { TOOLS, text, textResult, type ToolFn, type ToolResult } from '../mcp/protocol';
import contract from '../../contract/python-mcp.json';

const GUIDE: string = (contract as unknown as { guide: { structuredContent: { result: string } } }).guide.structuredContent.result;

/** swbridge.NOT_CONNECTED */
export const NOT_CONNECTED = 'SOLIDWORKS is not connected. On the computer: check that the Companion is running and that '
  + 'SOLIDWORKS is open with the add-in loaded (its tab and task pane). Without the Companion, open KEVOS CAD > Status '
  + 'in SOLIDWORKS and connect. The setup steps are on the KEVOS CAD dashboard.';

const NO_DEVICE_NOTE = 'No computer is registered yet. Install KEVOS CAD for SOLIDWORKS on the SOLIDWORKS computer; its '
  + 'Companion opens this site to add the computer.';

/** What the tools need from the gateway for one signed-in person (the Durable Object gives it). */
export interface Services {
  /** devicebridge.list_devices: the person's paired computers. */
  listDevices(): Record<string, unknown>[];
  /** swbridge._v1_status: the add-in's direct link. */
  directLink(): { connected: boolean; machine?: unknown; version?: unknown; sw_version?: unknown };
  /** swbridge.status(who[, device]). */
  status(device: string | null): Record<string, unknown>;
  /** devicebridge.command_record; null when the person has no such command. */
  commandRecord(id: string): Record<string, unknown> | null;
  /** devicebridge.cancel; null when the person has no such command. */
  cancel(id: string): Promise<Record<string, unknown> | null>;
}

const json = (obj: unknown, isError = false): ToolResult => text(dumps(obj), isError);

export function makeTools(s: Services): Record<string, ToolFn> {
  const notYet = (name: string): ToolFn => async () =>
    json({ error: `${name} is not in this build of the gateway yet (Option B, phase B1).` }, true);
  const tools: Record<string, ToolFn> = Object.fromEntries(TOOLS.map((t) => [t.name, notYet(t.name)]));

  tools.sw_get_guide = async () => textResult(GUIDE);

  tools.sw_list_devices = async () => {
    const out: Record<string, unknown> = { devices: s.listDevices() };
    const v1 = s.directLink();
    if (v1.connected) out.direct_addin = { machine: v1.machine ?? null, version: v1.version ?? null, sw_version: v1.sw_version ?? null };
    if (!(out.devices as unknown[]).length) out.note = NO_DEVICE_NOTE;
    return json(out);
  };

  // without a connected computer sw_status needs no command; with one, B3 sends "status" to SOLIDWORKS
  tools.sw_status = async ({ args }) => {
    const st = s.status((args.device as string | null) ?? null);
    if (!st.connected) return json({ ...st, how: NOT_CONNECTED });
    return json({ error: 'sw_status with a connected computer is not in this build of the gateway yet (phase B3).' }, true);
  };

  tools.sw_command_status = async ({ args }) => {
    const rec = s.commandRecord(String(args.command_id));
    return rec ? json(rec) : json({ error: `No command ${args.command_id} of yours.` }, true);
  };

  tools.sw_cancel_command = async ({ args }) => {
    const rec = await s.cancel(String(args.command_id));
    return rec ? json(rec) : json({ error: `No command ${args.command_id} of yours.` }, true);
  };

  return tools;
}
