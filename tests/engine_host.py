"""The Companion's side of the KEVOS CAD Engine for tests (solidworks/src/Core/Bridge2/EngineHost.cs does the same on
Windows): starts `python -m opensketch.engine`, checks its hello, runs one job at a time, answers the engine's
SOLIDWORKS calls with a handler (canned answers or SimSW) only when the job may make them, sends its sketch solves to
a solver, cancels, ends an engine that does not stop, and starts a new one for the next job.
docs/BRIDGE-PROTOCOL.md, section 10."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROTOCOL = 1

GEOMETRY = {"geometry"}
# What each job may ask SOLIDWORKS to do (section 10.4; EngineHost.Allowed in C# is the same table).
ALLOWED: dict[str, set[str]] = {
    "predict": GEOMETRY, "sw_body_topology": GEOMETRY, "sw_measure_items": GEOMETRY, "sw_preview": GEOMETRY,
    "sw_check_interference": GEOMETRY, "sw_find_mate_candidates": GEOMETRY, "sw_standard_part": {"import"},
    "sw_selftest": {"status", "create_document", "add_features", "batch", "read", "geometry", "set_parameter",
                    "set_equation", "insert_component", "add_mate", "create_drawing", "export", "save"},
}


class EngineFailed(Exception):
    def __init__(self, message: str, code: str = "SW_EXCEPTION"):
        super().__init__(message)
        self.code = code


def job_name(job: str, params: dict) -> str:
    return params.get("name", "") if job == "tool" else job


class EngineHost:
    def __init__(self, handler, solve=None, cmd: list[str] | None = None, data: str | None = None, cancel_grace: float = 10.0):
        self.handler = handler            # (op, args, files_in {name: bytes}) -> (body, files {name: bytes})
        self.solve = solve                # (command id, sketches, entities) -> {sketch id: ...}
        self.cmd = cmd or [sys.executable, "-m", "opensketch.engine"]
        self.data = data or tempfile.mkdtemp(prefix="kevos-engine-data-")
        self.cancel_grace = cancel_grace
        self.proc: subprocess.Popen | None = None
        self.hello: dict | None = None
        self.starts = 0
        self.calls: list[tuple[str, str]] = []        # (job, op) of every SOLIDWORKS call the engine made
        self.refused: list[tuple[str, str]] = []
        self.logs: list[str] = []
        self.lock = threading.Lock()
        self.cancelled: set[str] = set()

    # ---------------------------------------------------------------- the process
    def start(self) -> dict:
        if self.proc is not None and self.proc.poll() is None:
            return self.hello
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "OPENSKETCH_"))}
        self.proc = subprocess.Popen(self.cmd + ["--data", self.data], cwd=ROOT, env=env, stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
        threading.Thread(target=self._drain_stderr, args=(self.proc,), daemon=True).start()
        line = self.proc.stdout.readline()
        if not line:
            raise EngineFailed("the engine did not start: " + "\n".join(self.logs[-20:]))
        hello = json.loads(line)
        if hello.get("t") != "hello" or hello.get("protocol") != PROTOCOL:
            self.stop()
            raise EngineFailed(f"the engine speaks another protocol: {hello}")
        self.hello = hello
        self.starts += 1
        return hello

    def _drain_stderr(self, proc) -> None:
        for line in proc.stderr:
            self.logs.append(line.rstrip())

    def info(self) -> dict:
        h = self.hello or self.start()
        return {"version": h["engine"], "protocol": h["protocol"], "jobs": h["jobs"], "tools": h["tools"]}

    def stop(self) -> None:
        p, self.proc = self.proc, None
        if p is None:
            return
        try:
            p.stdin.write(json.dumps({"t": "bye"}) + "\n")
            p.stdin.flush()
            p.wait(5)
        except Exception:  # noqa: BLE001
            p.kill()

    def kill(self) -> None:
        if self.proc is not None:
            self.proc.kill()
            self.proc.wait()
            self.proc = None

    def _send(self, msg: dict) -> None:
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()

    # ---------------------------------------------------------------- a job
    def cancel(self, cid: str) -> None:
        self.cancelled.add(cid)
        try:
            if self.proc is not None:
                self._send({"t": "cancel", "id": cid})
        except Exception:  # noqa: BLE001
            pass

        def end_if_stuck(proc=self.proc):
            time.sleep(self.cancel_grace)
            if self.proc is proc and cid in self.cancelled:
                self.kill()
        threading.Thread(target=end_if_stuck, daemon=True).start()

    def run(self, cid: str, job: str, params: dict, work: str | None = None, timeout: float = 900) -> tuple[dict, dict[str, bytes]]:
        """(result, files) of one job; EngineFailed when it failed, was cancelled or the engine broke."""
        with self.lock:
            self.start()
            work = work or tempfile.mkdtemp(prefix="kevos-job-")
            root = os.path.realpath(work)
            name = job_name(job, params)
            allowed = ALLOWED.get(name, set())
            if cid in self.cancelled:   # cancelled while it waited for the engine or the queue: never run
                self.cancelled.discard(cid)
                raise EngineFailed("Cancelled.", "CANCELLED")
            self._send({"t": "run", "id": cid, "job": job, "params": params, "work": work})
            deadline = time.monotonic() + timeout
            while True:
                if time.monotonic() > deadline:
                    self.kill()
                    raise EngineFailed(f"The KEVOS CAD Engine is still working after {int(timeout)} s.", "STILL_RUNNING")
                line = self.proc.stdout.readline() if self.proc else ""
                if not line:
                    self.proc = None
                    if cid in self.cancelled:
                        raise EngineFailed("Cancelled.", "CANCELLED")
                    raise EngineFailed("The KEVOS CAD Engine stopped: " + " | ".join(self.logs[-5:]))
                msg = json.loads(line)
                t = msg.get("t")
                if t == "log":
                    self.logs.append(msg.get("msg", ""))
                elif t == "call":
                    self._call(msg, allowed, root, name)
                elif t == "solve":
                    try:
                        self._send({"t": "reply", "id": msg["id"], "solved": self.solve(cid, msg["sketches"], msg["entities"])})
                    except Exception as exc:  # noqa: BLE001
                        self._send({"t": "reply", "id": msg["id"], "error": str(exc)})
                elif t == "done" and msg.get("id") == cid:
                    self.cancelled.discard(cid)
                    if not msg.get("ok"):
                        raise EngineFailed(msg.get("error") or "failed", msg.get("code") or "SW_EXCEPTION")
                    files = {}
                    for n, p in (msg.get("files") or {}).items():
                        rp = os.path.realpath(p)
                        assert rp.startswith(root + os.sep), f"the engine named a file outside the job's folder: {p}"
                        files[n] = Path(rp).read_bytes()
                    return msg.get("result") or {}, files

    def _call(self, msg: dict, allowed: set[str], root: str, name: str) -> None:
        op = msg.get("op")
        self.calls.append((name, op))
        if op not in allowed or (op == "save" and (msg.get("args") or {}).get("path")):
            self.refused.append((name, op))
            self._send({"t": "reply", "id": msg["id"], "body": {"ok": False, "code": "INPUT_FORBIDDEN_FIELD", "result": {},
                        "error": f"The KEVOS CAD Engine may not ask SOLIDWORKS to {op} for {name}."}})
            return
        files_in = {}
        for k, p in (msg.get("files_in") or {}).items():
            rp = os.path.realpath(p)
            assert rp.startswith(root + os.sep), f"the engine named a file outside the job's folder: {p}"
            files_in[k] = Path(rp).read_bytes()
        body, files = self.handler(op, msg.get("args") or {}, files_in)
        out = {}
        for n, data in files.items():
            p = Path(root) / ("sw-" + n)
            p.write_bytes(data)
            out[n] = str(p)
        self._send({"t": "reply", "id": msg["id"], "body": body, "files": out})


def node_solver(_cid, sketches, entities):
    """The solver as the Python server runs it (node): for tests without a service."""
    from opensketch import inspection
    solved, why = inspection.solve_sketches(sketches, entities)
    if why:
        raise RuntimeError(why)
    return solved


def have_node() -> bool:
    return shutil.which("node") is not None
