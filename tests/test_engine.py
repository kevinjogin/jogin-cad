"""The KEVOS CAD Engine (opensketch/engine.py) run as the Companion runs it: a separate process on standard input and
output (tests/engine_host.py). Each kernel tool's answer through the engine must be the Python server's own answer for
the same SOLIDWORKS (two SimSW copies built the same way), byte for byte; and the engine must stay inside its job:
the SOLIDWORKS operations its job allows, its job's folder, no port, cancel and restart."""

from __future__ import annotations

import base64
import copy
import json
import threading
import time

import anyio
import pytest

from opensketch import engine, sw_selftest, sw_tools, swbridge
from tests.engine_host import ALLOWED, EngineFailed, EngineHost, have_node, node_solver
from tests.test_sw_selftest import SimRefusal, SimSW

pytestmark = pytest.mark.skipif(not have_node(), reason="the sketch solver needs node")

PLATE = json.loads(open("tests/reference_parts/block_hole_off_centre.json").read())["features"]


def handler_for(sim: SimSW, calls: list | None = None):
    def handle(op, args, files_in):
        a = {k: v for k, v in args.items() if v is not None}
        if files_in:
            a["_bytes"] = sum(len(b) for b in files_in.values())
        if calls is not None:
            calls.append(op)
        try:
            res, files = getattr(sim, "op_" + op)(a)
        except SimRefusal as exc:
            return {"ok": False, "result": exc.result, "error": str(exc), "code": "SW_REFUSED"}, {}
        return {"ok": True, "result": res}, files
    return handle


def build(sim: SimSW) -> dict:
    """A part (the reference block with an off-centre hole) and an assembly of two blocks that overlap."""
    part = sim.op_create_document({"name": "Plate", "kind": "part"})[0]["doc"]
    feats, problems, _ = sw_tools._solve(copy.deepcopy(PLATE))
    assert not problems
    sim.op_add_features({"doc": part, "features": feats})
    blocks = []
    for name, (w, d, h) in {"A": (40, 20, 10), "B": (10, 10, 10)}.items():
        doc = sim.op_create_document({"name": name, "kind": "part"})[0]["doc"]
        f, _, _ = sw_tools._solve(sw_selftest.block_steps(w, d, h)[0][1])
        sim.op_add_features({"doc": doc, "features": f})
        blocks.append(doc)
    asm = sim.op_create_document({"name": "Asm", "kind": "assembly"})[0]["doc"]
    sim.op_insert_component({"doc": asm, "part": blocks[0], "fixed": True})
    sim.op_insert_component({"doc": asm, "part": blocks[1], "position": [35, 5, 5]})
    return {"part": part, "asm": asm}


@pytest.fixture()
def pair(monkeypatch, tmp_path):
    """The reference (the Python server's tools in this process on SimSW A) and the engine (on SimSW B)."""
    monkeypatch.setenv("OPENSKETCH_DATA", str(tmp_path / "data"))
    a, b = SimSW(), SimSW()
    docs = build(a)
    assert build(b) == docs
    monkeypatch.setattr(sw_tools, "_run", a.run)
    monkeypatch.setattr(swbridge, "status", lambda who, device=None: {"connected": True, "machine": "SIM"})
    sw_tools._cache.clear()
    calls: list[str] = []
    host = EngineHost(handler_for(b, calls), solve=node_solver)
    yield a, b, docs, host, calls
    host.stop()
    sw_tools._cache.clear()


def reference(tool: str, args: dict) -> dict:
    fn = getattr(sw_selftest if tool == "sw_selftest" else sw_tools, tool)
    res = anyio.run(lambda: fn(**args))
    out = []
    for c in res.content:
        if c.type == "image":
            out.append({"type": "image", "data": c.data, "mimeType": c.mime_type})
        else:
            out.append({"type": "text", "text": c.text})
    return {"content": out, "isError": bool(res.is_error)}


def through_engine(host: EngineHost, tool: str, args: dict, n=[0]) -> dict:
    n[0] += 1
    res, files = host.run(f"cmd_TEST{n[0]:022d}", "tool", {"name": tool, "arguments": args,
                          "context": {"status": {"connected": True, "machine": "SIM"}, "addin_version": "0.15.0"}})
    out = []
    for c in res["content"]:
        if c["type"] == "image":
            out.append({"type": "image", "data": base64.b64encode(files[c["file"]]).decode(), "mimeType": c["mimeType"]})
        else:
            out.append(c)
    return {"content": out, "isError": res["isError"]}


