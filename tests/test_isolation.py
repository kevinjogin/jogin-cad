"""KEVOS CAD stands alone: its own accounts and sign-in, no link to another product's services, and a /healthz that
tells the Cloudflare host whether a CAD command still runs (so an idle stop never cuts one off)."""
import asyncio
import importlib
import io
import pathlib
import re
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


def _workflow(name: str) -> str:
    return (ROOT / ".github" / "workflows" / name).read_text(encoding="utf-8")


def test_no_workflow_makes_buckets_or_touches_dns():
    """Buckets, DNS records and Page Rules are the owner's, by hand (docs/DNS-MIGRATION.md, docs/CLOUDFLARE-SECURITY.md)."""
    for p in (ROOT / ".github" / "workflows").glob("*.yml"):
        text = p.read_text(encoding="utf-8")
        for bad in ("r2 bucket create", "r2 bucket delete", "dns_records", "pagerules", "page_rules", "wrangler delete",
                    "kevos-cad-data/", "bizomat-mcp-data"):
            assert bad not in text, f"{p.name}: {bad}"


def test_staging_is_by_hand_with_its_own_token_and_configuration():
    text = _workflow("kevos-staging.yml")
    triggers = text.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
    assert re.findall(r"^  ([a-z_]+):", triggers, re.M) == ["workflow_dispatch"]  # never on a push or a pull request
    assert re.findall(r"^      ([a-z0-9_]+):", triggers, re.M) == ["confirm", "e2e"]
    assert '[ "$CONFIRM" = STAGING ] || {' in text
    assert "ALLOWED_REF: refs/heads/migration/jogin-cloudflare" in text and '[ "$REF" = "$ALLOWED_REF" ] || {' in text
    gate = text.split("\n  gate:\n", 1)[1].split("\n  tests:\n", 1)[0]
    assert "STAGING" in gate and "ALLOWED_REF" in gate  # both checks run before anything else
    # tests and image wait for the gate; deploy waits for both; the end-to-end test waits for the deploy
    assert text.count("    needs: gate\n") == 2 and "    needs: [tests, image]\n" in text and "    needs: deploy\n" in text
    assert "secrets.CLOUDFLARE_STAGING_API_TOKEN" in text and "secrets.CLOUDFLARE_API_TOKEN" not in text
    assert text.count("-c wrangler.staging.jsonc") >= 2 and "wrangler deploy -c wrangler.staging.jsonc" in text
    code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
    assert "kevos.com" not in code.replace("kevinjogincom.workers.dev", "")  # workers.dev only
    assert "STAGING_SETUP_KEY" in text and "printf '%s' \"$STAGING_SETUP_KEY\" | npx wrangler secret put SETUP_KEY" in text
    prod = _workflow("kevos-deploy.yml")
    assert "staging" not in prod.lower() and "secrets.CLOUDFLARE_STAGING_API_TOKEN" not in prod
    assert "--var \"OPENSKETCH_VERSION:${GITHUB_SHA::7}\"" in prod and " -c " not in prod.split("Deploy (wrangler")[1].split("\n")[2]


def test_the_end_to_end_test_never_runs_against_production():
    import subprocess
    import sys
    r = subprocess.run([sys.executable, str(ROOT / "cloudflare/mcp/scripts/e2e.py"), "--base", "https://kevos.com"],
                       capture_output=True, text=True, timeout=120)
    assert r.returncode != 0 and "never runs against the production domain" in r.stderr
    r = subprocess.run([sys.executable, str(ROOT / "cloudflare/mcp/scripts/e2e.py"), "--base", "https://www.kevos.com/"],
                       capture_output=True, text=True, timeout=120)
    assert r.returncode != 0 and "production domain" in r.stderr


def test_release_notes_point_at_kevos_cad():
    text = _workflow("solidworks.yml")
    assert "https://kevos.com/download/solidworks" in text and "https://kevos.com/docs#install" in text
    assert "bizomat" not in text.lower()


