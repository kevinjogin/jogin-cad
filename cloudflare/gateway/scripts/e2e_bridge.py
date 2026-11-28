"""Phase B3 side by side: the Python server and the gateway (local Workers runtime) get the same computers and the same
tool calls, and every answer must be the same text (after ids and times are replaced by placeholders).

It starts both servers itself: the Python server (python -m opensketch, a fresh data folder) and the gateway
(npx wrangler dev, a fresh local state, a throwaway SETUP_KEY in .dev.vars, removed afterwards). On each it sets up the
owner, then runs:
  1. no computer: status, a command, the computers' list;
  2. the add-in's direct link (protocol 1, a stand-in add-in 0.9.1, then 0.10.0): every relay tool, with the add-in's
     answers carrying floats (1000.0, 1e+16), a refusal, an exception, a screenshot file, the version checks;
  3. a paired computer (protocol 2, tests/bridge_fakes.FakeCompanion paired with the email and password in its
     window): the same tools through signed long polls, chunked files, a partial failure, command status and cancel.

    python cloudflare/gateway/scripts/e2e_bridge.py
"""
from __future__ import annotations

import base64
import contextlib
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[3]
GW = ROOT / "cloudflare/gateway"
TMP = Path(tempfile.mkdtemp(prefix="kevos-b3-"))
os.environ.setdefault("OPENSKETCH_DATA", str(TMP / "client"))  # opensketch.devicebridge's helpers are imported below
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))
from bridge_fakes import FakeCompanion, Refused  # noqa: E402
from opensketch import devicebridge as db  # noqa: E402

ACCEPT = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
results: list[tuple[bool, str]] = []


def check(ok: bool, what: str, detail: str = "") -> None:
    results.append((bool(ok), what))
    print(("ok    " if ok else "FAIL  ") + what + (f"\n      {detail}" if detail and not ok else ""), flush=True)


# ------------------------------------------------------------------ what SOLIDWORKS answers (the same on both servers)

def answer(op: str, args: dict) -> tuple[dict, dict[str, bytes]]:
    if op == "status":
        return {"sw_version": "30.5.0", "docs": [{"doc": "C:\\OS\\Box.SLDPRT", "title": "Box", "kind": "part", "active": True, "unsaved": False}]}, {}
    if op == "screenshot":
        return {"file": "shot.png", "title": "Box", "view": args.get("view"), "width": args.get("width")}, {"shot.png": PNG}
    if op == "delete":
        raise Refused("Boss-Extrude1 has children: Fillet1. Delete them first or pass dry_run.", {"children": ["Fillet1"], "deleted": []},
                      code="SW_REFUSED")
    if op == "undo" and args.get("steps") == 7:
        raise RuntimeError("Undo failed (nothing to undo)")
    if op == "geometry":
        raise RuntimeError("no geometry in this test")
    return {"op": op, "echo": args, "volume_change": 1000.0, "ratio": 0.1, "big": 1e16, "small": 1e-05, "count": 3,
            "name": "Kühler \u00e9", "bbox": [[0.0, 0.0, -60.0], [100.0, 20.0, 0.0]]}, {}


def companion_handler(op, params, files_in, files_out):
    res, files = answer(op, params)
    files_out.update(files)
    return res


class Addin:
    """The add-in's direct link (protocol 1), as tests/test_swbridge.FakeAddin, answering with answer()."""

    def __init__(self, base: str, key: str, version: str):
        self.base, self.h = base, {"Authorization": f"Bearer {key}"}
        self.stop = False
        r = httpx.post(base + "/mcp/sw/hello", json={"client": "addin", "version": version, "sw_version": "30.5.0",
                                                     "machine": "TESTPC", "protocol": 1}, headers=self.h)
        assert r.status_code == 200, r.text
        self.session = r.json()["session"]
        self.got: list[dict] = []
        self.th = threading.Thread(target=self.loop, daemon=True)
        self.th.start()

    def loop(self):
        with httpx.Client(timeout=40) as c:
            while not self.stop:
                try:
                    r = c.get(self.base + "/mcp/sw/next", params={"session": self.session, "wait": 1}, headers=self.h)
                except httpx.HTTPError:
                    return
                if r.status_code != 200:
                    if r.status_code == 204:
                        continue
                    return
                cmd = r.json()
                self.got.append(cmd)
                body = {"session": self.session, "id": cmd["id"]}
                try:
                    res, files = answer(cmd["op"], cmd["args"])
                    for name, raw in files.items():
                        u = c.post(self.base + "/mcp/sw/file", params={"session": self.session, "id": cmd["id"], "name": name},
                                   content=raw, headers=self.h)
                        assert u.status_code == 200, u.text
                    body.update(ok=True, result=res, error=None)
                except Refused as exc:
                    body.update(ok=False, result=exc.result, error=str(exc), code=exc.code)
                except Exception as exc:
                    body.update(ok=False, result={}, error=f"{type(exc).__name__}: {exc}")
                c.post(self.base + "/mcp/sw/result", json=body, headers=self.h)

    def close(self):
        self.stop = True
        self.th.join(5)


