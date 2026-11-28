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
import hashlib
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

def big_file(size: int) -> bytes:
    """Deterministic bytes, the same on both servers (an export that needs several chunks)."""
    import random
    return random.Random(size).randbytes(size)


EXPORT_SIZES = {"x_t": 40 * 1024 * 1024}   # a Parasolid of 40 MiB: two chunks from the Companion, R2 in parts


def answer(op: str, args: dict, files_in: dict[str, bytes] | None = None) -> tuple[dict, dict[str, bytes]]:
    if op == "import":
        raw = (files_in or {}).get("file", b"")
        return {"doc": f"C:\\OS\\Imported\\{args.get('filename')}.SLDPRT", "kind": "part", "bytes": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest()}, {}
    if op == "export":
        fmt = args.get("format")
        data = big_file(EXPORT_SIZES[fmt]) if fmt in EXPORT_SIZES else f"{fmt} of Box".encode()
        return {"file": f"Box.{fmt}", "format": "slddrw" if fmt == "sldprt" and args.get("doc") == "Box.SLDDRW" else fmt,
                "title": "Box", "size": len(data)}, {f"Box.{fmt}": data}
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
    res, files = answer(op, params, files_in)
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
                    files_in = {}
                    for name, path in (cmd.get("blobs") or {}).items():   # files for SOLIDWORKS (a STEP to import)
                        g = c.get(self.base + path, headers=self.h)
                        assert g.status_code == 200, g.text
                        files_in[name] = g.content
                    res, files = answer(cmd["op"], cmd["args"], files_in)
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
    # files (B5): ids, link signatures and expiry times are each server's own; sizes and SHA-256 are the file's
    (re.compile(r"\b[0-9a-f]{32}\b"), "<id>"),
    (re.compile(r"expires=\d+&signature=[0-9a-f]{64}"), "expires=<t>&signature=<sig>"),
    (re.compile(r'"expires_at": \d+'), '"expires_at": <t>'),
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


# ------------------------------------------------------------------ files in and out (B5: R2 on the gateway)

def put(link: dict, body, headers: dict | None = None) -> httpx.Response:
    return httpx.put(link["upload_url"], content=body, headers=headers or {}, timeout=300)


class Raw:
    """An HTTP answer read from a socket (status and body), for requests a client cannot finish."""
    def __init__(self, status_code: int, text: str):
        self.status_code, self.text, self.headers = status_code, text, {}


def declared(link: dict, size: int) -> Raw:
    """PUT with a Content-Length over the limit and no body: the server must refuse from the header alone."""
    import socket
    from urllib.parse import urlsplit
    u = urlsplit(link["upload_url"])
    with socket.create_connection((u.hostname, u.port), timeout=60) as sock:
        sock.sendall(f"PUT {u.path}?{u.query} HTTP/1.1\r\nHost: {u.netloc}\r\nContent-Length: {size}\r\n\r\n".encode())
        data = b""
        while b"\r\n\r\n" not in data:
            data += sock.recv(65536)
        head, _, body = data.partition(b"\r\n\r\n")
        length = int(re.search(rb"(?i)content-length: *(\d+)", head).group(1)) if re.search(rb"(?i)content-length", head) else None
        while length is not None and len(body) < length:
            body += sock.recv(65536)
        if length is None:   # chunked
            while not body.endswith(b"0\r\n\r\n"):
                body += sock.recv(65536)
            out, rest = b"", body
            while rest:
                n, _, rest = rest.partition(b"\r\n")
                k = int(n, 16)
                if k == 0:
                    break
                out, rest = out + rest[:k], rest[k + 2:]
            body = out
    return Raw(int(head.split()[1]), body.decode())


def same_http(label: str, a: httpx.Response, b: httpx.Response, headers: tuple[str, ...] = ()) -> None:
    ta, tb = (a.status_code, norm(a.text), *[a.headers.get(h) for h in headers]), (b.status_code, norm(b.text), *[b.headers.get(h) for h in headers])
    check(ta == tb, label, f"python:  {ta}\n      gateway: {tb}")


