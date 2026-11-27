"""The whole container's memory: the web server and one CAD worker process at once, as Linux counts it.

Proportional set size (PSS) shares the kernel's library pages between the two processes, as a container's memory
limit does (the image's files are counted once). Samples every 50 ms while the heavy case runs in the worker; with
--threads the CAD work runs inside the web server instead (OPENSKETCH_CAD_WORKERS=0, no worker process).
"""
import argparse, os, subprocess, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from kernel_bench import CASES, PRELUDE  # noqa: E402


def pss_kib(pid: int) -> int:
    try:
        for ln in Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines():
            if ln.startswith("Pss:"):
                return int(ln.split()[1])
    except OSError:
        pass
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--threads", action="store_true")
    a = ap.parse_args()
    heavy = next(b for n, b in CASES.items() if n.startswith("heavy"))
    if a.threads:
        procs = [subprocess.Popen([sys.executable, "-c", PRELUDE + "\nimport opensketch.server\n" + heavy])]
    else:
        web = subprocess.Popen([sys.executable, "-c", "import opensketch.server, time; time.sleep(120)"])
        time.sleep(4)
        procs = [web, subprocess.Popen([sys.executable, "-c", PRELUDE + "\n" + heavy], stdout=subprocess.DEVNULL)]
    peak = 0
    while procs[-1].poll() is None:
        peak = max(peak, sum(pss_kib(p.pid) for p in procs))
        time.sleep(0.05)
    for p in procs:
        p.kill()
    print(f"{'threads' if a.threads else 'web server + 1 worker'}: peak PSS {peak / 1024:.0f} MiB")


if __name__ == "__main__":
    main()