class PairedCompanion(FakeCompanion):
    """FakeCompanion paired from its own window (email and password), so it works against any server over HTTP."""

    def __init__(self, base: str, email: str, password: str, handler=None, engine=None, name: str = "TESTPC"):
        super().__init__(base, handler or companion_handler, approve=False, poll_wait=2.0, engine=engine, name=name)
        if engine is not None:
            engine.solve = self.solve   # its sketch solves go to the service (POST /v2/device/solve)
        r = self.post("/v2/devices/pair/password", {"email": email, "password": password, "name": self.name})
        assert r.status_code == 200 and r.json()["status"] == "approved", r.text
        out = r.json()
        self.device_id, self.gateway_jwk = out["device_id"], out["gateway_jwk"]
        self.kid = self.device_id
        self.gw = db.jwk_public_key(self.gateway_jwk)
        self.instances = [self.instance(0)]
        self.hello()
        self.th = threading.Thread(target=self.loop, daemon=True)
        self.th.start()


# ------------------------------------------------------------------ the two servers

def wait_up(url: str, seconds: float = 90) -> None:
    end = time.time() + seconds
    while time.time() < end:
        try:
            if httpx.get(url + "/healthz", timeout=2).status_code == 200:
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.5)
    raise SystemExit(f"{url} did not start")


class Server:
    def __init__(self, name: str, base: str, setup_key: str | None):
        self.name, self.base = name, base
        self.web = httpx.Client(base_url=base, follow_redirects=False, timeout=60)
        self.email, self.password = "owner@example.test", "owner-" + secrets.token_hex(8)
        if setup_key:
            r = self.web.get("/setup", params={"key": setup_key})
            assert r.status_code == 200, r.text[:200]
        r = self.web.post("/setup", data={"name": "Owner", "email": self.email, "new_password": self.password, "next": "/"},
                          headers={"Origin": base})
        assert r.status_code == 303, (r.status_code, r.text[:300])
        info = self.web.get("/api/solidworks").json()
        self.mcp_url = info["private_url"]
        self.key = info["key"]
        self.n = 0

    def call(self, tool: str, args: dict) -> dict:
        self.n += 1
        body = {"jsonrpc": "2.0", "id": self.n, "method": "tools/call", "params": {"name": tool, "arguments": args}}
        r = httpx.post(self.mcp_url, json=body, headers=ACCEPT, timeout=900)
        m = re.search(r"event: message\r\ndata: (.*)\r\n\r\n", r.text)
        assert m, (self.name, tool, r.status_code, r.text[:300])
        return json.loads(m.group(1))["result"]


