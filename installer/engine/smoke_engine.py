"""Smoke test of a built KEVOS CAD Engine folder, run as the Companion runs it (`<folder>/python.exe -I -B -m opensketch.engine`)
through tests/engine_host.py:

- its hello and engine.json agree (version, protocol 1, jobs, tools), and it reports its Python
- the CAD kernel loads on this machine and a real job works (a standard part made with build123d and OpenCascade, handed
  to "SOLIDWORKS" as a STEP file in the job's folder)
- a job cancelled before it starts never runs; a job cancelled while it waits for SOLIDWORKS stops (CANCELLED)
- the engine leaves cleanly when the Companion says goodbye (exit code 0, no fatal error), and writes nothing into its
  own folder (bytecode included)

CI runs it on Windows after installer/engine/build_engine.py, and on the engine the MSI installed (installer-test.yml).

    python installer/engine/smoke_engine.py <engine folder>
"""
from __future__ import annotations

import json
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from tests.engine_host import EngineFailed, EngineHost  # noqa: E402

NUT = {"name": "sw_standard_part", "context": {"status": {"connected": True}},
       "arguments": {"kind": "hex_nut", "size": "M6-1", "length": None, "folder": None, "device": None}}


def files_of(folder: Path) -> set[str]:
    return {str(p.relative_to(folder)) for p in folder.rglob("*") if p.is_file()}


def main() -> int:
    folder = Path(sys.argv[1]).resolve()
    exe = folder / ("python.exe" if (folder / "python.exe").exists() else "bin/python")
    desc = json.loads((folder / "engine.json").read_text())
    before = files_of(folder)
    got: dict = {}
    hold = threading.Event()
    waiting = threading.Event()

    def solidworks(op, args, files_in):
        assert op == "import", op
        if str(args.get("filename", "")).startswith("Hex_Nut_M8"):   # the job to cancel: wait as a busy SOLIDWORKS would
            waiting.set()
            hold.wait(60)
        got.update(name=args.get("filename"), head=files_in["file"][:13])
        return {"ok": True, "result": {"doc": "C:\\Toolbox\\" + args["filename"].replace(".step", ".SLDPRT"), "kind": "part"}}, {}

    host = EngineHost(solidworks, cmd=[str(exe), "-I", "-B", "-m", "opensketch.engine"])
    failed: list[str] = []

    def check(ok: bool, what: str, detail: str = "") -> None:
        print(("ok    " if ok else "FAIL  ") + what + (f"  ({detail})" if detail and not ok else ""), flush=True)
        if not ok:
            failed.append(what)

    try:
        t0 = time.monotonic()
        hello = host.start()
        check({k: hello[k] for k in ("engine", "protocol", "jobs", "tools")} == {k: desc[k] for k in ("engine", "protocol", "jobs", "tools")},
              f"hello and engine.json agree: engine {hello['engine']}, protocol {hello['protocol']}", f"{hello} vs {desc}")
        check(hello["python"] == desc.get("python", hello["python"]), f"Python {hello['python']}", f"engine.json says {desc.get('python')}")
        print(f"      started in {time.monotonic() - t0:.1f} s", flush=True)
        t0 = time.monotonic()
        res, _ = host.run("cmd_SMOKE00000000000000000001", "tool", NUT, timeout=600)
        text = res["content"][0]["text"]
        check(not res["isError"] and '"standard"' in text and got.get("head") == b"ISO-10303-21;",
              f"a real job: a standard part made by the kernel and handed over as STEP ({time.monotonic() - t0:.1f} s)", text[:300])
        host.cancel("cmd_SMOKE00000000000000000002")
        try:
            host.run("cmd_SMOKE00000000000000000002", "tool", NUT, timeout=60)
            check(False, "a job cancelled before it starts never runs")
        except EngineFailed as exc:
            check(exc.code == "CANCELLED", "a job cancelled before it starts never runs", exc.code)
        result: dict = {}

        def busy_job():
            try:
                host.run("cmd_SMOKE00000000000000000003", "tool", dict(NUT, arguments=dict(NUT["arguments"], size="M8-1.25")), timeout=120)
                result["code"] = "succeeded"
            except EngineFailed as exc:
                result["code"] = exc.code
        th = threading.Thread(target=busy_job)
        th.start()
        check(waiting.wait(120), "the next job reached SOLIDWORKS")
        host.cancel("cmd_SMOKE00000000000000000003")
        hold.set()
        th.join(60)
        check(result.get("code") == "CANCELLED", "a job cancelled while it waits for SOLIDWORKS stops", result.get("code"))
        res, _ = host.run("cmd_SMOKE00000000000000000004", "tool", NUT, timeout=600)
        check(not res["isError"] and host.starts == 1, "the same engine takes the next job after a cancel", f"starts {host.starts}")
    finally:
        proc = host.proc
        host.stop()
    if proc is not None:
        code = proc.returncode
        fatal = [line for line in host.logs if "Fatal Python error" in line]
        check(code == 0 and not fatal, "the engine leaves cleanly when told goodbye (exit code 0)", f"exit {code}, {fatal[:1]}")
    new = sorted(files_of(folder) - before)
    check(not new, "nothing was written into the engine's folder", ", ".join(new[:5]))
    print(f"{'smoke test passed' if not failed else f'{len(failed)} check(s) failed'}: engine {desc['engine']}, Python {desc.get('python')}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