def forget_computers(s: Server) -> None:
    """Remove every paired computer: one the last section just closed still counts as online for a minute, and a
    command would go to it rather than to the direct link."""
    for d in s.web.get("/api/devices").json()["devices"]:
        r = s.web.delete(f"/api/devices/{d['id']}", headers={"Origin": s.base})
        assert r.status_code == 200, r.text


def file_tools(py: Server, gw: Server) -> None:
    servers = (py, gw)
    for s in servers:
        forget_computers(s)
    print("-- files: upload links (request_upload, PUT)")
    links = []
    for s in servers:
        r = s.call("request_upload", {"filename": "bracket.step", "size_bytes": 64})
        links.append(json.loads(r["content"][0]["text"]))
    check(norm(json.dumps(links[0])) == norm(json.dumps(links[1])), "request_upload gives the same answer (a one-time link)",
          first_diff(norm(json.dumps(links[0])), norm(json.dumps(links[1]))))
    same(py, gw, "request_upload", {"filename": "../x.step"}, "a name with a folder")
    same(py, gw, "request_upload", {"filename": "huge.step", "size_bytes": 40 * 2**20}, "too big for an import")
    step = b"ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n"
    hdr = ("content-type", "cache-control", "referrer-policy", "x-content-type-options")
    rs = [put(l, step) for l in links]
    same_http("the upload is taken (201): name, size, SHA-256 and what to do next", *rs, headers=hdr)
    same_http("a second upload to the same link is refused (409)", *[put(l, step) for l in links], headers=hdr)
    forged = [dict(l, upload_url=re.sub(r"signature=[0-9a-f]{64}", "signature=" + "0" * 64, l["upload_url"])) for l in links]
    same_http("a link with a forged signature is a plain 404", *[put(l, step) for l in forged])
    crossed = dict(links[0], upload_url=links[0]["upload_url"].replace(py.base, gw.base))
    r = put(crossed, step)
    check(r.status_code == 404, "the Python server's link opens nothing on the gateway", r.status_code)
    same(py, gw, "sw_import", {"upload_id": "0" * 32}, "no computer: says so before reading the file")

    print("-- files: refusals and large uploads")
    fresh = lambda name: [json.loads(s.call("request_upload", {"filename": name})["content"][0]["text"]) for s in servers]  # noqa: E731
    ls = fresh("empty.step")
    same_http("an empty body is refused (400)", *[put(l, b"") for l in ls])
    same_http("a form instead of the bytes is refused (400)", *[put(l, b"--x--", {"content-type": "multipart/form-data; boundary=x"}) for l in ls])
    same_http("a body declared over the import limit is refused before it is read (413)", *[declared(l, 33 * 2**20 + 1) for l in ls])
    import gzip as _gz
    same_http("a damaged gzip body is refused (400)", *[put(l, _gz.compress(step * 50)[:40], {"content-encoding": "gzip"}) for l in ls])
    same_http("a gzip bomb stops at the limit (413)", *[put(l, _gz.compress(b"\0" * (40 * 2**20)), {"content-encoding": "gzip"}) for l in ls])
    same_http("after the refusals the same link still takes the file, gzipped", *[put(l, _gz.compress(step), {"content-encoding": "gzip"}) for l in ls])
    big = big_file(30 * 2**20)
    ls = fresh("large.x_t")
    times = []
    for l in ls:
        t0 = time.monotonic()
        r = put(l, big)
        times.append(time.monotonic() - t0)
        rs.append(r)
    same_http(f"a 30 MiB upload (python {times[0]:.1f} s, gateway {times[1]:.1f} s)", rs[-2], rs[-1])
    TIMINGS["upload 30 MiB"] = times
    large = ls

    # an upload cut off half way: nothing is kept and the link can be used again
    ls = fresh("cut.step")
    import socket
    from urllib.parse import urlsplit
    for l in ls:
        u = urlsplit(l["upload_url"])
        sock = socket.create_connection((u.hostname, u.port), timeout=30)
        sock.sendall(f"PUT {u.path}?{u.query} HTTP/1.1\r\nHost: {u.netloc}\r\nContent-Length: {8 * 2**20}\r\n\r\n".encode() + b"x" * 2**20)
        sock.close()
    again = []
    for l in ls:
        for _ in range(60):   # the server notices the cut connection, then frees the link
            r = put(l, step)
            if r.status_code != 409:
                break
            time.sleep(0.5)
        again.append(r)
    same_http("an upload cut off half way leaves nothing, and the link takes the file again", *again)

    print("-- files: sw_import and sw_export through the add-in's direct link")
    addins = [Addin(py.base, py.key, "0.10.0"), Addin(gw.base, gw.key, "0.10.0")]
    try:
        same(py, gw, "sw_import", {"upload_id": "0" * 32}, "an unknown upload")
        same(py, gw, "sw_import", {"filename": "a.step"}, "neither data nor upload_id")
        same(py, gw, "sw_import", {"filename": "small.step", "data": base64.b64encode(step).decode()}, "small file as base64: the bytes reach SOLIDWORKS")
        same(py, gw, "sw_import", {"filename": "small.step", "data": "abc"}, "base64 with bad padding")
        a = py.call("sw_import", {"upload_id": links[0]["upload_id"]})
        b = gw.call("sw_import", {"upload_id": links[1]["upload_id"]})
        check(norm(a["content"][0]["text"]) == norm(b["content"][0]["text"]) and not b.get("isError")
              and hashlib.sha256(step).hexdigest() in b["content"][0]["text"],
              "sw_import(upload_id): the uploaded bytes reach SOLIDWORKS", f"{a['content'][0]['text']}\n      {b['content'][0]['text']}")
        a = py.call("sw_import", {"upload_id": links[0]["upload_id"]})
        b = gw.call("sw_import", {"upload_id": links[1]["upload_id"]})
        check(norm(a["content"][0]["text"]) == norm(b["content"][0]["text"]) and "already imported" in b["content"][0]["text"],
              "a second import of the same upload says where the first went", b["content"][0]["text"])
        exp = same(py, gw, "sw_export", {"format": "step"}, "STEP: a download link")
        same(py, gw, "sw_export", {"format": "dwg"}, "DWG from the add-in 0.10.0")
        downloads(py, gw, exp, "a STEP export")
    finally:
        for x in addins:
            x.close()

    print("-- files: through a paired computer (chunks, R2 in parts)")
    comps = [PairedCompanion(py.base, py.email, py.password, name="FILEPC"), PairedCompanion(gw.base, gw.email, gw.password, name="FILEPC")]
    try:
        dev = {"device": "FILEPC"}
        a = py.call("sw_import", {"upload_id": large[0]["upload_id"], **dev})
        b = gw.call("sw_import", {"upload_id": large[1]["upload_id"], **dev})
        check(norm(a["content"][0]["text"]) == norm(b["content"][0]["text"]) and hashlib.sha256(big).hexdigest() in b["content"][0]["text"],
              "sw_import of the 30 MiB upload through the Companion: every byte arrives", f"{a['content'][0]['text']}\n      {b['content'][0]['text']}")
        t = []
        res = []
        for s in servers:
            t0 = time.monotonic()
            res.append(s.call("sw_export", {"format": "x_t", **dev}))
            t.append(time.monotonic() - t0)
        TIMINGS["export 40 MiB (Companion, chunks)"] = t
        ta, tb = (norm(r["content"][0]["text"]) for r in res)
        check(ta == tb and not res[1].get("isError"), f"sw_export of 40 MiB through the Companion (python {t[0]:.1f} s, gateway {t[1]:.1f} s)", first_diff(ta, tb))
        downloads(py, gw, tuple(res), "the 40 MiB export", big_file(EXPORT_SIZES["x_t"]))
        same(py, gw, "sw_preview", {"screenshot": True, "width": 400, "height": 300, **dev}, "screenshot with its download link")
        shots = [json.loads(r["content"][0]["text"]) for r in (py.call("sw_preview", {"screenshot": True, "width": 400, "height": 300, **dev}),
                                                                gw.call("sw_preview", {"screenshot": True, "width": 400, "height": 300, **dev}))]
        got = [httpx.get(x["download_url"], timeout=60) for x in shots]
        check(all(g.status_code == 200 and g.content == PNG and g.headers["content-type"] == "image/png" for g in got),
              "the screenshot's download link gives the same picture", [g.status_code for g in got])

        print("-- files: the gateway restarts (Durable Object and R2 state kept)")
        r = gw.call("request_upload", {"filename": "after.step"})
        pending = json.loads(r["content"][0]["text"])
        check(put(pending, step).status_code == 201, "an upload waits for sw_import")
        listed = gw.web.get("/api/files").json()["files"]
        secs = restart_gateway()
        TIMINGS["gateway restart"] = [0, secs]
        g = httpx.get(json.loads(res[1]["content"][0]["text"])["download_url"], timeout=120)
        check(g.status_code == 200 and hashlib.sha256(g.content).hexdigest() == hashlib.sha256(big_file(EXPORT_SIZES["x_t"])).hexdigest(),
              f"after a restart ({secs:.1f} s) the 40 MiB download still works", g.status_code)
        after = gw.web.get("/api/files").json()["files"]
        check([f["id"] for f in after] == [f["id"] for f in listed], "after a restart the person's files are all there (/api/files)",
              f"{[f['id'] for f in listed]} vs {[f['id'] for f in after]}")
        # the real Companion keeps polling through a network error and says hello again when the service answers 409
        # (restarted); the stand-in stops on both, so it is started again the same way
        pc = comps[1]
        pc.th.join(30)
        pc.hello()
        pc.th = threading.Thread(target=pc.loop, daemon=True)
        pc.th.start()
        for _ in range(60):
            if json.loads(gw.call("sw_status", dev)["content"][0]["text"]).get("connected"):
                break
            time.sleep(1)
        b = gw.call("sw_import", {"upload_id": pending["upload_id"], **dev})
        check(not b.get("isError") and hashlib.sha256(step).hexdigest() in b["content"][0]["text"],
              "after a restart the waiting upload is imported", b["content"][0]["text"][:300])
    finally:
        for c in comps:
            c.close()

    print("-- files: the person's files (gateway only: /api/files)")
    files = gw.web.get("/api/files").json()["files"]
    kinds = sorted({f["kind"] for f in files})
    check(kinds == ["download", "picture", "upload"] and all("download_url" in f for f in files if f["kind"] != "upload"),
          "History lists the downloads with their links, the pictures and the uploads", kinds)
    victim = next(f for f in files if f["kind"] == "download")
    r = httpx.delete(gw.base + f"/api/files/{victim['id']}", timeout=30)
    check(r.status_code in (401, 403), "removing a file needs the signed-in owner", r.status_code)
    r = gw.web.delete(f"/api/files/{victim['id']}", headers={"Origin": gw.base})
    g = httpx.get(victim["download_url"], timeout=30)
    check(r.status_code == 200 and g.status_code == 404, "the owner removes a download: its link opens nothing any more", (r.status_code, g.status_code))


