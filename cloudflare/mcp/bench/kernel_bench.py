"""Memory, CPU and time of KEVOS CAD's kernel work, one case per fresh process (cost study, 27 Nov 2026).

Each case runs in its own Python process, as a CAD worker would: it imports what it needs, does the job, and reports
its peak resident memory (ru_maxrss), CPU seconds (user + system) and wall seconds. Run from the repository root:

    python cloudflare/mcp/bench/kernel_bench.py            # every case, a table on stdout and JSON with --json
    python cloudflare/mcp/bench/kernel_bench.py --cpus 0.25  # also the wall time scaled to a quarter vCPU

Cloudflare bills a container's memory as provisioned, so the peak of the biggest case decides the instance size.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import textwrap

PRELUDE = """
import copy, json, resource, sys, tempfile, time, os
from pathlib import Path
os.environ.setdefault("OPENSKETCH_CAD_WORKERS", "0")
t0 = time.time(); c0 = time.process_time()
def report(**extra):
    r = resource.getrusage(resource.RUSAGE_SELF)
    out = {"peak_mib": round(r.ru_maxrss / 1024, 1), "cpu_s": round(r.ru_utime + r.ru_stime, 2),
           "wall_s": round(time.time() - t0, 2)}
    out.update(extra)
    print("RESULT " + json.dumps(out))
def plate():
    from opensketch import sw_selftest as S, sw_tools as T
    feats = [f for _, fs in S.plate_steps() for f in fs]
    solved, problems, _ = T._solve(S.resolve(copy.deepcopy(feats), {}))
    assert not problems, problems
    return {"version": 1, "type": "part", "name": "plate", "units": "mm", "rollback": None, "features": solved}
def heavy_part(i):
    # a 120 x 80 x 12 plate with 30 holes (6 x 5), four filleted corners and a chamfered edge
    from opensketch import sw_selftest as S, sw_tools as T
    feats = [S._rect("s1", S.FRONT, 0, 0, 120, 80, origin_corner=True),
             {"id": "e1", "type": "extrude", "sketch": "s1", "depth": 12},
             S._circle("s2", S.FRONT, 10, 10, 6),
             {"id": "e2", "type": "extrude", "sketch": "s2", "op": "cut", "end": "through_all"},
             {"id": "lp", "type": "linear_pattern", "features": ["@e2"], "direction": "X", "count": 6, "spacing": 20},
             {"id": "f1", "type": "fillet", "radius": 4, "edges": [{"mid": [0, 0, 6]}, {"mid": [120, 0, 6]},
                                                                    {"mid": [0, 80, 6]}, {"mid": [120, 80, 6]}]},
             {"id": "c1", "type": "chamfer", "distance": 1, "edges": [{"mid": [60, 0, 0]}]}]
    for row in range(1, 5):
        feats.insert(-2, {"id": f"lp{row}", "type": "linear_pattern", "features": ["@e2"], "direction": "Y",
                          "count": 2, "spacing": 15 * row})
    solved, problems, _ = T._solve(S.resolve(copy.deepcopy(feats), {}))
    assert not problems, problems
    return {"version": 1, "type": "part", "name": f"heavy{i}", "units": "mm", "rollback": None, "features": solved}
def step_of(pdoc):
    from opensketch import geometry
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "p.step"; geometry.export(pdoc, "step", str(p)); return p.read_bytes()
def from_sw(pdoc):
    # what the server does with SOLIDWORKS' body: STEP in, a part document out (sw_tools._part_doc_from_step)
    from opensketch import sw_tools as T
    return T._part_doc_from_step(step_of(pdoc), pdoc["name"])
def assembly_of(parts):
    return {"version": 1, "type": "assembly", "name": "asm", "units": "mm",
            "parts": {f"p{i+1}": p for i, p in enumerate(parts)},
            "components": [{"id": f"C{i+1}", "name": f"C{i+1}", "part": f"p{i+1}", "position": [0, 0, 12.0 * i],
                            "rotation": [0, 0, 0], "fixed": True} for i in range(len(parts))], "mates": []}