VOLATILE = [
    (re.compile(r"\b(cmd|dev|cor|swi|msg|ses|pair|blob)_[0-9A-HJKMNP-TV-Z]{26}\b"), r"\1_<id>"),
    (re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z"), "<time>"),
    (re.compile(r'"(since|last_seen_s|for_s|last_seen|created|updated|paired_at|seen_s)": [0-9.e+-]+'), r'"\1": <n>'),
    (re.compile(r'"session": "[^"]*"'), '"session": "<s>"'),
    (re.compile(r'"session_id": "[^"]*"'), '"session_id": "<s>"'),
    (re.compile(r'"(id|device_id)": "c\d+"'), r'"\1": "c<n>"'),
    (re.compile(r"\b(\d+) s ago"), "<n> s ago"),
    (re.compile(r"http://127\.0\.0\.1:879[01]"), "<this server>"),  # each server names its own address
]


def norm(text: str) -> str:
    for rx, sub in VOLATILE:
        text = rx.sub(sub, text)
    return text


def first_diff(a: str, b: str) -> str:
    i = next((k for k, (x, y) in enumerate(zip(a, b)) if x != y), min(len(a), len(b)))
    return f"from character {i}:\n      python:  {a[max(0, i - 120):i + 200]!r}\n      gateway: {b[max(0, i - 120):i + 200]!r}"


def same(py: Server, gw: Server, tool: str, args: dict, label: str = "", drop: tuple[str, ...] = ()) -> tuple[dict, dict]:
    a, b = py.call(tool, args), gw.call(tool, args)
    what = f"{tool}{' (' + label + ')' if label else ''}"

    def flat(res):
        parts = []
        for c in res.get("content", []):
            if c.get("type") == "text":
                t = c["text"]
                if drop:
                    d = json.loads(t)
                    for k in drop:
                        d.pop(k, None)
                    t = json.dumps(d)
                parts.append("text:" + norm(t))
            else:
                parts.append(f"{c.get('type')}:{c.get('mimeType')}:{c.get('data')}")
        return parts, bool(res.get("isError"))

    fa, fb = flat(a), flat(b)
    check(fa == fb, what, f"python:  {fa}\n      gateway: {fb}")
    return a, b


# ------------------------------------------------------------------ the kernel tools (B4: the engine on the computer)

def sim_handlers(sim):
    """SimSW (tests/test_sw_selftest.py, SOLIDWORKS answered by the kernel) as a Companion's handler and as an engine
    host's handler."""
    from tests.test_sw_selftest import SimRefusal

    def run(op, a):
        a = {k: v for k, v in a.items() if v is not None}
        return getattr(sim, "op_" + op)(a)

    def for_companion(op, a, files_in, out):
        try:
            res, files = run(op, dict(a, _bytes=sum(len(b) for b in files_in.values())) if files_in else a)
        except SimRefusal as exc:
            raise Refused(str(exc), exc.result) from None
        out.update(files)
        return res

    def for_engine(op, a, files_in):
        try:
            res, files = run(op, dict(a, _bytes=sum(len(b) for b in files_in.values())) if files_in else a)
        except SimRefusal as exc:
            return {"ok": False, "result": exc.result, "error": str(exc), "code": "SW_REFUSED"}, {}
        return {"ok": True, "result": res}, files
    return for_companion, for_engine


def kernel_tools(py: Server, gw: Server) -> None:
    """Each server gets a computer whose SOLIDWORKS is its own SimSW; the gateway's computer runs the KEVOS CAD Engine.
    Both build the same models through the tools, then every kernel tool must answer the same."""
    from tests.engine_host import EngineHost
    from tests.test_sw_selftest import SimSW
    from opensketch import sw_selftest
    print("-- the kernel tools: in the Python server, and in the KEVOS CAD Engine on the gateway's computer")
    sims = [SimSW(), SimSW()]
    hp, _ = sim_handlers(sims[0])
    hg, he = sim_handlers(sims[1])
    host = EngineHost(he)
    pcs = [PairedCompanion(py.base, py.email, py.password, handler=hp, name="CADPC"),
           PairedCompanion(gw.base, gw.email, gw.password, handler=hg, engine=host, name="CADPC")]
    try:
        same(py, gw, "sw_list_devices", {}, "the computer with SOLIDWORKS")
        dev = {"device": "CADPC"}
        part = same(py, gw, "sw_create_document", {"name": "Plate", "kind": "part", **dev})
        doc = json.loads(part[0]["content"][0]["text"])["doc"]
        feats = json.loads((ROOT / "tests/reference_parts/block_hole_off_centre.json").read_text())["features"]
        same(py, gw, "sw_add_features", {"doc": doc, "features": feats, **dev}, "with the prediction (SimSW compares it)")
        topo = same(py, gw, "sw_body_topology", {"doc": doc, **dev})[0]
        faces = json.loads(topo["content"][0]["text"])["faces"]
        same(py, gw, "sw_body_topology", {"doc": doc, "kind": "edges", "near": [25, 20, -15], "limit": 3, **dev}, "edges near a point")
        same(py, gw, "sw_measure_items", {"doc": doc, "a": {"face": faces[0]["ref"]}, "b": {"face": faces[1]["ref"]}, **dev})
        same(py, gw, "sw_preview", {"doc": doc, "width": 320, "height": 240, **dev}, "rendered", drop=("download_url", "expires_at"))
        same(py, gw, "sw_preview", {"doc": doc, "view": "top", "width": 200, "height": 200, "section": {"point": [50, 10, -30], "normal": [0, 0, 1]}, **dev},
             "a section", drop=("download_url", "expires_at"))
        blocks = []
        for name, (w, d, h) in {"A": (40, 20, 10), "B": (10, 10, 10)}.items():
            r = same(py, gw, "sw_create_document", {"name": name, "kind": "part", **dev}, "block " + name)[0]
            bdoc = json.loads(r["content"][0]["text"])["doc"]
            same(py, gw, "sw_batch", {"doc": bdoc, "steps": [{"tool": "sw_add_features", "args": {"features": sw_selftest.block_steps(w, d, h)[0][1]}}], **dev},
                 "block " + name + " (batch, with the prediction)")
            blocks.append(bdoc)
        r = same(py, gw, "sw_create_document", {"name": "Asm", "kind": "assembly", **dev}, "assembly")[0]
        asm = json.loads(r["content"][0]["text"])["doc"]
        same(py, gw, "sw_insert_component", {"doc": asm, "part": blocks[0], "fixed": True, **dev})
        same(py, gw, "sw_insert_component", {"doc": asm, "part": blocks[1], "position": [35, 5, 5], **dev})
        same(py, gw, "sw_check_interference", {"doc": asm, **dev})
        same(py, gw, "sw_check_interference", {"doc": doc, **dev}, "a part: the tool's own refusal")
        same(py, gw, "sw_find_mate_candidates", {"doc": asm, **dev})
        same(py, gw, "sw_standard_part", {"kind": "socket_head_cap_screw", "size": "M6-1", "length": 20, **dev})
        same(py, gw, "sw_standard_part", {"kind": "hex_nut", "size": "M99-9", **dev}, "a size that does not exist")
        same(py, gw, "sw_body_topology", {"doc": "C:\\nope.SLDPRT", **dev}, "SOLIDWORKS refuses")
        for stage in ("plate", "shapes", "assembly"):
            a, b = py.call("sw_selftest", {"stage": stage, **dev}), gw.call("sw_selftest", {"stage": stage, **dev})
            ta, tb = json.loads(a["content"][0]["text"]), json.loads(b["content"][0]["text"])
            ta["seconds"] = tb["seconds"] = 0
            check(norm(json.dumps(ta)) == norm(json.dumps(tb)) and not tb["failed"] and a.get("isError") == b.get("isError"),
                  f"sw_selftest ({stage}): every step as in the Python server, all ok", first_diff(norm(json.dumps(ta)), norm(json.dumps(tb))))
        check(host.refused == [] and host.starts == 1, "the engine asked SOLIDWORKS only for what each job may do, one engine throughout",
              f"refused {host.refused}, starts {host.starts}")
        cmds = gw.web.get("/api/commands").json()["commands"]
        eng = [c for c in cmds if c["op"] == "engine"]
        check(len(eng) >= 12 and all(c["status"] == "succeeded" for c in eng), "History lists each engine job as a signed command that succeeded",
              f"{len(eng)} engine commands, statuses {sorted({c['status'] for c in eng})}")
    finally:
        for pc in pcs:
            pc.close()
        host.stop()


@contextlib.contextmanager
def two_servers():
    """The Python server (port 8791, a fresh data folder) and the gateway (wrangler dev, port 8790, a fresh local state and
    a throwaway SETUP_KEY in .dev.vars, removed afterwards), each with its owner set up."""
    setup_key = secrets.token_urlsafe(24)
    procs: list[subprocess.Popen] = []
    dev_vars = GW / ".dev.vars"
    had_vars = dev_vars.exists()
    try:
        env = dict(os.environ, OPENSKETCH_DATA=str(TMP / "python"), OPENSKETCH_CAD_WORKERS="0", OPENSKETCH_WAKE_GRACE="0",
                   OPENSKETCH_PUBLIC_URL="http://127.0.0.1:8791")
        procs.append(subprocess.Popen([sys.executable, "-m", "opensketch", "--port", "8791", "--no-browser"], cwd=ROOT, env=env,
                                      stdout=open(TMP / "python.log", "w"), stderr=subprocess.STDOUT, start_new_session=True))
        if not had_vars:
            dev_vars.write_text(f"SETUP_KEY={setup_key}\nKEVOS_WAKE_GRACE=0\n")
        procs.append(subprocess.Popen(["npx", "wrangler", "dev", "--port", "8790", "--persist-to", str(TMP / "wrangler"),
                                       "--var", "KEVOS_PUBLIC_URL:http://127.0.0.1:8790"], cwd=GW,
                                      stdout=open(TMP / "wrangler.log", "w"), stderr=subprocess.STDOUT, start_new_session=True))
        wait_up("http://127.0.0.1:8791")
        wait_up("http://127.0.0.1:8790")
        yield Server("python", "http://127.0.0.1:8791", None), Server("gateway", "http://127.0.0.1:8790", setup_key)
    finally:
        for p in procs:  # each in its own process group: npx, wrangler and workerd go together
            try:
                os.killpg(p.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        for p in procs:
            try:
                p.wait(15)
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)
        if not had_vars and dev_vars.exists():
            dev_vars.unlink()


def summary() -> int:
    bad = [w for ok, w in results if not ok]
    print(f"\n{len(results) - len(bad)} of {len(results)} passed" + (f"; logs in {TMP}" if bad else ""))
    if not bad:
        shutil.rmtree(TMP, ignore_errors=True)
    return 1 if bad else 0


def main() -> int:
    with two_servers() as (py, gw):
        print("-- no computer")
        same(py, gw, "sw_status", {})
        same(py, gw, "sw_list_devices", {})
        same(py, gw, "sw_save", {}, "not connected")
        same(py, gw, "sw_command_status", {"command_id": "cmd_nope"}, "unknown command")
        same(py, gw, "sw_cancel_command", {"command_id": "cmd_nope"}, "unknown command")

        print("-- the add-in's direct link, add-in 0.9.1")
        addins = [Addin(py.base, py.key, "0.9.1"), Addin(gw.base, gw.key, "0.9.1")]
        same(py, gw, "sw_status", {}, "connected")
        same(py, gw, "sw_list_devices", {}, "direct add-in")
        same(py, gw, "sw_get_drawing", {}, "add-in too old")
        same(py, gw, "sw_edit_drawing", {"actions": [{"do": "note", "text": "A", "at": [10, 10]}]}, "add-in too old")
        same(py, gw, "sw_create_document", {"name": "Plate", "kind": "part", "units": "mm"})
        same(py, gw, "sw_open_document", {"path": "C:\\OS\\Box.SLDPRT"})
        same(py, gw, "sw_save", {"doc": "Box", "path": "C:\\OS\\Box2.SLDPRT"})
        same(py, gw, "sw_get_document", {"doc": "Box", "sketches": True})
        same(py, gw, "sw_delete_items", {"features": ["Boss-Extrude1"]}, "refused with a partial result")
        same(py, gw, "sw_undo", {"steps": 2})
        same(py, gw, "sw_undo", {"steps": 7}, "an exception in SOLIDWORKS")
        same(py, gw, "sw_undo", {"steps": 30}, "argument out of range")
        same(py, gw, "sw_set_parameter", {"name": "wall", "expression": "2.5", "comment": "Wall"})
        same(py, gw, "sw_set_equation", {"target": "D1@Sketch1", "expression": "wall * 2"})
        same(py, gw, "sw_insert_component", {"part": "C:\\OS\\Pin.SLDPRT", "position": [10, 0, 2.5], "rotation": [0, 90, 0]})
        same(py, gw, "sw_add_mate", {"type": "concentric", "refs": [{"component": "Base-1", "axis": {"point": [0, 0, 0], "dir": [0, 0, 1]}},
                                                                    {"component": "Pin-1", "axis": {"point": [0, 0, 0], "dir": [0, 0, 1]}}],
                                     "align": "aligned"})
        same(py, gw, "sw_inspect_design", {"doc": "Box"})
        part = json.loads((ROOT / "tests/reference_parts/block_hole_off_centre.json").read_text())["features"]
        same(py, gw, "sw_add_features", {"features": part, "predict": False, "summary": "Block"}, "sketches solved")
        same(py, gw, "sw_add_features", {"features": [{"id": "e9", "type": "extrude", "depth": -5}, {"id": "x", "type": "spline_magic"}]},
             "input problems")
        over = json.loads(json.dumps(part[:1]))
        over[0]["constraints"] = [{"type": "distance", "a": "s1a", "b": "s1b", "value": 100}, {"type": "distance", "a": "s1a", "b": "s1b", "value": 90}]
        same(py, gw, "sw_add_features", {"features": over, "predict": False}, "over defined sketch")
        same(py, gw, "sw_batch", {"steps": [{"tool": "sw_set_parameter", "args": {"name": "wall", "expression": "3"}},
                                            {"tool": "sw_set_equation", "args": {"target": "D1@Sketch1", "expression": "wall"}},
                                            {"tool": "sw_add_mate", "args": {"type": "coincident", "refs": [{"ref": "Front Plane"}, {"ref": "Top Plane"}]}}],
                                  "doc": "Asm", "summary": "Params"})
        same(py, gw, "sw_batch", {"steps": [{"tool": "sw_delete_items", "args": {}}]}, "a tool a batch cannot run")
        same(py, gw, "sw_batch", {"steps": [{"tool": "sw_set_parameter", "args": None}]}, "args null")
        same(py, gw, "sw_batch", {"steps": [{"tool": "sw_add_features", "args": {"features": [{"id": "e1", "type": "extrude"}]}}]}, "feature problems")
        same(py, gw, "sw_batch", {"steps": []}, "empty")
        same(py, gw, "sw_create_drawing", {"doc": "Box", "scale": "2:1", "properties": {"Title": "Plate", "Revision": "A"}})
        same(py, gw, "sw_create_drawing", {"doc": "Box", "views": ["front", "front", "isometric"], "notes": []}, "views and no notes")
        same(py, gw, "sw_create_drawing", {"scale": "2:0"}, "bad scale")
        same(py, gw, "sw_create_drawing", {"properties": {"Ti\"tle": "x"}}, "bad property name")
        same(py, gw, "sw_edit_drawing", {"actions": [{"do": "zoom"}, {"do": "section", "view": "V1"}, {"do": "move", "view": "V1", "to": [1]},
                                                     {"do": "scale", "view": "V1", "scale": "x"}, {"do": "display", "view": "V1", "style": "neon"},
                                                     {"do": "note", "text": "N", "at": [1, 2], "height": 30},
                                                     {"do": "properties", "set": {}}, {"do": "toString"}]}, "every input problem")
        same(py, gw, "sw_preview", {"screenshot": True, "view": "front", "width": 640, "height": 480}, "screenshot", drop=("download_url", "expires_at"))
        same(py, gw, "sw_preview", {"screenshot": True, "width": 100}, "too small")
        for x in addins:
            x.close()

        print("-- the add-in's direct link, add-in 0.10.0")
        addins = [Addin(py.base, py.key, "0.10.0"), Addin(gw.base, gw.key, "0.10.0")]
        same(py, gw, "sw_get_drawing", {"doc": "Box.SLDDRW"})
        same(py, gw, "sw_edit_drawing", {"doc": "Box.SLDDRW", "actions": [
            {"do": "section", "view": "Drawing View1", "direction": "horizontal", "fraction": [0.5, 0.5], "label": "A", "place": [200, 100]},
            {"do": "detail", "view": "Drawing View1", "through": [10, 0, 5], "radius": 12, "scale": "2:1", "place": [300, 80]},
            {"do": "scale", "view": "Drawing View1", "scale": "sheet"}, {"do": "properties", "set": {"Title": "Plate"}},
            {"do": "sheet", "scale": "1:2", "projection": "first"}, {"do": "bom", "view": "Drawing View1", "at": [400, 280], "type": "parts"}]})
        got = [a.got[-1]["args"] for a in addins]
        check(got[0] == got[1], "the add-in gets the same edit_drawing actions (scales as numbers)", f"{got}")
        for x in addins:
            x.close()

        print("-- a paired computer (protocol 2)")
        comps = [PairedCompanion(py.base, py.email, py.password), PairedCompanion(gw.base, gw.email, gw.password)]
        same(py, gw, "sw_list_devices", {})
        same(py, gw, "sw_status", {}, "through the Companion")
        same(py, gw, "sw_save", {"doc": "Box"}, "through the Companion")
        same(py, gw, "sw_delete_items", {"features": ["Boss-Extrude1"], "dry_run": True}, "refused through the Companion")
        same(py, gw, "sw_undo", {"steps": 7}, "an exception through the Companion")
        same(py, gw, "sw_preview", {"screenshot": True, "width": 800, "height": 600}, "screenshot in chunks", drop=("download_url", "expires_at"))
        same(py, gw, "sw_add_features", {"features": part, "predict": False}, "through the Companion")
        same(py, gw, "sw_edit_drawing", {"actions": [{"do": "note", "text": "SEE NOTE 2", "at": [20, 20], "height": 3.5}]}, "through the Companion")
        same(py, gw, "sw_status", {"device": "NOPE"}, "an unknown computer")
        # B4 security: a computer without the engine is never sent an engine command; the solver is only for an open one
        before = len(comps[1].got)
        r = gw.call("sw_body_topology", {})
        check(r.get("isError") and "needs the KEVOS CAD Engine on TESTPC" in r["content"][0]["text"] and len(comps[1].got) == before,
              "a kernel tool on a computer without the engine says what is needed, and sends nothing", r["content"][0]["text"][:200])
        last = comps[1].got[-1]["command_id"] if comps[1].got else "cmd_X"
        rs = comps[1].post("/v2/device/solve", {"command_id": last, "sketches": [], "entities": False})
        check(rs.status_code == 404, "the sketch solver refuses a computer with no open engine command (even with a real command id)", rs.status_code)
        ru = httpx.post(gw.base + "/v2/device/solve", json={"command_id": last, "sketches": []}, timeout=30)
        check(ru.status_code == 401, "the sketch solver refuses an unsigned request", ru.status_code)
        cmds = [s.web.get("/api/commands").json() for s in (py, gw)]
        check(norm(json.dumps(cmds[0])) == norm(json.dumps(cmds[1])), "History (/api/commands) lists the same commands",
              f"\n      python:  {norm(json.dumps(cmds[0]))[:600]}\n      gateway: {norm(json.dumps(cmds[1]))[:600]}")
        ids = [c["commands"][0]["id"] if isinstance(c, dict) else c[0]["id"] for c in cmds]
        a, b = py.call("sw_command_status", {"command_id": ids[0]}), gw.call("sw_command_status", {"command_id": ids[1]})
        ta, tb = norm(a["content"][0]["text"]), norm(b["content"][0]["text"])
        check(ta == tb, "sw_command_status of the last command", f"python:  {ta}\n      gateway: {tb}")
        a, b = py.call("sw_cancel_command", {"command_id": ids[0]}), gw.call("sw_cancel_command", {"command_id": ids[1]})
        ta, tb = norm(a["content"][0]["text"]), norm(b["content"][0]["text"])
        check(ta == tb, "sw_cancel_command of a finished command", f"python:  {ta}\n      gateway: {tb}")
        check(comps[0].rejected == comps[1].rejected == [], "both computers verified every command's signature")
        for c in comps:
            c.close()

        print("-- pairing in the browser (the installer opens /devices/pair)")
        waiting = [FakeCompanion(s.base, companion_handler, name="SECONDPC", approve=False) for s in (py, gw)]
        pages = []
        for s, w in zip((py, gw), waiting):
            code = w.pair["user_code"]
            r = s.web.get("/devices/pair", params={"code": code})
            pages.append(norm(r.text.replace(code, "<code>")))
        check(pages[0] == pages[1], "the pairing page is the same HTML", first_diff(*pages))
        done = []
        for s, w in zip((py, gw), waiting):
            r = s.web.post("/devices/pair", data={"code": w.pair["user_code"], "name": "Second PC"}, headers={"Origin": s.base})
            done.append(norm(r.text))
            p = w.post("/v2/devices/pair/poll", {})
            check(p.status_code == 200 and p.json()["status"] == "approved", f"{s.name}: the computer sees its pairing approved", p.text[:200])
        check(done[0] == done[1] and "Second PC is now on your account." in done[0], "the confirmation page is the same HTML", first_diff(*done))
        for w in waiting:
            w.close()
        same(py, gw, "sw_list_devices", {}, "two computers, one online")

        kernel_tools(py, gw)

    return summary()


if __name__ == "__main__":
    sys.exit(main())