def downloads(py: Server, gw: Server, results: tuple[dict, dict], what: str, want: bytes | None = None) -> None:
    infos = [json.loads(r["content"][0]["text"]) for r in results]
    t, got = [], []
    for i in infos:
        t0 = time.monotonic()
        got.append(httpx.get(i["download_url"], timeout=300))
        t.append(time.monotonic() - t0)
    TIMINGS[f"download: {what}"] = t
    hdr = ("content-type", "content-disposition", "cache-control", "referrer-policy", "x-content-type-options", "content-security-policy")
    a, b = got
    check(a.status_code == b.status_code == 200 and a.content == b.content and (want is None or b.content == want)
          and [a.headers.get(h) for h in hdr] == [b.headers.get(h) for h in hdr],
          f"{what}: the download link gives the same bytes and headers (python {t[0]:.1f} s, gateway {t[1]:.1f} s)",
          f"{a.status_code} {b.status_code} {[a.headers.get(h) for h in hdr]} {[b.headers.get(h) for h in hdr]}")
    for label, change in (("a forged signature", lambda u: re.sub(r"signature=[0-9a-f]{64}", "signature=" + "1" * 64, u)),
                          ("another file name", lambda u: re.sub(r"/([^/?]+)\?", "/Other_v0.step?", u)),
                          ("a later expiry", lambda u: re.sub(r"expires=(\d+)", lambda m: f"expires={int(m.group(1)) + 60}", u)),
                          ("no signature", lambda u: u.split("?")[0])):
        rs = [httpx.get(change(i["download_url"]), timeout=60) for i in infos]
        same_http(f"{what}: {label} is a plain 404", *rs)


