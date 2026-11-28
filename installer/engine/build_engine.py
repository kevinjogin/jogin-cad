"""Builds the KEVOS CAD Engine for Windows: an embedded CPython 3.12 with the kernel's packages and the `opensketch`
package, in a folder the MSI installs as <install folder>\\engine (installer/KEVOS-Bridge.wxs, component group Engine).
The Companion starts it as `engine\\python.exe -I -B -m opensketch.engine` (docs/BRIDGE-PROTOCOL.md, section 10).

- Python: the Python Software Foundation's CPython for Windows x64 from NuGet (the package `python`), pinned by version
  and SHA-256; pip, the C headers and import libraries are left out.
- Packages: requirements.txt (the hash-pinned set the Python server is built and tested with) without EXCLUDE, Windows
  wheels only
  (`pip install --target ... --platform win_amd64 --python-version 3.12 --only-binary=:all: --no-deps --require-hashes`);
  run on Windows (CI's installer job) so the platform markers are Windows'.
- opensketch: the package's Python code (no pages, fonts or downloads: the engine serves nothing).
- engine.json: what the Companion announces (`python -m opensketch.engine --describe`).

    python installer/engine/build_engine.py --out <folder outside installer/out: CI uploads that folder>
    python installer/engine/build_engine.py --out /tmp/engine --wheels <folder of downloaded win_amd64 wheels>   # offline
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PYTHON_VERSION = "3.12.10"   # the last CPython 3.12 with Windows binaries; the requirements are pinned for cp312
PYTHON_URL = f"https://api.nuget.org/v3-flatcontainer/python/{PYTHON_VERSION}/python.{PYTHON_VERSION}.nupkg"
PYTHON_SHA256 = "0eb85c2dfccccf1b17352de4c397f69194035b7d37149eacc16f1147d93de3b8"
# not needed to run the engine: package installers, C headers and import libraries, the test suite, IDLE and Tk
DROP = ("Lib/site-packages/pip", "Lib/site-packages/pip-", "include/", "libs/", "Lib/test/", "Lib/idlelib/", "Lib/tkinter/",
        "Lib/turtledemo/", "Lib/ensurepip/", "DLLs/tcl", "DLLs/tk", "DLLs/_tkinter", "tcl/", "pythonw.exe")
# opensketch: code only
SKIP_DIRS = {"static", "__pycache__"}
# Pinned for the server but never imported by the engine (measured by running every kernel tool and the three self-test
# stages; tests/test_engine.py passes in an environment without them): the AI SDK, the interactive shell's completion
# and editing, symbolic maths, and packages for other platforms. Everything else in requirements.txt is installed.
EXCLUDE = {"anthropic", "jiter", "docstring-parser", "jedi", "parso", "prompt-toolkit", "wcwidth", "stack-data", "executing",
           "asttokens", "pure-eval", "matplotlib-inline", "sympy", "mpmath", "pexpect", "ptyprocess", "py-lib3mf",
           "httpx2-jsfetch"}


def engine_requirements() -> str:
    """requirements.txt without EXCLUDE: the same pins and hashes, fewer packages."""
    out, keep = [], True
    for line in (ROOT / "requirements.txt").read_text().splitlines():
        if line[:1].isalpha():
            keep = line.split("==")[0].strip().lower() not in EXCLUDE
        elif line.startswith("#") or not line.strip():
            keep = True
        if keep:
            out.append(line)
    return "\n".join(out) + "\n"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch_python(cache: Path) -> Path:
    cache.mkdir(parents=True, exist_ok=True)
    pkg = cache / f"python.{PYTHON_VERSION}.nupkg"
    if not pkg.exists() or sha256(pkg) != PYTHON_SHA256:
        with urllib.request.urlopen(PYTHON_URL, timeout=300) as r, open(pkg, "wb") as f:
            shutil.copyfileobj(r, f)
    got = sha256(pkg)
    if got != PYTHON_SHA256:
        pkg.unlink()
        raise SystemExit(f"CPython {PYTHON_VERSION} from NuGet does not match its pinned SHA-256 (got {got})")
    return pkg


def unpack_python(pkg: Path, out: Path) -> None:
    with zipfile.ZipFile(pkg) as z:
        for info in z.infolist():
            name = info.filename.replace("\\", "/")
            if not name.startswith("tools/") or name.endswith("/"):
                continue
            rel = name[len("tools/"):]
            if any(rel.startswith(d) for d in DROP):
                continue
            dest = out / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, open(dest, "wb") as f:
                shutil.copyfileobj(src, f)


def install_packages(site: Path, wheels: Path | None) -> None:
    req = site.parent.parent / "requirements-engine.txt"
    req.write_text(engine_requirements())
    cmd = [sys.executable, "-m", "pip", "install", "--target", str(site), "--platform", "win_amd64", "--python-version", "3.12",
           "--implementation", "cp", "--only-binary=:all:", "--no-deps", "--require-hashes", "--no-compile",
           "--disable-pip-version-check", "-r", str(req)]
    if wheels is not None:
        cmd += ["--no-index", "--find-links", str(wheels)]
    subprocess.run(cmd, check=True)
    req.unlink()


def copy_opensketch(site: Path) -> None:
    src = ROOT / "opensketch"
    dst = site / "opensketch"
    for p in src.rglob("*"):
        rel = p.relative_to(src)
        if any(part in SKIP_DIRS for part in rel.parts) or p.is_dir():
            continue
        (dst / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(p, dst / rel)


# Run by the engine's own Python (on Windows): imports what the engine imports and writes those modules' bytecode next to
# them, marked "unchecked" (never compared with the source again, never rewritten), so the MSI installs it and the engine
# starts in about 3 s instead of about 7 (measured: the kernel's import with and without bytecode). The Companion starts
# the engine with -B, so Python never writes into the install folder (an uninstall leaves nothing behind).
PRECOMPILE = r"""
import importlib.util, os, py_compile, sys
root = os.path.dirname(os.path.abspath(sys.executable))
import opensketch.engine, opensketch.sw_tools, opensketch.sw_selftest, opensketch.geometry, opensketch.assembly
import opensketch.measure, opensketch.importer, opensketch.inspection, opensketch.preview
n = 0
for m in list(sys.modules.values()):
    f = getattr(m, "__file__", None)
    if f and f.endswith(".py") and os.path.abspath(f).startswith(root + os.sep):
        py_compile.compile(f, cfile=importlib.util.cache_from_source(f), doraise=True,
                           invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
        n += 1
print(n)
"""


def precompile(out: Path) -> int | None:
    """Bytecode for the modules the engine imports, made by the engine's own Python (so only where it runs: Windows)."""
    exe = out / "python.exe"
    if os.name != "nt" or not exe.exists():
        print("engine: bytecode not made (the engine's Python runs only on Windows); it compiles at start instead")
        return None
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "OPENSKETCH_"))}
    r = subprocess.run([str(exe), "-I", "-B", "-c", PRECOMPILE], check=True, capture_output=True, text=True, env=env)
    n = int(r.stdout.strip().splitlines()[-1])
    print(f"engine: bytecode for {n} modules")
    return n


def describe(out: Path) -> dict:
    r = subprocess.run([sys.executable, "-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); from opensketch.engine import describe; "
                        "import json; print(json.dumps(describe()))", str(out / "Lib" / "site-packages")],
                       check=True, capture_output=True, text=True)
    d = json.loads(r.stdout)
    d["python"] = PYTHON_VERSION
    return d


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, type=Path, help="the engine folder to make (emptied first)")
    ap.add_argument("--wheels", type=Path, help="install from this folder of Windows wheels instead of PyPI (offline builds)")
    ap.add_argument("--cache", type=Path, default=ROOT / "installer" / "engine-cache", help="where the CPython package is kept")
    a = ap.parse_args()
    out: Path = a.out.resolve()
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    unpack_python(fetch_python(a.cache), out)
    site = out / "Lib" / "site-packages"
    site.mkdir(parents=True, exist_ok=True)
    install_packages(site, a.wheels)
    copy_opensketch(site)
    precompile(out)
    (out / "engine.json").write_text(json.dumps(describe(out), indent=1) + "\n")
    files = [p for p in out.rglob("*") if p.is_file()]
    size = sum(p.stat().st_size for p in files)
    print(f"engine: {len(files)} files, {size / 2**20:.0f} MiB in {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
