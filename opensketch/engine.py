"""The KEVOS CAD Engine: the CAD kernel (build123d and OpenCascade) on the SOLIDWORKS computer.

The Companion starts it (`python -I -B -m opensketch.engine --data <folder>`) and talks to it over standard input and
output, one JSON object per line; it opens no port. It runs one job at a time: a kernel tool of the Python server
(sw_tools.py, sw_selftest.py) or the prediction behind sw_add_features and sw_batch, with this module's own code
unchanged, so it answers what the Python server answers. What the tool would ask a server's queue (SOLIDWORKS work,
the status, a file for SOLIDWORKS) goes to the Companion instead (swbridge.LOCAL), and sketch solving goes to the
service, which has the JavaScript solver (inspection.SOLVER). The contract is docs/BRIDGE-PROTOCOL.md, section 10.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import contextvars
import itertools
import json
import os
import re
import sys
import tempfile
import threading
import traceback
from pathlib import Path

VERSION = "1.0.0"
PROTOCOL = 1
JOBS = ("tool", "predict")
TOOLS = ("sw_body_topology", "sw_measure_items", "sw_preview", "sw_check_interference", "sw_find_mate_candidates",
         "sw_standard_part", "sw_selftest")
ENGINE_USER = {"id": "engine", "name": "KEVOS CAD Engine"}
MAX_LINE = 64 * 1024 * 1024


class Cancelled(Exception):
    """The Companion cancelled the job (sw_cancel_command, or its time ran out)."""


class Job:
    def __init__(self, msg: dict):
        self.id = str(msg.get("id") or "")
        self.kind = msg.get("job")
        self.params = msg.get("params") or {}
        self.work = Path(msg.get("work") or "")
        self.cancelled = False
        self.blobs: dict[str, Path] = {}
        self.out: dict[str, Path] = {}
        self.n = itertools.count(1)

    def inside(self, p: str | os.PathLike) -> Path:
        """A path the Companion named, only when it is inside this job's folder (never anything else on the PC)."""
        rp = Path(os.path.realpath(p))
        root = Path(os.path.realpath(self.work))
        if rp != root and root not in rp.parents:
            raise ValueError(f"a file outside the job's folder: {p}")
        return rp

    def file(self, stem: str) -> Path:
        safe = re.sub(r"[^A-Za-z0-9._-]+", "_", stem)[-80:] or "file"
        return self.work / f"engine-{next(self.n)}-{safe}"


_JOB: contextvars.ContextVar[Job | None] = contextvars.ContextVar("kevos_engine_job", default=None)


def _job() -> Job:
    j = _JOB.get()
    if j is None:
        raise RuntimeError("no job")
    return j


class Host:
    """The Companion, seen from the engine: requests out on the protocol stream, replies in from the reader thread."""

    def __init__(self, out, loop: asyncio.AbstractEventLoop):
        self.out = out
        self.loop = loop
        self.lock = threading.Lock()
        self.ids = itertools.count(1)
        self.waiting: dict[str, asyncio.Future] = {}

    def send(self, msg: dict) -> None:
        line = json.dumps(msg, separators=(",", ":"))
        with self.lock:
            self.out.write(line + "\n")
            self.out.flush()

    def log(self, msg: str) -> None:
        self.send({"t": "log", "msg": msg[:2000]})

    async def request(self, msg: dict, timeout: float) -> dict:
        cid = f"k{next(self.ids)}"
        fut = self.loop.create_future()
        self.waiting[cid] = fut
        try:
            self.send(dict(msg, id=cid))
            return await asyncio.wait_for(fut, timeout)
        finally:
            self.waiting.pop(cid, None)

    def reply(self, msg: dict) -> None:
        fut = self.waiting.get(str(msg.get("id")))
        if fut is not None and not fut.done():
            fut.set_result(msg)