def no_links(res: dict) -> dict:
    """The Python server adds a download link to a preview; the engine leaves it to the service (B5)."""
    out = copy.deepcopy(res)
    for c in out["content"]:
        if c["type"] == "text" and c["text"].startswith("{"):
            d = json.loads(c["text"])
            if "download_url" in d:
                d.pop("download_url")
                d.pop("expires_at", None)
                c["text"] = json.dumps(d)
    return out


def test_the_engine_says_hello_with_its_protocol_and_tools():
    host = EngineHost(lambda *a: ({}, {}))
    try:
        info = host.info()
        assert info == {"version": engine.VERSION, "protocol": 1, "jobs": ["tool", "predict"], "tools": list(engine.TOOLS)}
        assert set(engine.TOOLS) | {"predict"} == set(ALLOWED)
    finally:
        host.stop()


def test_every_kernel_tool_answers_as_the_python_server(pair):
    a, b, docs, host, calls = pair
    topo = None
    cases = [
        ("sw_body_topology", {"doc": docs["part"]}),
        ("sw_body_topology", {"doc": docs["part"], "kind": "edges", "near": [25, 20, -15], "limit": 3}),
        ("sw_check_interference", {"doc": docs["asm"]}),
        ("sw_check_interference", {"doc": docs["part"]}),           # a part: the tool's own refusal
        ("sw_find_mate_candidates", {"doc": docs["asm"]}),
        ("sw_preview", {"doc": docs["part"], "view": "isometric", "width": 320, "height": 240}),
        ("sw_preview", {"doc": docs["part"], "view": "top", "width": 200, "height": 200,
                        "section": {"point": [50, 10, -30], "normal": [0, 0, 1]}}),
        ("sw_standard_part", {"kind": "socket_head_cap_screw", "size": "M6-1", "length": 20.0}),
        ("sw_standard_part", {"kind": "hex_nut", "size": "M99-9"}),  # a size bd_warehouse does not know
        ("sw_body_topology", {"doc": "C:\\nope.SLDPRT"}),          # SOLIDWORKS refuses: the same error text
    ]
    for tool, args in cases:
        full = _defaults(tool, args)
        want = no_links(reference(tool, full))
        got = through_engine(host, tool, full)
        assert got == want, (tool, args, json.dumps(got)[:1500], json.dumps(want)[:1500])
        if tool == "sw_body_topology" and topo is None:
            topo = json.loads(got["content"][0]["text"])
    # measuring the first two faces the topology named
    faces = topo["faces"][:2]
    args = _defaults("sw_measure_items", {"doc": docs["part"], "a": {"face": faces[0]["ref"]}, "b": {"face": faces[1]["ref"]}})
    assert through_engine(host, "sw_measure_items", args) == reference("sw_measure_items", args)
    assert host.refused == [] and set(calls) <= {"geometry", "import"}
    assert host.starts == 1   # one engine for every job, its geometry cache warm


def test_prediction_through_the_engine_is_the_python_servers(pair):
    a, b, docs, host, _ = pair
    feats, _, _ = sw_tools._solve(sw_selftest.block_steps(30, 30, 5)[0][1])
    want = anyio.run(sw_tools._predict, docs["part"], None, copy.deepcopy(feats))
    got, _ = host.run("cmd_PREDICT0000000000000000001", "predict", {"doc": docs["part"], "component": None, "features": feats})
    assert [got["expect"], got["why"]] == json.loads(json.dumps(list(want)))
    solids = [f["id"] for f in feats if f["type"] not in ("sketch", "plane")]
    assert solids and all("dv" in got["expect"][fid] for fid in solids)