TIMINGS: dict[str, list[float]] = {}


# ------------------------------------------------------------------ pages and the account APIs (B5)

PAGE_VOLATILE = [
    (re.compile(r'"(id|by|created|expires|last_login|pw_at|password_at|joined|updated)": ?("[^"]*"|[0-9.e+-]+|null)'), r'"\1": <v>'),
    (re.compile(r"/join/[A-Za-z0-9_-]{20,}"), "/join/<token>"),
    (re.compile(r'"key": "oss_[0-9a-f]+"'), '"key": "oss_<k>"'),
    (re.compile(r"/mcp/[0-9a-f]{32}"), "/mcp/<key>"),
]


def pnorm(text: str) -> str:
    text = norm(text)
    for rx, sub in PAGE_VOLATILE:
        text = rx.sub(sub, text)
    return text


def pages_and_accounts(py: Server, gw: Server) -> None:
    print("-- pages (the Python server's own, on both)")
    servers = (py, gw)
    for path in ("/", "/dashboard", "/assistant", "/solidworks", "/tools", "/history", "/settings", "/admin", "/overview", "/docs"):
        rs = [s.web.get(path) for s in servers]
        ok = rs[0].status_code == rs[1].status_code == 200 and pnorm(rs[0].text) == pnorm(rs[1].text)
        hdr = ("content-type", "cache-control", "x-frame-options", "referrer-policy", "content-security-policy", "x-content-type-options")
        same_h = [rs[0].headers.get(h) for h in hdr] == [rs[1].headers.get(h) for h in hdr]
        check(ok and same_h, f"{path}: the same page and headers, signed in as the owner",
              first_diff(pnorm(rs[0].text), pnorm(rs[1].text)) if not ok else str([(h, rs[0].headers.get(h), rs[1].headers.get(h)) for h in hdr]))
    anon = [httpx.Client(base_url=s.base, follow_redirects=False, timeout=60) for s in servers]
    for path in ("/", "/overview", "/docs"):
        rs = [a.get(path) for a in anon]
        check(rs[0].status_code == rs[1].status_code == 200 and pnorm(rs[0].text) == pnorm(rs[1].text), f"{path}: the same page for a visitor",
              first_diff(pnorm(rs[0].text), pnorm(rs[1].text)))
    rs = [a.get("/dashboard") for a in anon]
    check([r.status_code for r in rs] == [303, 303] and rs[0].headers["location"] == rs[1].headers["location"], "/dashboard sends a visitor to sign in",
          [(r.status_code, r.headers.get("location")) for r in rs])
    rs = [a.get("/no-such-page", headers={"Accept": "text/html"}) for a in anon]
    check([r.status_code for r in rs] == [303, 303] and rs[0].headers["location"] == rs[1].headers["location"],
          "a missing page for a visitor: sign in first", [(r.status_code, r.headers.get("location")) for r in rs])
    rs = [s.web.get("/no-such-page", headers={"Accept": "text/html"}) for s in servers]
    check([r.status_code for r in rs] == [404, 404] and pnorm(rs[0].text) == pnorm(rs[1].text), "a missing page, signed in: the same branded 404",
          first_diff(pnorm(rs[0].text), pnorm(rs[1].text)) + f" {[r.status_code for r in rs]}")
    for f in ("/ui/app.js", "/ui/cados.css", "/fonts/fonts.css", "/favicon.svg"):
        rs = [a.get(f) for a in anon]
        check([r.status_code for r in rs] == [200, 200] and rs[0].content == rs[1].content, f"{f}: the same file (Workers static assets on the gateway)",
              [r.status_code for r in rs])

    print("-- the account and admin APIs")

    def both(method: str, path: str, label: str, **kw) -> list[httpx.Response]:
        rs = [s.web.request(method, path, headers={"Origin": s.base}, **kw) for s in servers]
        check(rs[0].status_code == rs[1].status_code and pnorm(rs[0].text) == pnorm(rs[1].text), f"{method} {path} ({label})",
              f"python:  {rs[0].status_code} {pnorm(rs[0].text)[:700]}\n      gateway: {rs[1].status_code} {pnorm(rs[1].text)[:700]}")
        return rs
    both("GET", "/api/account", "the owner, settings, invites, early access")
    both("GET", "/api/admin/people", "everyone, their computers and AI apps")
    both("GET", "/api/account/apps", "connected AI apps")
    inv = both("POST", "/api/account/invites", "a new invite link", json={"note": "for Alex"})
    both("GET", "/api/account/invites", "the invites")
    ids = [r.json()["invites"][0]["id"] for r in inv]
    rs = [s.web.delete(f"/api/account/invites/{i}", headers={"Origin": s.base}) for s, i in zip(servers, ids)]
    check(pnorm(rs[0].text) == pnorm(rs[1].text) and rs[1].status_code == 200, "DELETE an invite: it stops working", f"{rs[0].text} {rs[1].text}")
    both("DELETE", "/api/account/invites/nope", "an unknown invite")
    both("POST", "/api/account/users", "a password too short", json={"email": "m@example.test", "name": "M", "password": "short"})
    added = both("POST", "/api/account/users", "add a member", json={"email": "member@example.test", "name": "Mem Ber", "password": "member-pass-123"})
    uids = [r.json()["user"]["id"] for r in added]
    member = []
    for s in servers:
        c = httpx.Client(base_url=s.base, follow_redirects=False, timeout=60)
        r = c.post("/login", data={"email": "member@example.test", "password": "member-pass-123", "next": "/"})
        check(r.status_code == 303, f"{s.name}: the member signs in", r.status_code)
        member.append(c)
    for path in ("/dashboard", "/history"):
        rs = [c.get(path) for c in member]
        check(rs[0].status_code == rs[1].status_code == 200 and pnorm(rs[0].text) == pnorm(rs[1].text), f"{path}: the same page for a member (no Admin)",
              first_diff(pnorm(rs[0].text), pnorm(rs[1].text)))
    rs = [c.get("/admin") for c in member]
    check([r.status_code for r in rs] == [303, 303] and all(r.headers["location"].endswith("/dashboard") for r in rs), "/admin sends a member to Home")
    rs = [c.get("/api/admin/people") for c in member]
    check([r.status_code for r in rs] == [403, 403] and rs[0].json() == rs[1].json(), "the admin API refuses a member", [r.text for r in rs])
    # a member's files are their own: the owner's download is not theirs to remove
    owner_files = gw.web.get("/api/files").json()["files"]
    if owner_files:
        r = member[1].delete(f"/api/files/{owner_files[0]['id']}", headers={"Origin": gw.base})
        check(r.status_code == 404 and member[1].get("/api/files").json() == {"files": []},
              "a member sees none of the owner's files and cannot remove one", r.status_code)
    rs = [s.web.post(f"/api/account/users/{u}/password", json={"password": "new-member-pass-9"}, headers={"Origin": s.base}) for s, u in zip(servers, uids)]
    check([r.json() for r in rs] == [{"ok": True}] * 2, "the owner sets the member's password", [r.text for r in rs])
    rs = [c.get("/api/account") for c in member]
    check([r.status_code for r in rs] == [401, 401], "the member's sessions ended with the new password", [r.status_code for r in rs])
    rs = [s.web.post(f"/api/account/users/{u}/suspend", json={"suspended": True}, headers={"Origin": s.base}) for s, u in zip(servers, uids)]
    check(pnorm(rs[0].text) == pnorm(rs[1].text) and rs[1].json()["user"]["suspended"], "suspend the member", f"{rs[0].text} {rs[1].text}")
    rs = [httpx.post(s.base + "/login", data={"email": "member@example.test", "password": "new-member-pass-9", "next": "/"}) for s in servers]
    check(rs[0].status_code == rs[1].status_code != 303, "a suspended member cannot sign in", [r.status_code for r in rs])
    rs = [s.web.post(f"/api/account/users/{u}/suspend", json={"suspended": False}, headers={"Origin": s.base}) for s, u in zip(servers, uids)]
    check(all(r.status_code == 200 and not r.json()["user"]["suspended"] for r in rs), "resume the member")
    rs = [s.web.post(f"/api/account/users/{s_id}/password", json={"password": "x" * 12}, headers={"Origin": s.base})
          for s, s_id in zip(servers, [py.web.get("/api/account").json()["user"]["id"], gw.web.get("/api/account").json()["user"]["id"]])]
    check([r.status_code for r in rs] == [400, 400] and rs[0].json() == rs[1].json(), "the owner's own password is changed in Settings, not here")
    rs = [s.web.delete(f"/api/account/users/{u}", headers={"Origin": s.base}) for s, u in zip(servers, uids)]
    check([r.status_code for r in rs] == [200, 200], "remove the member")
    both("GET", "/api/admin/people", "after the removal")
    both("POST", "/api/account/settings", "open sign-up on", json={"open_signup": True})
    both("POST", "/api/account/settings", "open sign-up off", json={"open_signup": False})
    old = [s.web.get("/api/solidworks").json()["private_url"] for s in servers]
    rs = [s.web.post("/api/connect/new_address", headers={"Origin": s.base}) for s in servers]
    check(all(r.status_code == 200 and r.json()["mcp_url"] != o for r, o in zip(rs, old)) and pnorm(rs[0].text) == pnorm(rs[1].text),
          "a new private address: the old one stops", [r.text for r in rs])
    for s, o in zip(servers, old):
        r = httpx.post(o, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, headers=ACCEPT, timeout=30)
        check(r.status_code == 404, f"{s.name}: the old private address opens nothing", r.status_code)
    for s, r in zip(servers, rs):
        s.mcp_url = r.json()["mcp_url"]
    rs = [s.web.get("/download/solidworks") for s in servers]
    check([r.status_code for r in rs] == [302, 302] and rs[0].headers["location"] == rs[1].headers["location"],
          "Download for SOLIDWORKS: the same installer address", [(r.status_code, r.headers.get("location")) for r in rs])
    rs = [s.web.get("/download/solidworks.sha256") for s in servers]
    check(rs[0].headers.get("location") == rs[1].headers.get("location"), "the installer checksum: the same address")
    rs = [s.web.get("/api/sw/download") for s in servers]
    check(rs[0].status_code == rs[1].status_code == 404 and rs[0].json() == rs[1].json(), "the add-in package: not published, the same answer",
          [r.text for r in rs])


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
    for s in (py, gw):
        forget_computers(s)
        # a direct link the last section closed still counts as connected for a minute on the server that kept running:
        # a new add-in key closes it on both
        assert s.web.post("/api/sw/key", headers={"Origin": s.base}).status_code == 200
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