class LocalLink:
    """swbridge.LOCAL: what the tools ask a server's queue, asked of the Companion for the current job."""

    def __init__(self, host: Host):
        self.host = host

    async def call(self, op: str, args: dict, timeout: float, blobs: dict | None) -> tuple[dict, dict]:
        from . import swbridge
        job = _job()
        if job.cancelled:
            raise Cancelled()
        files_in = {key: str(job.blobs[bid]) for key, bid in (blobs or {}).items() if bid in job.blobs}
        try:
            r = await self.host.request({"t": "call", "job": job.id, "op": op, "args": args, "timeout": timeout,
                                         "files_in": files_in}, timeout + 60)
        except asyncio.TimeoutError:
            raise swbridge.BridgeError(f"SOLIDWORKS did not answer within {int(timeout)} s.", "STILL_RUNNING") from None
        if job.cancelled:
            raise Cancelled()
        if r.get("error") and "body" not in r:  # the Companion could not run it at all
            raise swbridge.BridgeError(str(r["error"]), r.get("code"))
        files = {}
        for name, path in (r.get("files") or {}).items():
            files[name] = job.inside(path).read_bytes()
        return r.get("body") or {}, files

    def status(self) -> dict:
        st = (_job().params.get("context") or {}).get("status")
        return dict(st) if isinstance(st, dict) and st else {"connected": True, "via": "companion"}

    def add_blob(self, data: bytes, filename: str) -> str:
        job = _job()
        p = job.file(filename)
        p.write_bytes(data)
        bid = p.name
        job.blobs[bid] = p
        return bid

    def drop_blob(self, bid: str) -> None:
        job = _JOB.get()
        p = job.blobs.pop(bid, None) if job else None
        if p is not None:
            try:
                p.unlink()
            except OSError:
                pass

    def addin_too_old(self, needed: str, what: str) -> str | None:
        from . import swbridge
        ctx = _job().params.get("context") or {}
        have = ctx.get("addin_version")
        if not have or swbridge.version_tuple(have) >= swbridge.version_tuple(needed):
            return None
        return (f"{what} needs the KEVOS CAD add-in {needed} or newer; SOLIDWORKS on {ctx.get('device_name') or 'this computer'} "
                f"runs {have}. Install the latest KEVOS CAD for SOLIDWORKS on that computer (it updates the add-in), then "
                "reopen SOLIDWORKS.")


def _solver(host: Host):
    """inspection.SOLVER: the service solves sketches (called from a worker thread, never the event loop)."""

    def solve(sketches: list[dict], entities: bool) -> tuple[dict, str | None]:
        job = _job()
        if job.cancelled:
            raise Cancelled()
        try:
            asyncio.get_running_loop()
            on_loop = True
        except RuntimeError:
            on_loop = False
        if on_loop:
            return {}, "Sketch solver failed: called on the engine's event loop"
        msg = {"t": "solve", "job": job.id, "entities": bool(entities),
               "sketches": [{"id": s["id"], "entities": s.get("entities", []), "constraints": s.get("constraints", [])}
                            for s in sketches]}
        try:
            r = asyncio.run_coroutine_threadsafe(host.request(msg, 60), host.loop).result(70)
        except Exception as exc:  # noqa: BLE001
            return {}, f"Sketch solver failed: {exc}"
        if r.get("error"):
            return {}, f"Sketch solver failed: {r['error']}"
        return r.get("solved") or {}, None
    return solve


def _content(job: Job, res) -> dict:
    """A CallToolResult as the protocol carries it: text as is, images as files in the job's folder."""
    out = []
    for c in res.content:
        if c.type == "image":
            p = job.file("image.png" if c.mime_type == "image/png" else "image")
            p.write_bytes(base64.b64decode(c.data))
            job.out[p.name] = p
            out.append({"type": "image", "file": p.name, "mimeType": c.mime_type})
        else:
            out.append({"type": "text", "text": c.text})
    return {"content": out, "isError": bool(res.is_error)}


async def _run(job: Job) -> dict:
    from . import sw_selftest, sw_tools
    if job.kind == "predict":
        p = job.params
        expect, why = await sw_tools._predict(p.get("doc"), p.get("component"), p.get("features") or [])
        if job.cancelled:
            raise Cancelled()
        return {"expect": expect, "why": why}
    if job.kind == "tool":
        name = job.params.get("name")
        if name not in TOOLS:
            raise ValueError(f"the engine does not run {name!r}")
        fn = getattr(sw_selftest if name == "sw_selftest" else sw_tools, name)
        args = job.params.get("arguments") or {}
        res = await fn(**args)
        if job.cancelled:
            raise Cancelled()
        return _content(job, res)
    raise ValueError(f"unknown job {job.kind!r}")


