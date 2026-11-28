"""The Python server's MCP answers that the TypeScript gateway must give exactly (Option B, 28 Nov 2026).

Writes contract/python-mcp.json: the initialize result (server name, instructions, capabilities), the 31 tools as
tools/list gives them (names, descriptions, input and output schemas, annotations), and sw_get_guide's text. The
gateway serves its tools from this file, and tests/test_gateway_contract.py checks that the file is the Python
server's current output, so the two can never drift apart.

    python cloudflare/gateway/contract/export_python.py          # rewrite the file
    python cloudflare/gateway/contract/export_python.py --check  # exit 1 if it is out of date
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

OUT = Path(__file__).with_name("python-mcp.json")
ACCEPT = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}


NO_COMPUTER = {
    "sw_body_topology": {}, "sw_measure_items": {"a": {"point": [0, 0, 0]}}, "sw_preview": {},
    "sw_check_interference": {}, "sw_find_mate_candidates": {},
    "sw_standard_part": {"kind": "hex_nut", "size": "M6-1"}, "sw_selftest": {},
    "sw_add_features": {"features": [{"id": "s1", "type": "sketch", "plane": {"ref": "Top Plane"}, "entities": [
        {"id": "c", "type": "point", "x": 0, "y": 0}, {"id": "k", "type": "circle", "center": "c", "r": 5}], "constraints": []},
        {"id": "e1", "type": "extrude", "sketch": "s1", "depth": 10}]},
}


def export() -> dict:
    os.environ["OPENSKETCH_DATA"] = tempfile.mkdtemp(prefix="kevos-contract-")
    os.environ.setdefault("OPENSKETCH_CAD_WORKERS", "0")
    for k in ("OPENSKETCH_PASSWORD", "OPENSKETCH_MCP_TOKEN", "OPENSKETCH_PUBLIC_URL"):
        os.environ.pop(k, None)
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
    from fastapi.testclient import TestClient

    from opensketch import server
    from tests.mcp_reply import rpc

    raw: dict[str, str] = {}

    def call(c, method, params=None, keep=None):
        r = c.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}, headers=ACCEPT)
        assert r.status_code == 200, r.text[:300]
        if keep:  # the exact `data:` line of the event stream, for the byte-for-byte test
            raw[keep] = r.text.split("data: ", 1)[1].split("\r\n", 1)[0]
        return rpc(r)["result"]

    with TestClient(server.app) as c:  # no accounts and a local client: the open server
        init = call(c, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                      "clientInfo": {"name": "contract", "version": "1"}}, keep="initialize")
        tools = call(c, "tools/list", keep="tools/list")["tools"]
        guide = call(c, "tools/call", {"name": "sw_get_guide", "arguments": {}}, keep="sw_get_guide")
        call(c, "tools/call", {"name": "sw_list_devices", "arguments": {}}, keep="sw_list_devices")
        call(c, "tools/call", {"name": "sw_status", "arguments": {}}, keep="sw_status")
        call(c, "tools/call", {"name": "nope", "arguments": {}}, keep="unknown_tool")
        # the kernel tools with no computer: the gateway gives the same answers when no engine can be reached
        for name, args in NO_COMPUTER.items():
            call(c, "tools/call", {"name": name, "arguments": args}, keep="no_computer:" + name)
        # the protocol version the server answers for each version a client asks for
        versions = {v: call(c, "initialize", {"protocolVersion": v, "capabilities": {},
                                              "clientInfo": {"name": "contract", "version": "1"}})["protocolVersion"]
                    for v in ("2024-10-07", "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2099-01-01")}
    from opensketch import catalog
    return {"initialize": init, "tools": tools, "guide": guide, "versions": versions, "raw": raw, "registry": _registry(),
            "titles": dict(catalog.TITLES)}


def _registry() -> dict:
    """The feature registry (opensketch/features) as the gateway's feature check needs it, with Python's own texts."""
    import json as _json
    from opensketch import features
    from opensketch.geometry import PATTERN_MAX
    types = {}
    for t, ft in features.REGISTRY.items():
        types[t] = [{"name": p.name, "kind": p.kind, "required": p.required, "default": p.default, "when": p.when,
                     "min": p.min, "max": p.max, "min_text": None if p.min is None else str(p.min),
                     "max_text": None if p.max is None else str(p.max),
                     "options": [o[0] for o in p.options] if p.options else None,
                     "options_text": ", ".join(_json.dumps(o[0]) for o in p.options) if p.options else None,
                     "describe": features.describe_param(p)} for p in ft.params]
    return {"types": types, "other_types": list(features.OTHER_TYPES), "known": ", ".join(features.known_types()),
            "pattern_max": PATTERN_MAX}  # tools in the server's order


# The Python the server runs on (the Dockerfile's python:3.12, CI's 3.12). Another version answers differently: from 3.13
# Python strips the indentation of docstrings, so every tool description would change (found on 28 Nov 2026: the
# contract had been exported with 3.13 and CI's 3.12 export differed in the descriptions only).
SERVER_PYTHON = (3, 12)


def main() -> None:
    if sys.version_info[:2] != SERVER_PYTHON:
        sys.exit(f"export_python.py needs Python {SERVER_PYTHON[0]}.{SERVER_PYTHON[1]}, the server's own (this is "
                 f"{sys.version.split()[0]}): the contract is what the server answers on it")
    text = json.dumps(export(), indent=1, ensure_ascii=False) + "\n"  # the server's own key order, which the gateway keeps
    if "--check" in sys.argv:
        same = OUT.exists() and OUT.read_text(encoding="utf-8") == text
        print("contract up to date" if same else "contract out of date: run export_python.py")
        sys.exit(0 if same else 1)
    OUT.write_text(text, encoding="utf-8")
    print(f"wrote {OUT} ({len(text)} bytes)")


if __name__ == "__main__":
    main()
