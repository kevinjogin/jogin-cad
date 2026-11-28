"""The KEVOS CAD Engine's package and its place in the installer stay in step with the code: the MSI installs it from the
install folder only, the Companion starts it isolated from there, the allow-lists are the same in the protocol, the
C# Companion and the Python stand-in, the CPython it ships is pinned, and its packages are requirements.txt's pins."""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path

from tests.engine_host import ALLOWED

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("build_engine", ROOT / "installer/engine/build_engine.py")
build_engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_engine)


def test_the_msi_installs_the_engine_under_the_install_folder_only_when_built():
    wxs = (ROOT / "installer/KEVOS-Bridge.wxs").read_text()
    assert re.search(r'<Directory Id="INSTALLFOLDER" Name="Bridge">\s*(<!--.*?-->\s*)?<Directory Id="ENGINEFOLDER" Name="engine" />', wxs, re.S)
    assert '<ComponentGroup Id="Engine" Directory="ENGINEFOLDER">' in wxs and '<Files Include="$(var.EngineSource)\\**" />' in wxs
    assert wxs.count("<?ifdef EngineSource ?>") == 2   # without -Engine the MSI simply has no engine
    assert 'CompressionLevel="high"' in wxs
    ps1 = (ROOT / "installer/build.ps1").read_text()
    assert '[string]$Engine = ""' in ps1 and '"EngineSource=$Engine"' in ps1
    ci = (ROOT / ".github/workflows/solidworks.yml").read_text()
    for step in ("installer/engine/build_engine.py --out \"$RUNNER_TEMP/engine\"", "installer/engine/smoke_engine.py \"$RUNNER_TEMP/engine\"",
                 "installer\\build.ps1 -Engine \"$env:RUNNER_TEMP\\engine\""):
        assert step in ci, step


def test_the_companion_starts_the_engine_isolated_from_the_install_folder():
    tray = (ROOT / "solidworks/src/Companion/Tray.cs").read_text()
    platform = (ROOT / "solidworks/src/Companion/Platform.cs").read_text()
    assert 'Program = Path.Combine(Paths.EngineFolder, "python.exe"), Arguments = new[] { "-I", "-B", "-m", "opensketch.engine" }' in tray
    assert 'DescriptionFile = Path.Combine(Paths.EngineFolder, "engine.json")' in tray
    assert 'public static string EngineFolder => Path.Combine(Folder, "engine");' in platform   # beside the Companion's exe


def test_the_allow_lists_are_the_same_everywhere():
    cs = (ROOT / "solidworks/src/Core/Bridge2/EngineHost.cs").read_text()
    block = cs[cs.index("public static readonly Dictionary<string, HashSet<string>> Allowed"):cs.index("readonly EngineHostOptions o;")]
    geometry = {"geometry"}
    table = {}
    for name, body in re.findall(r'\["(\w+)"\] = (GeometryOnly|new HashSet<string>\s*\{[^}]*\})', block):
        table[name] = geometry if body == "GeometryOnly" else set(re.findall(r'"(\w+)"', body))
    assert table == ALLOWED
    doc = (ROOT / "docs/BRIDGE-PROTOCOL.md").read_text()
    section = doc[doc.index("### 10.4"):doc.index("### 10.5")]
    selftest = re.search(r"\| `sw_selftest` \| (.*) \|", section).group(1)
    assert set(re.findall(r"`(\w+)`", re.sub(r"\(without `path`\)", "", selftest))) == ALLOWED["sw_selftest"]
    assert "`save` (without `path`)" in selftest   # and the hosts refuse a save to another path


def test_the_engine_ships_pinned_cpython_and_the_servers_pins():
    assert re.fullmatch(r"[0-9a-f]{64}", build_engine.PYTHON_SHA256)
    assert build_engine.PYTHON_URL.startswith("https://api.nuget.org/") and build_engine.PYTHON_VERSION.startswith("3.12.")
    req = (ROOT / "requirements.txt").read_text()
    pinned = {line.split("==")[0].strip().lower() for line in req.splitlines() if line[:1].isalpha()}
    assert build_engine.EXCLUDE <= pinned
    out = build_engine.engine_requirements()
    kept = [line for line in out.splitlines() if line[:1].isalpha()]
    assert {k.split("==")[0].strip().lower() for k in kept} == pinned - build_engine.EXCLUDE
    for line in kept:   # every kept package keeps its hashes
        block = out[out.index(line):].split("\n")
        assert any("--hash=sha256:" in b for b in block[1:3]), line
    for name in ("build123d", "cadquery-ocp-novtk", "numpy", "bd-warehouse", "mcp", "pydantic"):
        assert name in {k.split("==")[0].strip().lower() for k in kept}


def test_the_install_and_upgrade_tests_check_the_engine_the_msi_installs():
    wf = (ROOT / ".github/workflows/installer-test.yml").read_text()
    assert wf.count("installer/engine/build_engine.py") == 2 and wf.count('build.ps1 -Engine "$env:RUNNER_TEMP\\engine"') == 2
    assert wf.count("test-install.ps1 -Msi installer\\out\\KEVOS-CAD-x64.msi -Engine") == 2   # unsigned and signed
    assert "sign-development.ps1 -Thumbprint $c.Thumbprint -Engine" in wf and "KEVOS-CAD-x64.msi -Engine" in wf.split("upgrade:")[1]
    install = (ROOT / ".github/scripts/test-install.ps1").read_text()
    assert "smoke_engine.py" in install and "'the engine folder removed, every file of it'" in install
    upgrade = (ROOT / ".github/scripts/test-upgrade.ps1").read_text()
    assert "-I -B -m opensketch.engine --describe" in upgrade and "'the engine folder removed, every file of it'" in upgrade
    sign = (ROOT / "installer/sign-development.ps1").read_text()
    assert "-NameSuffix $suffix -Engine $Engine" in sign
    smoke = (ROOT / "installer/engine/smoke_engine.py").read_text()
    for what in ("cancelled before it starts", "cancelled while it waits for SOLIDWORKS", "exit code 0", "nothing was written"):
        assert what in smoke
    host = (ROOT / "tests/engine_host.py").read_text()   # the smoke test runs with a bare CI Python: standard library only
    imports = {line.split()[1].split(".")[0] for line in host.splitlines() if line.startswith(("import ", "from "))}
    assert imports <= {"__future__", "json", "os", "shutil", "subprocess", "sys", "tempfile", "threading", "time", "pathlib"}, imports
