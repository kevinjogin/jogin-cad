"""The live checks after a deploy (.github/scripts/kevos-checks.sh) tell KEVOS CAD's own MCP sign-in apart from anything
in front of /mcp, such as a Cloudflare Access application or MCP Server Portal (docs/MCP-ENDPOINT.md)."""
import json
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / ".github" / "scripts" / "kevos-checks.sh"
pytestmark = pytest.mark.skipif(not (shutil.which("curl") and shutil.which("jq") and shutil.which("bash")),
                                reason="needs bash, curl and jq")


def _serve(access_in_front: bool):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _json(self, code, body, headers=()):
            raw = json.dumps(body).encode()
            self.send_response(code)
            for k, v in headers:
                self.send_header(k, v)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            base = f"http://127.0.0.1:{self.server.server_port}"
            p = self.path.split("?")[0]
            if p == "/__worker/health":
                return self._json(200, {"ok": True, "worker": "kevos-cad-staging", "version": "abc1234"})
            if p == "/healthz":
                return self._json(200, {"ok": True, "version": "abc1234", "busy": 0})
            if p == "/.well-known/oauth-protected-resource/mcp":
                return self._json(200, {"resource": base + "/mcp"})
            if p == "/.well-known/oauth-authorization-server":
                return self._json(200, {"issuer": "https://login.example.cloudflareaccess.com" if access_in_front else base})
            if p.startswith("/v2/device/next"):
                return self._json(401, {"error": "no signature"})
            self._json(404, {})

        def do_POST(self):
            base = f"http://127.0.0.1:{self.server.server_port}"
            if self.path == "/mcp":
                if access_in_front:  # what an Access application answers: its own Bearer challenge and cookies
                    return self._json(401, {"error": "unauthorized"}, [
                        ("www-authenticate", 'Bearer resource_metadata="https://login.example.cloudflareaccess.com/.well-known/oauth-protected-resource"'),
                        ("set-cookie", "CF_Authorization=x; Path=/")])
                return self._json(401, {"error": "invalid_token"}, [
                    ("www-authenticate", f'Bearer resource_metadata="{base}/.well-known/oauth-protected-resource/mcp", scope="opensketch"')])
            self._json(404, {})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


@pytest.mark.parametrize("access_in_front", [False, True])
def test_live_checks_see_whose_sign_in_answers_mcp(access_in_front):
    srv = _serve(access_in_front)
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        r = subprocess.run(["bash", str(SCRIPT), base, "abc1234", "kevos-cad-staging"], capture_output=True, text=True,
                           timeout=300)
    finally:
        srv.shutdown()
    if access_in_front:
        assert r.returncode == 1, r.stdout
        assert "FAIL  MCP's challenge is KEVOS CAD's own" in r.stdout and "FAIL  the OAuth issuer is" in r.stdout
    else:
        assert r.returncode == 0, r.stdout
        assert "ok    MCP's challenge is KEVOS CAD's own" in r.stdout and "All live checks passed" in r.stdout


def test_a_new_workers_address_gets_time_to_answer():
    """A Worker deployed a moment ago may not answer on its address yet: the check waits for it (first staging run,
    27 Nov 2026: nothing one second after the deploy, every other check passed 18 s later)."""
    srv = _serve(False)
    seen = {"n": 0}
    handler = srv.RequestHandlerClass
    original = handler.do_GET

    def late(self):
        if self.path.split("?")[0] == "/__worker/health" and seen["n"] < 2:
            seen["n"] += 1
            self.send_response(404)
            self.end_headers()
            return
        original(self)

    handler.do_GET = late
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        r = subprocess.run(["bash", str(SCRIPT), base, "abc1234", "kevos-cad-staging"], capture_output=True, text=True,
                           timeout=300)
    finally:
        srv.shutdown()
    assert seen["n"] == 2 and r.returncode == 0, r.stdout
    assert "ok    the Worker kevos-cad-staging answers with version abc1234" in r.stdout