async def _job_task(host: Host, job: Job) -> None:
    from . import mcp_server
    _JOB.set(job)
    mcp_server._mcp_user.set(ENGINE_USER)
    try:
        result = await _run(job)
        host.send({"t": "done", "id": job.id, "ok": True, "result": result, "files": {n: str(p) for n, p in job.out.items()}})
    except Cancelled:
        host.send({"t": "done", "id": job.id, "ok": False, "code": "CANCELLED", "error": "Cancelled."})
    except Exception as exc:  # noqa: BLE001: the job fails, the engine stays
        host.log("job failed: " + "".join(traceback.format_exception(exc))[-1800:])
        host.send({"t": "done", "id": job.id, "ok": False, "code": "SW_EXCEPTION",
                   "error": f"The KEVOS CAD Engine failed: {type(exc).__name__}: {exc}"[:2000]})


def _protocol_stream():
    """The protocol gets the real standard output; anything else printed (a library, OpenCascade) goes to stderr."""
    out = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return out


def _prepare(data: str | None) -> None:
    os.environ["OPENSKETCH_CAD_WORKERS"] = "0"        # this process is the CAD worker
    os.environ.pop("OPENSKETCH_PUBLIC_URL", None)
    os.environ["OPENSKETCH_DATA"] = data or os.path.join(tempfile.gettempdir(), "kevos-cad-engine")
    Path(os.environ["OPENSKETCH_DATA"]).mkdir(parents=True, exist_ok=True)


def describe() -> dict:
    """What the engine announces (docs/BRIDGE-PROTOCOL.md, section 10.1), also its first line (hello)."""
    return {"engine": VERSION, "protocol": PROTOCOL, "jobs": list(JOBS), "tools": list(TOOLS)}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="kevos-cad-engine")
    ap.add_argument("--data", help="the engine's own folder (default: a folder in the temp directory)")
    ap.add_argument("--describe", action="store_true", help="print engine.json (what the Companion announces) and exit")
    a = ap.parse_args(argv)
    if a.describe:  # without the kernel's import: the build writes engine.json with it
        print(json.dumps(describe(), indent=1))
        return 0
    out = _protocol_stream()
    _prepare(a.data)
    from . import artifacts, inspection, swbridge
    from . import sw_selftest, sw_tools  # noqa: F401: the kernel's import (about 3 s) before hello

    def no_downloads(*_a, **_k):
        raise artifacts.ArtifactError("downloads are made by the service")
    artifacts.publish = no_downloads   # the engine keeps no files for others to download

    loop = asyncio.new_event_loop()
    host = Host(out, loop)
    swbridge.LOCAL = LocalLink(host)
    inspection.SOLVER = _solver(host)
    jobs: dict[str, Job] = {}
    tasks: set[asyncio.Task] = set()
    busy = {"job": None}
    stop = asyncio.Event()

    def on_message(msg: dict) -> None:
        t = msg.get("t")
        if t == "reply":
            host.reply(msg)
        elif t == "run":
            job = Job(msg)
            if busy["job"] is not None:
                host.send({"t": "done", "id": job.id, "ok": False, "code": "SW_BUSY",
                           "error": "The KEVOS CAD Engine is busy with another job."})
                return
            if not job.id or not job.work.is_dir():
                host.send({"t": "done", "id": job.id, "ok": False, "code": "INPUT_INVALID", "error": "A job needs an id and its folder."})
                return
            jobs[job.id] = job
            busy["job"] = job.id

            def finished(t: asyncio.Task) -> None:
                tasks.discard(t)
                jobs.pop(job.id, None)
                busy["job"] = None
            task = loop.create_task(_job_task(host, job), context=contextvars.copy_context())
            tasks.add(task)
            task.add_done_callback(finished)
        elif t == "cancel":
            job = jobs.get(str(msg.get("id")))
            if job is not None:
                job.cancelled = True
        elif t == "bye":
            stop.set()

    def reader() -> None:
        for raw in sys.stdin.buffer:
            if len(raw) > MAX_LINE:
                continue
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if isinstance(msg, dict):
                loop.call_soon_threadsafe(on_message, msg)
        loop.call_soon_threadsafe(stop.set)   # the Companion went away: so does the engine

    host.send({"t": "hello", **describe(), "python": sys.version.split()[0]})
    threading.Thread(target=reader, name="engine-stdin", daemon=True).start()
    loop.run_until_complete(stop.wait())
    for t in list(tasks):
        t.cancel()
    # the reader thread may still be blocked on standard input: leave without the interpreter's shutdown, which would
    # wait for its lock and abort (on Windows an abort can show an error report to the person)
    try:
        out.flush()
        sys.stderr.flush()
    finally:
        os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
