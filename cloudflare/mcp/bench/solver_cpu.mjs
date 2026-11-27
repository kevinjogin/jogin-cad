// CPU time of the sketch solver per sketch (cost study): could it run inside a Worker request
// (Workers Free: 10 ms CPU per request; Workers Paid: up to 5 minutes)?
// node cloudflare/mcp/bench/solver_cpu.mjs <payload.json>   (the JSON the server sends to solve_cli.mjs)
import { readFileSync } from 'node:fs';
import { solveSketch } from '../../../opensketch/solver/solver.js';

const req = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const runs = 50;
// a warm-up (a Worker's isolate is warm after its first request), then the mean of many runs
for (const s of req.sketches) solveSketch({ entities: structuredClone(s.entities), constraints: structuredClone(s.constraints) });
let worst = 0, total = 0;
for (const s of req.sketches) {
  const t = process.cpuUsage();
  for (let i = 0; i < runs; i++) solveSketch({ entities: structuredClone(s.entities), constraints: structuredClone(s.constraints) });
  const d = process.cpuUsage(t);
  const ms = (d.user + d.system) / 1000 / runs;
  worst = Math.max(worst, ms); total += ms;
  console.log(`${s.id}: ${s.entities.length} entities, ${s.constraints.length} constraints: ${ms.toFixed(2)} ms CPU`);
}
console.log(`all ${req.sketches.length} sketches: ${total.toFixed(2)} ms CPU, worst ${worst.toFixed(2)} ms`);
