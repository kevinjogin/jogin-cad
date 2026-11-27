"""No workflow in this repository deploys BIZOMAT's production, and nothing deploys by itself.

This repository started on 27 Nov 2026 from bizomat-cad as a separate product (now KEVOS CAD). Commit 5e25c71 removed
BIZOMAT's production workflows: deploy.yml (the only door to the Fly app cados), fly-status.yml, domain.yml,
installer-volume.yml and live-tls.yml. The Fly scripts they ran are still in .github/scripts, run by no workflow.

These tests read the workflows and the laptop tool as text (CI has no YAML parser) and hold the rules that follow:
- the removed production workflows stay removed;
- no workflow runs flyctl, holds a Fly token, or runs the Fly and cados operations scripts;
- a workflow that deploys anything runs only when started by hand, asks for a typed confirmation, and names no
  BIZOMAT resource (today: none on main; the KEVOS CAD staging workflow once it is added);
- the test workflow deploys nothing and holds no secret;
- the laptop tool never deploys from the computer, and never this repository to cados.
"""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = sorted((ROOT / ".github/workflows").glob("*.yml"))
REMOVED = ("deploy.yml", "fly-status.yml", "domain.yml", "installer-volume.yml", "live-tls.yml")
# commands that put something live: a Worker, a Fly app, or an image into a registry
DEPLOYS = re.compile(r"\b(?:wrangler\s+deploy|flyctl\s+deploy|fly\s+deploy|docker\s+push)\b")


def code(text: str) -> str:
    """The lines that run: comments dropped (they may tell the history)."""
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


def triggers(text: str) -> list[str]:
    block = re.search(r"^on:\n((?:(?:  .*)?\n)+?)(?=^\S)", text, re.M)
    assert block, "no 'on:' block"
    return re.findall(r"^  ([a-z_]+):", block.group(1), re.M)


def test_there_are_workflows_to_check():
    names = {wf.name for wf in WORKFLOWS}
    assert {"tests.yml", "solidworks.yml", "installer-test.yml"} <= names


def test_the_removed_production_workflows_stay_removed():
    for name in REMOVED:
        assert not (ROOT / ".github/workflows" / name).exists(), f"{name} is back: it deployed or operated BIZOMAT's production"


def test_no_workflow_runs_flyctl_holds_a_fly_token_or_runs_the_fly_scripts():
    for wf in WORKFLOWS:
        text = code(wf.read_text(encoding="utf-8"))
        assert not re.search(r"\b(fly|flyctl)\s+[a-z]", text), f"{wf.name} runs flyctl"
        assert "superfly/" not in text, f"{wf.name} uses a Fly action"
        assert not re.search(r"secrets\.FLY_", text), f"{wf.name} holds a Fly token"
        for script in ("fly-preflight.py", "fly-deploy-source.sh", "cados-checks.sh", "kevos-domain.sh"):
            assert script not in text, f"{wf.name} runs {script}"


def test_a_workflow_that_deploys_runs_only_by_hand_with_a_typed_confirmation():
    for wf in WORKFLOWS:
        raw = wf.read_text(encoding="utf-8")
        text = code(raw)
        if not DEPLOYS.search(text):
            continue
        assert triggers(raw) == ["workflow_dispatch"], f"{wf.name} deploys and runs on {triggers(raw)}"
        assert "inputs.confirm" in text, f"{wf.name} deploys without a typed confirmation"
        assert not re.search(r"bizomat|cados", text, re.I), f"{wf.name} names a BIZOMAT resource"


def test_the_test_workflow_deploys_nothing_and_holds_no_secret():
    raw = (ROOT / ".github/workflows/tests.yml").read_text(encoding="utf-8")
    text = code(raw)
    assert not DEPLOYS.search(text)
    assert "secrets." not in text
    assert "permissions:\n  contents: read" in raw
    assert "workflow_dispatch" in triggers(raw) and "pull_request" in triggers(raw)


def test_the_laptop_tool_never_deploys_from_the_computer_or_deploys_this_repository():
    laptop = (ROOT / "tools/laptop/bizomat.ps1").read_text(encoding="utf-8")
    deploy_cad = laptop[laptop.index("function Deploy-Cad"):laptop.index("function Deploy-Tasks")]
    assert "@('deploy'" not in deploy_cad and "'cados', '--remote-only'" not in deploy_cad, "deploy cad never deploys from the laptop"
    assert not re.search(r"\b(fly|flyctl)\b['\"]?\s*@\(", deploy_cad), "deploy cad never runs flyctl"
    assert "jogin-cad" not in laptop, "the laptop tool never deploys this repository"