def test_kevos_cad_signs_in_itself_with_no_cloudflare_access_in_front():
    """Owner's decision (docs/MCP-ENDPOINT.md): the native endpoint https://kevos.com/mcp with KEVOS CAD's own OAuth."""
    cfg = (ROOT / "cloudflare/mcp/wrangler.jsonc").read_text(encoding="utf-8")
    assert '"OPENSKETCH_MCP_URL": "https://kevos.com/mcp"' in cfg and '"OPENSKETCH_PUBLIC_URL": "https://kevos.com"' in cfg
    staging = (ROOT / "cloudflare/mcp/wrangler.staging.jsonc").read_text(encoding="utf-8")
    # staging answers as kevos.com while the owner has kevos.com attached to it; workers.dev stays an alias with its own
    # address for programs (the end-to-end test); the file itself declares no route or domain
    assert '"OPENSKETCH_MCP_URL": "https://kevos.com/mcp"' in staging and '"OPENSKETCH_PUBLIC_URL": "https://kevos.com"' in staging
    assert '"OPENSKETCH_ALIAS_HOSTS": "kevos-cad-staging.kevinjogincom.workers.dev"' in staging
    assert '"routes": []' in staging and "custom_domain" not in staging and "zone" not in staging.split("{", 1)[1]
    for p in [*(ROOT / "cloudflare/mcp/src").glob("*.ts"), *(ROOT / "cloudflare/mcp").glob("wrangler*.jsonc"),
              *(ROOT / ".github/workflows").glob("*.yml")]:
        text = p.read_text(encoding="utf-8").lower()
        for word in ("cf-access-jwt", "cf_authorization", "cloudflareaccess.com", "access/apps", "mcp/portals"):
            assert word not in text, f"{p.name}: {word}"
    assert (ROOT / "docs/MCP-ENDPOINT.md").exists()
    dns = (ROOT / "docs/DNS-MIGRATION.md").read_text(encoding="utf-8")
    assert "Never put an Access application or an MCP portal back on kevos.com" in dns
    assert "| deleted | KEVOS CAD, owner's approval" in dns  # the portal and its Access application are gone


def test_every_deploy_is_by_hand_with_a_typed_confirmation_on_its_own_branch():
    """Owner, 27 Nov 2026: nothing deploys on a push or a merge. Production runs only from main with DEPLOY, staging only
    from migration/jogin-cloudflare with STAGING (the same rule main's tests/test_deploy_workflow.py holds)."""
    deploys = re.compile(r"\b(?:wrangler\s+deploy|flyctl\s+deploy|fly\s+deploy|docker\s+push)\b")
    seen = {}
    for p in (ROOT / ".github" / "workflows").glob("*.yml"):
        raw = p.read_text(encoding="utf-8")
        code = "\n".join(line for line in raw.splitlines() if not line.lstrip().startswith("#"))
        if not deploys.search(code):
            continue
        triggers = raw.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
        assert re.findall(r"^  ([a-z_]+):", triggers, re.M) == ["workflow_dispatch"], p.name
        gate = raw.split("\n  gate:\n", 1)[1].split("\n  tests:\n", 1)[0]
        assert "inputs.confirm" in gate and "if:" not in gate, f"{p.name}: the gate always runs"
        seen[p.name] = gate
    assert set(seen) == {"kevos-deploy.yml", "kevos-staging.yml"}
    assert '[ "$CONFIRM" = DEPLOY ]' in seen["kevos-deploy.yml"] and '[ "$REF" = refs/heads/main ]' in seen["kevos-deploy.yml"]
    assert '[ "$CONFIRM" = STAGING ]' in seen["kevos-staging.yml"]


def test_production_sets_its_own_setup_key_only_on_standard_input():
    prod = _workflow("kevos-deploy.yml")
    assert "PRODUCTION_SETUP_KEY: ${{ secrets.PRODUCTION_SETUP_KEY }}" in prod
    assert "printf '%s' \"$PRODUCTION_SETUP_KEY\" | npx wrangler secret put SETUP_KEY" in prod
    assert "STAGING_SETUP_KEY" not in prod and "PRODUCTION_SETUP_KEY" not in _workflow("kevos-staging.yml")
    # set after the deploy and before the live checks, which need a server that may start on an empty store
    assert prod.index("npx wrangler deploy --var") < prod.index("wrangler secret put SETUP_KEY") < prod.index("kevos-checks.sh")
