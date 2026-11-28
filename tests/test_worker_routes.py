"""The Worker's gate answers paths the server does not have with the server's own 404 page, without starting it, and
serves visitors who are not signed in from copies (cloudflare/mcp/src/gate.ts). Its list of the server's paths
(cloudflare/mcp/src/routes.json) must stay equal to the server's routes, or a real page would answer 404 while the
server sleeps."""

import json
import re
from pathlib import Path

from starlette.routing import Mount

from opensketch import auth, server

ROUTES = json.loads((Path(__file__).resolve().parents[1] / "cloudflare/mcp/src/routes.json").read_text())


def known(path: str) -> bool:
    path = path.rstrip("/") or "/"
    return path in ROUTES["exact"] or any(path.startswith(p) for p in ROUTES["prefixes"])


def test_every_server_route_is_known_to_the_worker():
    missing = []
    for r in server.app.routes:
        if isinstance(r, Mount) or not getattr(r, "path", ""):
            continue
        path = re.sub(r"\{[^}]+\}", "x", r.path)
        if path in ("/openapi.json",):  # FastAPI's own schema (its pages are off): a 404 is fine
            continue
        if not known(path):
            missing.append(r.path)
    assert missing == [], f"add these to cloudflare/mcp/src/routes.json: {missing}"


def test_the_sign_in_pages_and_static_files_are_known():
    for p in ("/login", "/setup", "/reset", "/logout", "/signup", "/access", "/join/x", "/auth/google", "/auth/google/callback",
              "/privacy", "/devices/pair"):
        assert known(p), p
    static = Path(server.STATIC)
    for f in static.iterdir():
        assert known("/" + f.name + ("/x" if f.is_dir() else "")), f.name


def test_public_lists_match_the_sign_in_gate():
    assert set(ROUTES["public_files"]) == set(auth.PUBLIC_FILES)
    assert set(ROUTES["public_dirs"]) == set(auth.PUBLIC_DIRS)
    assert set(ROUTES["public_pages"]) <= {"/", "/privacy", "/login", *auth.PUBLIC_PAGES}
    assert set(ROUTES["session_cookies"]) == {auth.COOKIE, auth.ACCOUNT_COOKIE}


def test_each_exact_path_is_answered_by_the_server():
    from fastapi.testclient import TestClient
    with TestClient(server.app) as c:
        for p in ROUTES["exact"]:
            # GET on an MCP address opens its event stream, which never ends: ask with a POST instead
            r = c.post(p, json={}) if p.endswith("/mcp") else c.get(p, follow_redirects=False)
            assert r.status_code != 404, (p, r.status_code)
        assert c.get("/wp-login.php", headers={"accept": "text/html"}).status_code == 404
