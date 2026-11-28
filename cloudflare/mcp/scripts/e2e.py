"""End-to-end test of KEVOS CAD on Cloudflare: the Worker, the Durable Object, the Container and R2, from outside, as
the owner's browser, an AI app and two computers reach it. Repeatable: against a local `wrangler dev` or the isolated
staging Worker (kevos-cad-staging, docs/STAGING.md). Never against production: it refuses https://kevos.com.

    python cloudflare/mcp/scripts/e2e.py --base URL [--config wrangler.staging.jsonc] [--restart kill|pause|none]
                                         [--r2 local|remote|skip] [--quick]

Run from the repository root with the dev packages installed (requirements-dev.txt): it uses the tests' stand-ins
for the SOLIDWORKS add-in (tests/test_swbridge.py FakeAddin, on the direct link) and the Windows Companion
(tests/bridge_fakes.py FakeCompanion, on the signed device protocol), which speak the same protocol as the C# code.

Environment (never printed):
  KEVOS_E2E_SETUP_KEY   the Worker's SETUP_KEY: needed only while the store is fresh (no account yet)
  KEVOS_E2E_EMAIL       the owner account the test uses (created on a fresh store; default e2e-owner@example.com)
  KEVOS_E2E_PASSWORD    its password (created on a fresh store; required when the store already has accounts)

What it checks, in this order (the numbers are the areas of docs/STAGING.md):
  [13] concurrent requests at a cold start start the server once
  [1]  initial setup (guarded by the setup key)        [2]  account creation and sign-in
  [3]  MCP initialize                                  [5]  MCP tool discovery
  [4]  OAuth (metadata, registration, consent, PKCE, token, refresh)
  [6]  a CAD command through the add-in                [7]  a CAD file upload
  [8]  CAD import and export                           [13] concurrent requests while it runs
  [9]  the data in R2                                  [15] the Windows Companion pairs and takes commands
  [12] a command that runs past the idle time keeps the server up
  [10] the idle server stops while the computers keep polling
  [11] a cold restart: the computers reconnect, the accounts come back from R2
  [14] the container stops hard (kill) or for maintenance (pause) and recovers
  [15] the Companion reconnects after each restart
--quick leaves out the slow ones (10, 11, 12, 14). The exit code is 0 only when every check passed.
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures as cf
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

import httpx  # noqa: E402

from opensketch import devicebridge as db  # noqa: E402
from tests.bridge_fakes import FakeCompanion  # noqa: E402
from tests.mcp_reply import rpc  # noqa: E402
from tests.test_devicebridge import Canned  # noqa: E402
from tests.test_swbridge import FakeAddin, _box_step  # noqa: E402

ACCEPT = {"Accept": "application/json, text/event-stream"}
results: list[tuple[str, bool]] = []


def check(area: str, what: str, ok, detail="") -> bool:
    results.append((f"[{area}] {what}", bool(ok)))
    print(("ok    " if ok else "FAIL  ") + f"[{area}] {what}" + (f"  ({detail})" if detail != "" else ""), flush=True)
    return bool(ok)


def skipped(area: str, what: str, why: str) -> None:
    print(f"skip  [{area}] {what}  ({why})", flush=True)


def until(fn, timeout: float, every: float = 5.0):
    end = time.time() + timeout
    while True:
        v = fn()
        if v or time.time() >= end:
            return v
        time.sleep(every)


# ------------------------------------------------------------------ the two computers
class Addin(FakeAddin):
    """The C# add-in on the direct link: a 409 means the service restarted (hello again); a network error keeps the
    session and retries with a growing wait (solidworks/src/Core/BridgeClient.cs)."""

    def __init__(self, base: str, key: str):
        self.reconnects = 0
        super().__init__(base, key, version="0.15.0")

    def hello(self):
        r = httpx.post(self.base + "/mcp/sw/hello", json={"client": "addin", "version": self.version, "sw_version": "30.5.0",
                                                          "machine": "E2E-DIRECT", "protocol": 1}, headers=self.h, timeout=240)
        assert r.status_code == 200, r.status_code
        self.session = r.json()["session"]

    def loop(self):
        wait = 1.0
        with httpx.Client(timeout=60) as c:
            while not self.stop:
                try:
                    r = c.get(self.base + "/mcp/sw/next", params={"session": self.session, "wait": 25}, headers=self.h)
                except httpx.HTTPError:
                    time.sleep(wait)
                    wait = min(wait * 2, 60)
                    continue
                wait = 1.0
                if r.status_code == 409:
                    self.reconnects += 1
                    while not self.stop:
                        try:
                            self.hello()
                            break
                        except Exception:
                            time.sleep(2)
                    continue
                if r.status_code != 200:
                    if r.status_code != 204:
                        time.sleep(1)
                    continue
                cmd = r.json()
                self.got.append(cmd)
                try:
                    ok, res, err = True, self.handle(c, cmd), None
                except Exception as exc:
                    ok, res, err = False, {}, f"{type(exc).__name__}: {exc}"
                try:
                    c.post(self.base + "/mcp/sw/result", json={"session": self.session, "id": cmd["id"], "ok": ok,
                                                                "result": res, "error": err}, headers=self.h)
                except httpx.HTTPError:
                    pass


class Companion(FakeCompanion):
    """The Windows Companion, remote: pairs with the owner's email and password (its pairing window), then long-polls
    and sends a heartbeat every minute. A 409 means the service restarted: hello again. A network error keeps the
    session and retries with a growing wait (solidworks/src/Core/Bridge2/CompanionEngine.cs)."""

    def __init__(self, base: str, email: str, password: str, name: str = "E2E-PC"):
        self.canned = Canned()
        self.hold_status: threading.Event | None = None
        self.reconnects = 0
        self.receipts: list = []
        super().__init__(base, self.answer, name=name, approve=False, poll_wait=25)
        r = self.post("/v2/devices/pair/password", {"email": email, "password": password, "name": name})
        assert r.status_code == 200 and r.json().get("status") == "approved", r.status_code
        out = r.json()
        self.device_id, self.gateway_jwk = out["device_id"], out["gateway_jwk"]
        self.kid = self.device_id
        self.gw = db.jwk_public_key(self.gateway_jwk)
        self.instances = [self.instance(0)]
        self.hello()
        self.th = threading.Thread(target=self.loop, daemon=True)
        self.th.start()
        self.hb = threading.Thread(target=self.heartbeat, daemon=True)
        self.hb.start()

    def answer(self, op, params, files_in, out):
        if op == "status" and self.hold_status is not None:
            self.hold_status.wait(1800)  # a long SOLIDWORKS command, until the test lets it finish
        return self.canned(op, params, files_in, out)

    def run_command(self, m):
        super().run_command(m)
        self.receipts.append(getattr(self, "last_receipt", None))

    def heartbeat(self):
        while not self.stop:
            time.sleep(60)
            try:
                self.post("/v2/device/status", {"v": "2.0", "type": "device.status", "msg_id": db.ulid("msg"),
                                                "sent_at": db.iso(), "device_id": self.device_id, "session_id": self.session,
                                                "instances": self.instances, "paused": False})
            except httpx.HTTPError:
                pass

    def loop(self):
        wait = 1.0
        while not self.stop:
            try:
                r = self.get(f"/v2/device/next?session={self.session}&wait={self.poll_wait}")
            except httpx.HTTPError:
                time.sleep(wait)
                wait = min(wait * 2, 60)
                continue
            wait = 1.0
            if r.status_code == 409:
                self.reconnects += 1
                while not self.stop:
                    try:
                        self.hello()
                        break
                    except Exception:
                        time.sleep(2)
                continue
            if r.status_code == 204:
                continue
            if r.status_code != 200:
                time.sleep(2)
                continue
            for msg in r.json().get("messages", []):
                if msg["type"] == "command.deliver":
                    threading.Thread(target=self.run_command, args=(msg,), daemon=True).start()
                elif msg["type"] == "command.cancel":
                    _, payload = db.jws_verify(msg["jws"], self.gw)
                    self.cancels.append(json.loads(payload))


# ------------------------------------------------------------------ the run
class Run:
    def __init__(self, a):
        self.a = a
        self.base = a.base.rstrip("/")
        self.cfg = Path(a.config)
        self.idle_s = a.idle_minutes * 60
        self.email = os.environ.get("KEVOS_E2E_EMAIL") or "e2e-owner@example.com"
        self.password = os.environ.get("KEVOS_E2E_PASSWORD") or ""
        self.setup_key = os.environ.get("KEVOS_E2E_SETUP_KEY") or ""
        self.browser = httpx.Client(base_url=self.base, timeout=300, follow_redirects=False)
        self.addin: Addin | None = None
        self.pc: Companion | None = None
        self.i = 0

    # helpers
    def state(self) -> dict:
        try:
            body = httpx.get(self.base + "/__worker/health", params={"server": "1"}, timeout=30).json()
            return body.get("server") or {}
        except (httpx.HTTPError, ValueError):
            return {}

    def running(self) -> bool:
        return bool(self.state().get("running"))

    def mcp(self, url, method, params=None, headers=None, timeout=300):
        self.i += 1
        r = httpx.post(url, json={"jsonrpc": "2.0", "id": self.i, "method": method, "params": params or {}},
                       headers={**ACCEPT, **(headers or {})}, timeout=timeout)
        return r, (rpc(r) if r.status_code == 200 else None)

    def tool(self, name, args=None, url=None, headers=None):
        r, m = self.mcp(url or self.private, "tools/call", {"name": name, "arguments": args or {}}, headers)
        if not m or "result" not in m:
            return {"isError": True}, {"http": r.status_code}
        text = m["result"]["content"][0]["text"]
        try:
            return m["result"], json.loads(text)
        except ValueError:
            return m["result"], text

    def r2_has(self, key: str) -> tuple[bool, str]:
        bucket = re.search(r'"bucket_name":\s*"([^"]+)"', self.cfg.read_text()).group(1)
        where = "--local" if self.a.r2 == "local" else "--remote"
        r = subprocess.run(["npx", "wrangler", "r2", "object", "get", f"{bucket}/{key}", where, "--pipe", "-c", self.cfg.name],
                           cwd=self.cfg.parent, capture_output=True)
        return r.returncode == 0, f"{bucket}/{key}"

    # [13] at a cold start, then [1] [2]
    def setup_and_sign_in(self):
        h = httpx.get(self.base + "/__worker/health", timeout=30).json()
        check("0", "the Worker answers by itself", h.get("ok") and h.get("worker") == self.a.worker, h.get("worker"))
        st = self.state()
        cold = st.get("running") is False
        if cold:
            t0 = time.time()
            r = httpx.get(self.base + "/v2/device/next", params={"session": "x", "wait": 2}, timeout=30)
            check("0", "a computer's poll is held by the Durable Object while the server sleeps",
                  r.status_code == 204 and time.time() - t0 >= 1.5 and not self.running(), r.status_code)
            starts0 = st.get("starts")
            t0 = time.time()
            paths = ["/"] * 8 + ["/healthz"] * 4 + ["/overview"] * 4
            with cf.ThreadPoolExecutor(16) as ex:
                codes = list(ex.map(lambda p: httpx.get(self.base + p, timeout=300).status_code, paths))
            st = self.state()
            seen = {f"{p} {c}" for p, c in zip(paths, codes)}
            check("13", "16 requests at once on a cold server: all answered, the server started once",
                  all(c < 400 for c in codes) and codes[8:12] == [200] * 4 and st.get("running")
                  and (starts0 is None or st.get("starts") == starts0 + 1),
                  f"{sorted(seen)} in {time.time() - t0:.1f}s, starts {starts0} -> {st.get('starts')}")
        else:
            skipped("13", "requests at once on a cold server", "the server was already running")

        fresh = False
        if self.setup_key:
            r = self.browser.get("/setup", params={"key": self.setup_key})
            fresh = r.status_code == 200 and "Set up KEVOS CAD" in r.text
        if fresh:
            check("1", "/setup without the key is refused", httpx.get(self.base + "/setup", timeout=60).status_code == 403)
            check("1", "/setup with the key shows the form on a fresh store", True)
            cookie = r.headers.get("set-cookie", "").split(";")[0]
            if not self.password:
                self.password = "e2e-" + secrets.token_urlsafe(18)
            r = self.browser.post("/setup", data={"name": "E2E Owner", "email": self.email, "new_password": self.password,
                                                  "next": "/", "open_signup": ""}, headers={"cookie": cookie})
            check("2", "the owner account is created", r.status_code == 303, r.status_code)
        else:
            skipped("1", "initial setup", "the store already has its owner (or no setup key given)")
            if not self.password:
                raise SystemExit("KEVOS_E2E_PASSWORD is needed: the store already has accounts")
        # a new browser signs in
        b = httpx.Client(base_url=self.base, timeout=120, follow_redirects=False)
        r = b.post("/login", data={"email": self.email, "password": self.password + "x", "next": "/"})
        check("2", "a wrong password is refused", r.status_code == 401, r.status_code)
        r = b.post("/login", data={"email": self.email, "password": self.password, "next": "/"})
        check("2", "the owner signs in with email and password", r.status_code == 303, r.status_code)
        page = b.get("/dashboard")
        shown = re.sub(r'(?:href|src)="[^"]*"', "", page.text)  # file names such as cados.css are internal
        # the service's own address is not a product name (staging's workers.dev host carries the account's name)
        shown = shown.replace(urlparse(self.base).netloc, "")
        check("2", "Home answers and says KEVOS CAD, and no other product", page.status_code == 200 and "KEVOS CAD" in shown
              and not re.search(r"bizomat|jogin|cados", shown, re.I), page.status_code)
        self.browser = b
        sw = b.get("/api/solidworks").json()
        self.private, self.key = sw.get("private_url") or "", sw.get("key") or ""
        # the private address is on the service's connector address (staging: https://kevos.com/mcp while the owner has
        # kevos.com attached to it); the test calls the same private path on the address under test
        connector = (sw.get("url") or "").rstrip("/")
        secret = self.private[len(connector) + 1:] if self.private.startswith(connector + "/") else ""
        check("2", "the private MCP address and the add-in key are issued",
              connector.endswith("/mcp") and connector.startswith(("https://", self.base)) and len(secret) >= 20
              and "/" not in secret and self.key.startswith("oss_"), connector)
        self.private = self.base + "/mcp/" + secret

    # [3] [5] [4]
    def mcp_and_oauth(self):
        r, m = self.mcp(self.private, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                                    "clientInfo": {"name": "kevos-e2e", "version": "1"}})
        check("3", "MCP initialize: KEVOS CAD", m and m["result"]["serverInfo"]["name"] == "KEVOS CAD")
        r, m = self.mcp(self.private, "tools/list")
        n = len((m or {}).get("result", {}).get("tools", []))
        check("5", "tool discovery: 31 tools", n == 31, n)
        res = self.base + "/mcp"
        r = httpx.post(res, json={}, headers=ACCEPT, timeout=60)
        want = f'Bearer resource_metadata="{self.base}/.well-known/oauth-protected-resource/mcp"'
        check("4", "MCP without a token: 401 with KEVOS CAD's own Bearer challenge (nothing in front of /mcp)",
              r.status_code == 401 and r.headers.get("www-authenticate", "").startswith(want), r.status_code)
        meta = httpx.get(self.base + "/.well-known/oauth-protected-resource/mcp", timeout=60).json()
        check("4", "protected-resource metadata names this service", meta.get("resource") == res, meta.get("resource"))
        asm = httpx.get(self.base + "/.well-known/oauth-authorization-server", timeout=60).json()
        check("4", "authorization-server metadata: this service is the issuer, PKCE S256",
              asm.get("issuer") == self.base and "S256" in asm.get("code_challenge_methods_supported", []), asm.get("issuer"))
        redirect = "https://e2e.example.com/callback"
        reg = httpx.post(self.base + "/oauth/register", json={"client_name": "KEVOS e2e", "redirect_uris": [redirect]}, timeout=60)
        ok = check("4", "dynamic client registration", reg.status_code == 201, reg.status_code)
        if not ok:
            return
        client = reg.json()
        verifier = secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        q = {"response_type": "code", "client_id": client["client_id"], "redirect_uri": redirect, "state": "e2e",
             "code_challenge": challenge, "code_challenge_method": "S256", "scope": "opensketch", "resource": res}
        page = self.browser.get("/oauth/authorize", params=q)
        req = re.search(r'name="req" value="([^"]+)"', page.text)
        check("4", "the signed-in owner sees the consent page", page.status_code == 200 and req, page.status_code)
        if not req:
            return
        r = self.browser.post("/oauth/authorize", data={"req": req.group(1)})
        back = parse_qs(urlparse(r.headers.get("location", "")).query)
        check("4", "consent returns a code to the app, with this service as iss",
              r.status_code == 303 and back.get("state") == ["e2e"] and back.get("iss") == [self.base], r.status_code)
        form = {"grant_type": "authorization_code", "code": (back.get("code") or [""])[0], "redirect_uri": redirect,
                "client_id": client["client_id"], "code_verifier": verifier, "resource": res}
        if client.get("client_secret"):
            form["client_secret"] = client["client_secret"]
        tok = httpx.post(self.base + "/oauth/token", data=form, timeout=60)
        ok = check("4", "the code is exchanged with PKCE for tokens", tok.status_code == 200 and tok.json().get("access_token"),
                   tok.status_code)
        if not ok:
            return
        tok = tok.json()
        r, m = self.mcp(res, "tools/list", headers={"Authorization": "Bearer " + tok["access_token"]})
        check("4", "the access token works on /mcp", r.status_code == 200 and len(m["result"]["tools"]) == 31, r.status_code)
        form = {"grant_type": "refresh_token", "refresh_token": tok["refresh_token"], "client_id": client["client_id"], "resource": res}
        if client.get("client_secret"):
            form["client_secret"] = client["client_secret"]
        new = httpx.post(self.base + "/oauth/token", data=form, timeout=60)
        check("4", "the refresh token gives a new access token", new.status_code == 200 and new.json().get("access_token"),
              new.status_code)
        self.bearer = (new.json() if new.status_code == 200 else tok)["access_token"]

    # [6] [7] [8] [13] [9] [15]
    def cad_work(self):
        self.addin = Addin(self.base, self.key)
        res, out = self.tool("sw_status")
        check("6", "sw_status: the add-in is connected", isinstance(out, dict) and out.get("connected") is True,
              isinstance(out, dict) and out.get("machine"))
        res, out = self.tool("sw_get_document")
        check("6", "a CAD command round trip (sw_get_document)", not res.get("isError"), str(out)[:100])
        r, m = self.mcp(self.private, "tools/call", {"name": "request_upload", "arguments": {"filename": "box.step"}})
        up = json.loads(m["result"]["content"][0]["text"])
        url = up["upload_url"]
        if not url.startswith(self.base):
            url = self.base + urlparse(url).path + ("?" + urlparse(url).query if urlparse(url).query else "")
        r = httpx.put(url, content=_box_step(30, 20, 10), timeout=120)
        check("7", "a STEP file is uploaded through the Worker", r.status_code in (200, 201), r.status_code)
        res, out = self.tool("sw_import", {"upload_id": up["upload_id"]})
        check("8", "import: SOLIDWORKS receives the uploaded file",
              not res.get("isError") and any(c["op"] == "import" for c in self.addin.got), str(out)[:100])
        res, out = self.tool("sw_export", {"format": "step"})
        link = out.get("download_url") if isinstance(out, dict) else None
        d = httpx.get(link, timeout=120) if link else None
        check("8", "export: the STEP from SOLIDWORKS downloads through the Worker",
              d is not None and d.status_code == 200 and d.content[:13] == b"ISO-10303-21;", link)
        starts = self.state().get("starts")
        with cf.ThreadPoolExecutor(8) as ex:
            outs = list(ex.map(lambda n: self.tool(n)[1], ["sw_status"] * 3 + ["sw_list_devices"] * 3 + ["sw_get_document"] * 2))
        check("13", "8 tool calls at once on the running server: all answered, no second start",
              all(isinstance(o, dict) and "http" not in o for o in outs) and self.state().get("starts") == starts,
              f"starts {starts} -> {self.state().get('starts')}")
        if self.a.r2 == "skip":
            skipped("9", "the data folder is in R2", "--r2 skip: the restores in [11] and [14] prove it instead")
        else:
            ok, where = self.r2_has("data/accounts.enabled")
            check("9", "the data folder is in R2", ok, where)
        # the store keeps computers across runs: an earlier run's E2E-PC would take the name and the commands
        removed = self.forget_test_computers()
        if removed:
            print(f"      removed {removed} computer(s) an earlier run left paired", flush=True)
        self.pc = Companion(self.base, self.email, self.password)
        res, out = self.tool("sw_list_devices")
        devs = out.get("devices", []) if isinstance(out, dict) else []
        check("15", "the Companion pairs with email and password and is listed online",
              any(d.get("name") == "E2E-PC" and d.get("online") for d in devs), [d.get("name") for d in devs])
        res, out = self.tool("sw_status", {"device": "E2E-PC"})
        check("15", "a command reaches SOLIDWORKS through the Companion",
              isinstance(out, dict) and out.get("connected") is True and "status" in self.pc.canned.ops, out.get("via") if isinstance(out, dict) else out)

    # [12] [10] [11] [15]
    def idle_and_wake(self):
        pc = self.pc
        pc.hold_status = threading.Event()
        t0 = time.time()
        res, out = self.tool("sw_status", {"device": "E2E-PC"})
        text = json.dumps(out)
        cmd = re.search(r"cmd_[0-9A-Za-z]+", text)
        check("12", "a command longer than the AI's wait: the call returns, the command keeps running",
              "still working" in text and cmd, f"{time.time() - t0:.0f}s")
        ended = time.time()
        print(f"      waiting {self.idle_s + 60} s: past the idle time while the command still runs ...", flush=True)
        time.sleep(self.idle_s + 60)
        st = self.state()
        check("12", "the server is still up after the idle time while the command runs",
              st.get("running") and st.get("lastWorkAt", 0) / 1000 > ended, st)
        before = len(pc.receipts)
        pc.hold_status.set()
        ok = until(lambda: len(pc.receipts) > before and pc.receipts[-1], 60, 2)
        check("12", "the command finishes and its result is taken", ok)
        if cmd:
            res, out = self.tool("sw_command_status", {"command_id": cmd.group(0)})
            check("12", "sw_command_status shows it succeeded", isinstance(out, dict) and out.get("status") == "succeeded",
                  isinstance(out, dict) and out.get("status"))
        pc.hold_status = None
        print(f"      waiting up to {self.idle_s + 240} s for the idle stop while both computers keep polling ...", flush=True)
        stopped = until(lambda: not self.running(), self.idle_s + 240, 15)
        check("10", "the idle server stops although both computers keep polling", stopped)
        time.sleep(40)
        check("10", "the computers stay connected to the Worker while the server sleeps (no wake)",
              not self.running() and self.addin.th.is_alive() and pc.th.is_alive())
        # visitors and scanners (one found staging's address within hours and reset its idle time, 28 Nov 2026)
        anon = httpx.Client(base_url=self.base, timeout=60, follow_redirects=False)
        r = anon.get("/overview")
        check("10", "a visitor's page is answered from the kept copy while the server sleeps",
              r.status_code == 200 and r.headers.get("kevos-copy") == "1" and "KEVOS CAD" in r.text, r.status_code)
        css = re.search(r'href="(/ui/[^"]+\.css)', r.text)
        r2 = anon.get(css.group(1)) if css else None
        check("10", "and the page's style sheet too", r2 is not None and r2.status_code == 200, r2 and r2.status_code)
        r3 = anon.get("/wp-login.php", headers={"accept": "text/html"})
        check("10", "a scanner's path gets the 404 page without the server", r3.status_code == 404, r3.status_code)
        time.sleep(2)
        check("10", "none of them started the server", not self.running())
        self.wake("11", "a cold restart")

    def wake(self, area: str, what: str):
        a0, p0 = self.addin.reconnects, self.pc.reconnects
        starts = self.state().get("starts")
        t0 = time.time()
        res, out = self.tool("sw_status", {"device": "E2E-PC"})
        check(area, f"{what}: work starts the server and the first call finds the Companion",
              isinstance(out, dict) and out.get("connected") is True, f"{time.time() - t0:.1f}s")
        st = self.state()
        check(area, f"{what}: one new start", st.get("running") and (starts is None or st.get("starts") == starts + 1),
              f"starts {starts} -> {st.get('starts')}")
        check("15", f"{what}: the Companion reconnected by itself", until(lambda: self.pc.reconnects > p0, 60, 2),
              self.pc.reconnects - p0)
        check(area, f"{what}: the add-in reconnected by itself", until(lambda: self.addin.reconnects > a0, 60, 2),
              self.addin.reconnects - a0)
        check(area, f"{what}: the owner's session came back from R2", self.browser.get("/dashboard").status_code == 200)
        if getattr(self, "bearer", None):
            r, m = self.mcp(self.base + "/mcp", "tools/list", headers={"Authorization": "Bearer " + self.bearer})
            check(area, f"{what}: the AI app's OAuth token came back from R2", r.status_code == 200, r.status_code)

    # [14]
    def restart(self):
        mode = self.a.restart
        if mode == "none":
            skipped("14", "container restart and recovery", "--restart none")
            return
        if mode == "kill":  # a crash: no SIGTERM, up to 2 s of changes may be lost (by design)
            ids = subprocess.run(["docker", "ps", "--format", "{{.ID}} {{.Image}}"], capture_output=True, text=True).stdout
            server = [line.split()[0] for line in ids.splitlines() if " cloudflare-dev/" in line and "proxy" not in line]
            check("14", "the server's container is killed (no SIGTERM)", server and subprocess.run(["docker", "kill", *server],
                  capture_output=True).returncode == 0, len(server))
        else:  # maintenance: CAD_PAUSED=1 stops it with SIGTERM, then 0 lets it start again
            def put(v):
                return subprocess.run(["npx", "wrangler", "secret", "put", "CAD_PAUSED", "-c", self.cfg.name],
                                      cwd=self.cfg.parent, input=v.encode(), capture_output=True).returncode == 0
            ok = put("1")
            time.sleep(15)
            r = until(lambda: httpx.get(self.base + "/", timeout=60).status_code == 503, 120, 5)
            check("14", "pause: the service answers 503", ok and r)
            check("14", "pause: the server stops", until(lambda: not self.running(), 120, 5))
            check("14", "the pause is lifted", put("0"))
            time.sleep(15)
        check("14", "the Durable Object sees the server gone", until(lambda: not self.running(), 120, 3))
        self.wake("14", "after the restart")

    def forget_test_computers(self) -> int:
        """Unpairs the test's own computers (named E2E-PC...) from the owner's account, through the owner's API."""
        try:
            devs = self.browser.get("/api/devices").json().get("devices", [])
        except Exception:
            return 0
        n = 0
        for d in devs:
            if str(d.get("name", "")).startswith("E2E-PC") and d.get("id"):
                r = self.browser.delete(f"/api/devices/{d['id']}", headers={"origin": self.base})
                n += r.status_code == 200
        return n

    def close(self):
        for c in (self.addin, self.pc):
            if c is not None:
                c.stop = True
        if self.pc is not None:
            self.forget_test_computers()  # leave the store as the run found it


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--base", required=True, help="the Worker's address (local wrangler dev or the staging workers.dev)")
    ap.add_argument("--config", default=str(ROOT / "cloudflare/mcp/wrangler.staging.jsonc"), help="its Wrangler configuration")
    ap.add_argument("--worker", default="kevos-cad-staging", help="the Worker name its health answer must give")
    ap.add_argument("--idle-minutes", type=int, default=5)
    ap.add_argument("--restart", choices=["kill", "pause", "none"], default="none",
                    help="kill: docker kill (local only); pause: CAD_PAUSED via wrangler (staging)")
    ap.add_argument("--r2", choices=["local", "remote", "skip"], default="skip")
    ap.add_argument("--quick", action="store_true", help="leave out the slow checks (10, 11, 12, 14)")
    a = ap.parse_args()
    host = urlparse(a.base).hostname or ""
    if host == "kevos.com" or host.endswith(".kevos.com"):
        raise SystemExit("e2e.py never runs against the production domain: use the staging Worker")
    run = Run(a)
    try:
        run.setup_and_sign_in()
        run.mcp_and_oauth()
        run.cad_work()
        if a.quick:
            skipped("10-12, 14", "idle stop, cold restart, active command, restart", "--quick")
        else:
            run.idle_and_wake()
            run.restart()
    except Exception as exc:  # a check that could not even run counts as failed
        check("!", "the run stopped early", False, f"{type(exc).__name__}: {str(exc)[:200]}")
    finally:
        run.close()
    passed = sum(ok for _, ok in results)
    print(f"\n{passed} of {len(results)} checks passed", flush=True)
    sys.exit(0 if passed == len(results) else 1)


if __name__ == "__main__":
    main()
