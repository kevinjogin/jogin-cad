"""KEVOS CAD stands alone: its own accounts and sign-in, no link to another product's services, and a /healthz that
tells the Cloudflare host whether a CAD command still runs (so an idle stop never cuts one off)."""
import asyncio
import importlib
import io
import pathlib
import tokenize

import pytest
from fastapi.testclient import TestClient

from opensketch import devicebridge, server, swbridge
from tests.test_mcp_oauth import _owner, data  # noqa: F401  (the data folder fixture)

ROOT = pathlib.Path(__file__).resolve().parent.parent
RUNTIME = [*(ROOT / "opensketch").glob("*.py"), *(ROOT / "cloudflare/mcp/src").glob("*.ts"),
           ROOT / "opensketch/static/ui/app.js", ROOT / "opensketch/static/ui/poll.js", ROOT / "Dockerfile",
           ROOT / "cloudflare/mcp/wrangler.jsonc", ROOT / "cloudflare/mcp/wrangler.default-policy.jsonc"]
OTHER = ("bizomat", "cados.fly", "kevos.com/api", "/api/id/", "cad-status", "cad-sync")


def _python_strings(path: pathlib.Path) -> str:
    toks = tokenize.generate_tokens(io.StringIO(path.read_text(encoding="utf-8")).readline)
    return "\n".join(t.string for t in toks if t.type == tokenize.STRING)


def test_runtime_code_names_no_other_products_service():
    """Comments may tell the history; no string the code uses points at another product's hosts or APIs."""
    found = []
    for p in RUNTIME:
        text = _python_strings(p) if p.suffix == ".py" else "\n".join(
            line for line in p.read_text(encoding="utf-8").splitlines() if not line.lstrip().startswith(("//", "#", "*")))
        found += [f"{p.relative_to(ROOT)}: {w}" for w in OTHER if w in text.lower()]
    assert found == []


@pytest.mark.parametrize("name", ["erplink", "erpstatus", "evidencescan", "bizomat_id", "tenancy", "bizomat_brand"])
def test_the_removed_integrations_stay_removed(name):
    with pytest.raises(ModuleNotFoundError):
        importlib.import_module(f"opensketch.{name}")


def test_no_tool_copies_another_servers_data():
    assert not (ROOT / "cloudflare/mcp/scripts/move-from-fly.mjs").exists()
    assert not [p for p in ROOT.joinpath(".github").rglob("*.yml") if "fly" in p.read_text(encoding="utf-8").lower()]


def test_sign_in_is_own_password_or_google_only():
    paths = {getattr(r, "path", "") for r in server.app.routes}
    assert not [p for p in paths if "bizomat" in p.lower() or "/api/erp" in p or "/api/id" in p]
    auth_src = (ROOT / "opensketch/auth.py").read_text(encoding="utf-8")
    providers = {s.split("/")[2] for s in __import__("re").findall(r'"/auth/[a-z]+', auth_src)}
    assert providers == {"google"}
    owner = _owner()
    page = TestClient(server.app).get("/login").text
    assert "BIZOMAT" not in page and "bizomat" not in page


def test_oauth_issuer_is_this_service():
    _owner()
    meta = TestClient(server.app).get("/.well-known/oauth-authorization-server").json()
    assert meta["issuer"] == "http://testserver"
    for k in ("authorization_endpoint", "token_endpoint", "registration_endpoint"):
        assert meta[k].startswith("http://testserver/"), meta[k]


class _P:
    def __init__(self, done):
        loop = asyncio.new_event_loop()
        self.fut = loop.create_future()
        if done:
            self.fut.set_result(None)


class _S:
    def __init__(self, n):
        loop = asyncio.new_event_loop()
        self.pending = {str(i): loop.create_future() for i in range(n)}


def test_healthz_reports_running_cad_commands(monkeypatch):
    c = TestClient(server.app)
    assert c.get("/healthz").json()["busy"] == 0
    monkeypatch.setattr(devicebridge, "_pending", {"a": _P(False), "b": _P(True)})
    monkeypatch.setattr(swbridge, "_sessions", {"x": _S(2)})
    body = c.get("/healthz").json()
    assert body["ok"] is True and body["busy"] == 3


def test_healthz_counts_an_unreadable_queue_as_busy(monkeypatch):
    class Broken(dict):
        def values(self):
            raise RuntimeError("changing")
    monkeypatch.setattr(devicebridge, "_pending", Broken())
    assert TestClient(server.app).get("/healthz").json()["busy"] >= 1