"""

CASES = {
    "python_only": "report()",
    "web_server_idle": "import opensketch.server\nreport()",
    "kernel_loaded": "import build123d, opensketch.geometry, opensketch.sw_tools\nreport()",
    "sketch_solve_plate": "d = plate()\nreport(features=len(d['features']))",
    "predict_plate (sw_add_features)": textwrap.dedent("""
        from opensketch import sw_tools as T
        body = from_sw(plate())
        base = [dict(f, id='__body') for f in body['features']]
        extra = [f for f in plate()['features'] if f['id'] in ('s2', 'e2')]
        pdoc = dict(body, features=base + copy.deepcopy(extra))
        out = T._predict_sync(pdoc)
        report(predicted=len(out))"""),
    "step_read_plate (every read tool)": "d = from_sw(plate())\nreport()",
    "topology_plate (sw_body_topology)": textwrap.dedent("""
        from opensketch import sw_tools as T
        out = T._topology_sync(from_sw(plate()), 'both', None, 60)
        report(faces=len(out.get('faces', [])), edges=len(out.get('edges', [])))"""),
    "measure_plate (sw_measure_items)": textwrap.dedent("""
        from opensketch import sw_tools as T, measure
        d = from_sw(plate())
        topo = T._topology_sync(d, 'faces', None, 5)
        out = measure.measure(d, {'face': topo['faces'][0]['ref']}, {'face': topo['faces'][1]['ref']}, None)
        report()"""),
    "preview_plate 960x720 (sw_preview)": textwrap.dedent("""
        from opensketch import sw_tools as T
        png = T._preview_sync(from_sw(plate()), 'isometric', 960, 720, None, {})
        report(png_kb=len(png) // 1024)"""),
    "standard_part M6x20 (sw_standard_part)": textwrap.dedent("""
        from opensketch import sw_tools as T
        pdoc, raw = T._standard_step('socket_head_cap_screw', 'M6-1', 20)
        report(step_kb=len(raw) // 1024)"""),
    "interference_2 plates (sw_check_interference)": textwrap.dedent("""
        from opensketch import assembly
        p = from_sw(plate())
        out = assembly.interference(assembly_of([p, copy.deepcopy(p)]))
        report(checked=out['checked'])"""),
    "mate_candidates_2 plates (sw_find_mate_candidates)": textwrap.dedent("""
        from opensketch import assembly
        p = from_sw(plate())
        out = assembly.mate_candidates(assembly_of([p, copy.deepcopy(p)]))
        report(candidates=len(out))"""),
    "heavy: 6 parts x 30 holes, STEP in, interference, candidates, preview": textwrap.dedent("""
        from opensketch import assembly, sw_tools as T
        parts = [from_sw(heavy_part(i)) for i in range(6)]
        a = assembly_of(parts)
        out = assembly.interference(a)
        cand = assembly.mate_candidates(a)
        png = T._preview_sync(a, 'isometric', 960, 720, None, {})
        report(checked=out['checked'], candidates=len(cand))"""),
}


def run(name: str, body: str) -> dict:
    code = PRELUDE + "\n" + body
    p = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=900)
    line = next((ln for ln in p.stdout.splitlines() if ln.startswith("RESULT ")), None)
    if not line:
        return {"case": name, "error": (p.stderr or p.stdout).strip().splitlines()[-1:] or ["no result"]}
    return {"case": name, **json.loads(line[7:])}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--cpus", type=float, default=0.0, help="also show the wall time at this many vCPUs")
    ap.add_argument("--only", default="")
    a = ap.parse_args()
    rows = [run(n, b) for n, b in CASES.items() if a.only in n]
    if a.json:
        print(json.dumps(rows, indent=1))
        return
    for r in rows:
        if "error" in r:
            print(f"{r['case']:<70} ERROR {r['error']}")
            continue
        scaled = f"  ~{r['cpu_s'] / a.cpus:.1f} s at {a.cpus} vCPU" if a.cpus else ""
        print(f"{r['case']:<70} {r['peak_mib']:>7.1f} MiB {r['cpu_s']:>6.2f} s CPU {r['wall_s']:>6.2f} s{scaled}")


if __name__ == "__main__":
    main()