GATEWAY: dict = {}


def start_gateway() -> subprocess.Popen:
    return subprocess.Popen(["npx", "wrangler", "dev", "--port", "8790", "--persist-to", str(TMP / "wrangler"),
                             "--var", "KEVOS_PUBLIC_URL:http://127.0.0.1:8790"], cwd=GW,
                            stdout=open(TMP / "wrangler.log", "a"), stderr=subprocess.STDOUT, start_new_session=True)


def restart_gateway() -> float:
    """Stops wrangler dev (Worker, Durable Object, local R2) and starts it again on the same stored state. Seconds."""
    procs = GATEWAY["procs"]
    old = procs[-1]
    t0 = time.monotonic()
    os.killpg(old.pid, signal.SIGTERM)
    try:
        old.wait(15)
    except subprocess.TimeoutExpired:
        os.killpg(old.pid, signal.SIGKILL)
    procs[-1] = start_gateway()
    wait_up("http://127.0.0.1:8790")
    return time.monotonic() - t0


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
        procs.append(start_gateway())
        GATEWAY["procs"] = procs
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
    if TIMINGS:
        print("\nfile transfers (seconds: python, gateway)")
        for k, (a, b) in TIMINGS.items():
            print(f"  {k:45s} {a:6.1f} {b:6.1f}")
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

        file_tools(py, gw)
        pages_and_accounts(py, gw)
        kernel_tools(py, gw)

    return summary()


if __name__ == "__main__":
    sys.exit(main())
