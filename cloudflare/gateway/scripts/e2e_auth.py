"""Phase B2 end to end against the gateway in the local Workers runtime (`npx wrangler dev`), as a browser and an AI app
would: the guarded setup, sign-in and sign-out, the OAuth flow (registration, consent, PKCE code, tokens, refresh,
revoke) and MCP with the token, whose tools/list must be the Python server's byte for byte.

    cd cloudflare/gateway && printf 'SETUP_KEY=%s\n' "<16+ characters>" > .dev.vars && npx wrangler dev --port 8790
    python cloudflare/gateway/scripts/e2e_auth.py --base http://127.0.0.1:8790 --setup-key "<the same>"
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
import secrets
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import httpx

ROOT = Path(__file__).resolve().parents[1]
RAW = json.loads((ROOT / "contract/python-mcp.json").read_text())["raw"]
ACCEPT = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
results: list[tuple[bool, str]] = []


def check(ok: bool, what: str, detail: str = "") -> None:
    results.append((bool(ok), what))
    print(("ok    " if ok else "FAIL  ") + what + (f"  ({detail})" if detail and not ok else ""), flush=True)


def data_line(text: str) -> str:
    m = re.search(r"event: message\r\ndata: (.*)\r\n\r\n", text)
    return m.group(1) if m else ""


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8790")
    ap.add_argument("--setup-key", required=True)
    a = ap.parse_args()
    b = a.base.rstrip("/")
    same = {"Origin": b}
    owner = httpx.Client(base_url=b, follow_redirects=False, timeout=30)

    # setup: refused without the key, then the owner sets it up
    r = owner.get("/setup")
    check(r.status_code == 403, "/setup without the key is refused", str(r.status_code))
    check(owner.get("/dashboard").headers.get("location") == "/setup", "before setup every page leads to /setup")
    check(owner.post("/mcp", json={}, headers=ACCEPT).status_code == 401, "MCP refuses calls before setup")
    r = owner.get("/setup", params={"key": a.setup_key})
    check(r.status_code == 200 and "Set up KEVOS CAD" in r.text, "/setup?key= opens the setup page")
    pw = "owner-" + secrets.token_hex(6)
    r = owner.post("/setup", data={"name": "Owner", "email": "owner@example.test", "new_password": pw, "next": "/"}, headers=same)
    check(r.status_code == 303 and "opensketch_user=" in r.headers.get("set-cookie", ""), "the owner account is made and signed in", r.text[:200])
    check(owner.get("/setup", params={"key": a.setup_key}).headers.get("location") == "/login", "/setup is gone once the owner exists")

    # sign out, wrong password, sign in
    owner.get("/logout")
    owner.cookies.clear()
    r = owner.post("/login", data={"email": "owner@example.test", "password": "wrong-password", "next": "/"}, headers=same)
    check(r.status_code == 401 and "The email or password is wrong." in r.text, "a wrong password is refused with the Python text")
    r = owner.post("/login", data={"email": "owner@example.test", "password": pw, "next": "/oauth/authorize?x=1"}, headers=same)
    check(r.status_code == 303 and r.headers["location"] == "/oauth/authorize?x=1", "sign-in goes on to next")
    check(owner.post("/login", data={"email": "x"}, headers={"Origin": "https://evil.example"}).status_code == 403, "a form from another site is refused")

    # OAuth: register, consent, code, token
    app = httpx.Client(base_url=b, follow_redirects=False, timeout=30)
    meta = app.get("/.well-known/oauth-protected-resource/mcp").json()
    check(meta["resource"].endswith("/mcp"), "protected-resource metadata")
    issuer = app.get("/.well-known/oauth-authorization-server").json()["issuer"]
    redirect = "http://localhost:6274/cb"
    reg = app.post("/oauth/register", json={"redirect_uris": [redirect], "client_name": "E2E app"}).json()
    check(reg.get("client_id", "").startswith("osc_"), "registration gives a client id")
    verifier = secrets.token_urlsafe(32)
    chal = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    q = {"response_type": "code", "client_id": reg["client_id"], "redirect_uri": redirect, "state": "st",
         "code_challenge": chal, "code_challenge_method": "S256", "scope": "opensketch", "resource": meta["resource"]}
    page = owner.get("/oauth/authorize", params=q)
    check(page.status_code == 200 and "Connect E2E app" in page.text, "the consent page names the app")
    req = re.search(r'name="req" value="([^"]+)"', page.text).group(1)
    r = owner.post("/oauth/authorize", data={"req": req}, headers=same)
    loc = urlparse(r.headers.get("location", ""))
    got = parse_qs(loc.query)
    check(r.status_code == 303 and got.get("state") == ["st"] and got.get("iss") == [issuer], "Allow returns a code, the state and the issuer")
    tok = app.post("/oauth/token", data={"grant_type": "authorization_code", "code": got["code"][0], "redirect_uri": redirect,
                                         "client_id": reg["client_id"], "code_verifier": verifier, "resource": meta["resource"]})
    check(tok.status_code == 200 and tok.json()["token_type"] == "Bearer", "the code is swapped for tokens", tok.text[:200])
    t = tok.json()
    again = app.post("/oauth/token", data={"grant_type": "authorization_code", "code": got["code"][0], "redirect_uri": redirect,
                                           "client_id": reg["client_id"], "code_verifier": verifier})
    check(again.status_code == 400 and again.json()["error"] == "invalid_grant", "a code works once")

    # MCP with the token
    h = dict(ACCEPT, Authorization="Bearer " + t["access_token"])
    r = app.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}, headers=h)
    check(r.status_code == 200 and data_line(r.text) == RAW["tools/list"], "tools/list with the token is the Python server's, byte for byte")
    r = app.post("/solidworks/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "sw_list_devices", "arguments": {}}}, headers=h)
    check(data_line(r.text) == RAW["sw_list_devices"], "the same token works on /solidworks/mcp")
    bad = app.post("/mcp", json={}, headers=dict(ACCEPT, Authorization="Bearer osa_nope"))
    check(bad.status_code == 401 and 'error="invalid_token"' in bad.headers.get("www-authenticate", ""), "a wrong token gets invalid_token")

    # refresh, then revoke ends the connection
    r1 = app.post("/oauth/token", data={"grant_type": "refresh_token", "refresh_token": t["refresh_token"], "client_id": reg["client_id"]})
    check(r1.status_code == 200, "the refresh token gives new tokens")
    app.post("/oauth/revoke", data={"token": r1.json()["access_token"], "client_id": reg["client_id"]})
    r = app.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"}, headers=dict(ACCEPT, Authorization="Bearer " + r1.json()["access_token"]))
    check(r.status_code == 401, "after revoke the token is refused")

    failed = [w for ok, w in results if not ok]
    print(f"\n{len(results) - len(failed)} of {len(results)} checks passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
