"""The TypeScript gateway (cloudflare/gateway, Option B) serves the Python server's MCP answers byte for byte: its
contract file is the Python server's own output, so a change to a tool's name, description or schema here must be
exported again (python cloudflare/gateway/contract/export_python.py) and the gateway's tests run (npm run check)."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


import pytest


@pytest.mark.parametrize("script", ["export_python.py", "export_pages.py"])
def test_the_gateway_contract_is_the_python_servers_current_output(script):
    if script == "export_python.py" and sys.version_info[:2] != (3, 12):
        pytest.skip("the MCP contract is the server's output on its own Python, 3.12 (CI runs it there)")
    r = subprocess.run([sys.executable, str(ROOT / "cloudflare/gateway/contract" / script), "--check"],
                       capture_output=True, text=True, timeout=300, cwd=ROOT)
    assert r.returncode == 0, (r.stdout + r.stderr)[-800:]