@pytest.mark.parametrize("stage", ["plate", "shapes", "assembly"])
def test_the_selftest_runs_in_the_engine(monkeypatch, tmp_path, stage):
    monkeypatch.setenv("OPENSKETCH_DATA", str(tmp_path / "data"))
    a, b = SimSW(), SimSW()
    monkeypatch.setattr(sw_tools, "_run", a.run)
    monkeypatch.setattr(swbridge, "status", lambda who, device=None: {"connected": True, "machine": "SIM"})
    sw_tools._cache.clear()
    want = reference("sw_selftest", {"stage": stage})
    host = EngineHost(handler_for(b), solve=node_solver)
    try:
        got = through_engine(host, "sw_selftest", {"stage": stage, "device": None})
    finally:
        host.stop()
    w, g = json.loads(want["content"][0]["text"]), json.loads(got["content"][0]["text"])
    w["seconds"] = g["seconds"] = 0
    assert g == w and got["isError"] == want["isError"] is False
    assert g["failed"] == 0 and g["passed"] == len(g["steps"])
    assert host.refused == [] and {op for _, op in host.calls} <= ALLOWED["sw_selftest"]


def test_a_job_gets_only_the_solidworks_operations_it_may_ask_for(pair, monkeypatch):
    a, b, docs, host, calls = pair
    monkeypatch.setitem(ALLOWED, "predict", set())   # this job may not even read the body
    feats, _, _ = sw_tools._solve(sw_selftest.block_steps(30, 30, 5)[0][1])
    got, _ = host.run("cmd_PREDICT0000000000000000002", "predict", {"doc": docs["part"], "features": feats})
    assert got["expect"] == {} and "may not ask SOLIDWORKS to geometry" in got["why"]
    assert host.refused == [("predict", "geometry")] and calls == []


def test_a_job_cannot_name_a_file_outside_its_folder(tmp_path):
    job = engine.Job({"id": "cmd_X", "job": "tool", "work": str(tmp_path)})
    (tmp_path / "ok.png").write_bytes(b"x")
    assert job.inside(tmp_path / "ok.png").name == "ok.png"
    for bad in ("/etc/passwd", str(tmp_path / ".." / "x"), str(tmp_path) + "-other/x"):
        with pytest.raises(ValueError):
            job.inside(bad)


def test_cancel_stops_the_job_and_a_stuck_engine_is_replaced(pair):
    a, b, docs, host, _ = pair
    gate, inside = threading.Event(), threading.Event()
    real = host.handler

    def slow(op, args, files_in):
        inside.set()
        gate.wait(20)
        return real(op, args, files_in)
    host.handler = slow
    errors = []

    def run():
        try:
            host.run("cmd_CANCEL000000000000000000001", "tool", {"name": "sw_body_topology", "arguments": _defaults("sw_body_topology", {"doc": docs["part"]})})
        except EngineFailed as exc:
            errors.append(exc)
    t = threading.Thread(target=run)
    t.start()
    assert inside.wait(30)   # the engine is waiting for SOLIDWORKS
    host.cancel("cmd_CANCEL000000000000000000001")
    gate.set()
    t.join(30)
    assert errors and errors[0].code == "CANCELLED"
    # an engine that does not stop in time (OpenCascade cannot be interrupted) is ended; the next job starts a new one
    host.handler = real
    host.kill()
    res = through_engine(host, "sw_body_topology", _defaults("sw_body_topology", {"doc": docs["part"]}))
    assert not res["isError"] and host.starts == 2


def test_a_job_cancelled_before_it_starts_never_runs(pair):
    a, b, docs, host, calls = pair
    host.cancel("cmd_CANCEL000000000000000000002")
    with pytest.raises(EngineFailed) as e:
        host.run("cmd_CANCEL000000000000000000002", "tool", {"name": "sw_body_topology", "arguments": _defaults("sw_body_topology", {"doc": docs["part"]})})
    assert e.value.code == "CANCELLED" and calls == []


def test_the_engine_opens_no_port(pair):
    import psutil
    a, b, docs, host, _ = pair
    through_engine(host, "sw_body_topology", _defaults("sw_body_topology", {"doc": docs["part"]}))
    p = psutil.Process(host.proc.pid)
    assert [c for c in p.net_connections(kind="inet")] == []


def _defaults(tool: str, args: dict) -> dict:
    """The tool's arguments with its defaults, as the service sends them (it checks them against the schema)."""
    import inspect
    fn = getattr(sw_selftest if tool == "sw_selftest" else sw_tools, tool)
    out = {}
    for name, p in inspect.signature(fn).parameters.items():
        out[name] = args[name] if name in args else (None if p.default is inspect.Parameter.empty else p.default)
    return out
