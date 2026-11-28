"""Smoke test of a built KEVOS CAD Engine folder, run as the Companion runs it (`<folder>/python.exe -I -m opensketch.engine`)
through tests/engine_host.py: its hello and description agree, the CAD kernel loads on this machine, and a real job
works (a standard part made with build123d and OpenCascade, handed to "SOLIDWORKS" as a STEP file in the job's folder).
CI runs it on Windows after installer/engine/build_engine.py.

    python installer/engine/smoke_engine.py installer/out/engine
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from tests.engine_host import EngineHost  # noqa: E402


def main() -> int:
    folder = Path(sys.argv[1]).resolve()
    exe = folder / ("python.exe" if (folder / "python.exe").exists() else "bin/python")
    desc = json.loads((folder / "engine.json").read_text())
    got = {}

    def solidworks(op, args, files_in):
        assert op == "import", op
        got.update(name=args.get("filename"), head=files_in["file"][:13])
        return {"ok": True, "result": {"doc": "C:\\Toolbox\\" + args["filename"].replace(".step", ".SLDPRT"), "kind": "part"}}, {}

    host = EngineHost(solidworks, cmd=[str(exe), "-I", "-m", "opensketch.engine"])
    try:
        hello = host.start()
        assert {k: hello[k] for k in ("engine", "protocol", "jobs", "tools")} == {k: desc[k] for k in ("engine", "protocol", "jobs", "tools")}, (hello, desc)
        res, _ = host.run("cmd_SMOKE00000000000000000001", "tool", {
            "name": "sw_standard_part", "context": {"status": {"connected": True}},
            "arguments": {"kind": "hex_nut", "size": "M6-1", "length": None, "folder": None, "device": None}}, timeout=600)
        text = res["content"][0]["text"]
        assert not res["isError"] and '"standard"' in text, text
        assert got["head"] == b"ISO-10303-21;", got
        print(f"engine {hello['engine']} on Python {hello['python']}: ok ({got['name']}, {text[:120]}...)")
    finally:
        host.stop()
        if host.logs:
            print("\n".join(host.logs[-20:]), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
