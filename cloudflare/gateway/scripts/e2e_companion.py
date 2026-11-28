"""B4 with the real C# Companion: the Python server and the gateway each get a computer that is the real Companion and
add-in pipe link (solidworks/tests/BridgeProbe; SOLIDWORKS is a stand-in that sends a STEP box); the gateway's computer
also runs the real KEVOS CAD Engine (opensketch/engine.py) through EngineHost. Every kernel tool must answer the same on
both, and keep answering after the Companion restarts with its saved identity (as after a Windows restart).

    python cloudflare/gateway/scripts/e2e_companion.py      # needs the .NET 8 SDK, node and the kernel's packages
"""
from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from e2e_bridge import ROOT, TMP, check, first_diff, norm, same, summary, two_servers  # noqa: E402

PROBE = ROOT / "solidworks" / "tests" / "BridgeProbe"
DOC = "C:\\OS\\Box.SLDPRT"


class Probe:
    """The C# Companion with its add-in link (BridgeProbe), started with a data folder (its identity) of its own."""

    def __init__(self, dll: Path, base: str, data: Path, step: Path, engine: bool):
        env = dict(os.environ)
        if engine:
            env.update(KEVOS_PROBE_ENGINE=sys.executable, KEVOS_PROBE_ROOT=str(ROOT))
        self.p = subprocess.Popen(["dotnet", str(dll), base, str(data), str(step)], stdout=subprocess.PIPE, stdin=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, text=True, bufsize=1, env=env)
        self.lines: queue.Queue = queue.Queue()
        self.all: list[str] = []
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            line = line.rstrip("\n")
            self.all.append(line)
            self.lines.put(line)

    def wait_for(self, prefix: str, timeout: float = 90) -> str:
        end = time.time() + timeout
        while time.time() < end:
            try:
                line = self.lines.get(timeout=0.5)
            except queue.Empty:
                continue
            if line.startswith(prefix):
                return line
        raise AssertionError(f"no {prefix!r} from the probe: " + "\n".join(self.all[-30:]))

    def quit(self):
        try:
            self.p.stdin.write("quit\n")
            self.p.stdin.flush()
            self.p.wait(30)
        except Exception:  # noqa: BLE001
            self.p.kill()


def build_probe() -> Path:
    env = dict(os.environ, DOTNET_CLI_TELEMETRY_OPTOUT="1", DOTNET_NOLOGO="1")
    r = subprocess.run(["dotnet", "build", "-c", "Release", "-nologo", "-v", "quiet"], cwd=PROBE, env=env, capture_output=True, text=True, timeout=600)
    assert r.returncode == 0, r.stdout + r.stderr
    return PROBE / "bin" / "Release" / "net8.0" / "BridgeProbe.dll"


def box_step(path: Path) -> None:
    from build123d import Box, export_step
    export_step(Box(40, 30, 20), str(path))


def pair(server, probe: Probe) -> None:
    code = probe.wait_for("PAIR ").split()[1]
    r = server.web.post("/devices/pair", data={"code": code, "name": "PROBE-PC"}, headers={"Origin": server.base})
    assert r.status_code == 200 and "is now on your account" in r.text, r.text[-400:]
    probe.wait_for("PAIRED ")
    probe.wait_for("READY ")


def main() -> int:
    dll = build_probe()
    step = TMP / "box.step"
    box_step(step)
    with two_servers() as (py, gw):
        data_py, data_gw = TMP / "probe-python", TMP / "probe-gateway"
        data_gw.mkdir(parents=True, exist_ok=True)
        desc = subprocess.run([sys.executable, "-m", "opensketch.engine", "--describe"], cwd=ROOT, capture_output=True, text=True, check=True)
        (data_gw / "engine.json").write_text(desc.stdout)   # what the MSI's build writes beside the engine
        probes = {"py": Probe(dll, py.base, data_py, step, engine=False), "gw": Probe(dll, gw.base, data_gw, step, engine=True)}
        try:
            pair(py, probes["py"])
            pair(gw, probes["gw"])
            print("-- the kernel tools through the real C# Companion; the gateway's runs the KEVOS CAD Engine")
            dev = {"device": "PROBE-PC", "doc": DOC}
            topo = same(py, gw, "sw_body_topology", dev)[0]
            faces = json.loads(topo["content"][0]["text"])["faces"]
            check(len(faces) == 6, "the box read from SOLIDWORKS' STEP has 6 faces", len(faces))
            same(py, gw, "sw_body_topology", {**dev, "kind": "edges", "limit": 4}, "edges")
            same(py, gw, "sw_measure_items", {**dev, "a": {"face": faces[0]["ref"]}, "b": {"face": faces[1]["ref"]}})
            same(py, gw, "sw_preview", {**dev, "width": 256, "height": 192}, "rendered", drop=("download_url", "expires_at"))
            same(py, gw, "sw_check_interference", dev, "a part: the tool's own refusal")
            feats = [{"id": "s1", "type": "sketch", "plane": {"ref": "Top Plane"}, "entities": [
                {"id": "c", "type": "point", "x": 0, "y": 0}, {"id": "k", "type": "circle", "center": "c", "r": 5}], "constraints": []},
                {"id": "e1", "type": "extrude", "sketch": "s1", "op": "cut", "end": "through_all"}]
            a, b = same(py, gw, "sw_add_features", {**dev, "features": feats}, "the prediction reaches SOLIDWORKS")
            rows = json.loads(b["content"][0]["text"])["features"]
            check(rows[1]["had_expect"] is True, "the engine's prediction went with the feature to the add-in", rows)
            same(py, gw, "sw_standard_part", {"kind": "hex_nut", "size": "M6-1", "device": "PROBE-PC"})
            print("-- the gateway's Companion restarts (as after a Windows restart): same identity, a new engine")
            probes["gw"].quit()
            probes["gw"] = Probe(dll, gw.base, data_gw, step, engine=True)
            probes["gw"].wait_for("READY ")
            same(py, gw, "sw_body_topology", dev, "after the restart")
            log = "\n".join(probes["gw"].all)
            check(log.count("engine 1.0.0 started") == 1 and "refused" not in log, "one engine started after the restart, nothing refused",
                  first_diff("", log[-1500:]))
            cmds = gw.web.get("/api/commands").json()["commands"]
            eng = [c for c in cmds if c["op"] == "engine"]
            check(len(eng) >= 8 and all(c["status"] == "succeeded" for c in eng), "every engine job is a signed command that succeeded",
                  [(c["tool"], c["status"]) for c in eng])
        finally:
            for p in probes.values():
                p.quit()
    return summary()


if __name__ == "__main__":
    sys.exit(main())
