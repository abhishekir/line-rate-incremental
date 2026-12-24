/**
 * Headless balance run:
 *   npm run sim -- [--runs N] [--seed S] [--cps C] [--snap SECONDS] [--quiet] [--spend] [--naive] [--design ID] [--hold POINTS[,POINTS...]] [--ignore-incidents] [--no-research]
 * Plays the game with the greedy bot and prints a pacing timeline.
 */
import { runBot } from './bot';

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : def;
}
const quiet = process.argv.includes('--quiet');

const runs = arg('runs', 2);
const seed = arg('seed', 1);
const cps = arg('cps', 4);
const snapEvery = arg('snap', 300);

const fmtT = (t: number) => {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${String(m).padStart(3, ' ')}:${String(s).padStart(2, '0')}`;
};
const fmtN = (x: number) => {
  if (!Number.isFinite(x)) return String(x);
  if (Math.abs(x) < 1000) return x.toFixed(x < 10 ? 2 : 0);
  return x.toExponential(2);
};

const t0 = Date.now();
const naive = process.argv.includes('--naive');
const di = process.argv.indexOf('--design');
const design = di >= 0 ? process.argv[di + 1] : undefined;
const hi = process.argv.indexOf('--hold');
const hold = hi >= 0 ? process.argv[hi + 1].split(',').map(Number) : 0;
const res = runBot({
  seed,
  runs,
  maxSeconds: 6 * 3600,
  cfg: {
    clicksPerSec: cps,
    naive,
    design,
    holdFor: hold,
    ...(process.argv.includes('--ignore-incidents') ? { diagnoseAfter: Infinity } : {}),
    ...(process.argv.includes('--no-research') ? { research: [] } : {}),
  },
  snapshotEvery: snapEvery,
});
const elapsed = Date.now() - t0;

let lastRun = 0;
for (const e of res.timeline) {
  if (e.run !== lastRun) {
    console.log(`\n=== Run ${e.run} ===`);
    lastRun = e.run;
  }
  console.log(`${fmtT(e.t)}  ${e.what}`);
}

if (!quiet) {
  console.log('\n--- snapshots ---');
  console.log('run   time    tokens     loss   money      $/s        tok/s     GPUs  util   uPort uFab  serve dem/cap stage');
  for (const s of res.snapshots) {
    console.log(
      `${String(s.run).padStart(3)} ${fmtT(s.t)}  ${fmtN(s.tokens).padStart(9)}  ${s.loss.toFixed(2).padStart(5)}  ${fmtN(s.money).padStart(9)}  ${fmtN(s.income).padStart(9)}  ${fmtN(s.tokRate).padStart(9)}  ${String(s.gpus).padStart(5)}  ${(s.util * 100).toFixed(0).padStart(3)}%  ${s.uPort.toFixed(2)}  ${s.uFabric.toFixed(2)}  ${(s.share * 100).toFixed(0).padStart(3)}%  ${s.demandRatio.toFixed(2).padStart(6)}  ${s.stage}`,
    );
  }
}

if (process.argv.includes('--spend')) {
  for (const [run, items] of Object.entries(res.spend)) {
    const total = Object.values(items).reduce((a, b) => a + b.money, 0);
    console.log(`\n--- spend, run ${run} (total ${fmtN(total)}) ---`);
    for (const [id, v] of Object.entries(items).sort((a, b) => b[1].money - a[1].money)) {
      console.log(`${id.padEnd(14)} ×${String(v.count).padStart(4)}  ${fmtN(v.money).padStart(9)}  ${((100 * v.money) / total).toFixed(1).padStart(5)}%`);
    }
  }
}

console.log('\n--- summary ---');
for (const r of res.runs) {
  const g = res.maxGap.find((x) => x.run === r.run);
  console.log(
    `run ${r.run} [${r.design ?? 'reference'}]: ${fmtT(r.duration).trim()} to refresh (algo ×${Number.isFinite(r.prestigeMult) ? r.prestigeMult.toPrecision(3) : '—'}, ${r.points} research), longest gap without a purchase ${g ? g.gap.toFixed(0) : '?'}s (ending ${g ? fmtT(g.at).trim() : '?'})` +
      (r.end ? ` | end util ${(r.end.util * 100).toFixed(0)}%, next ${r.end.next} ×${r.end.hwGain.toFixed(2)}, ${r.end.gpus} GPUs` : ''),
  );
}
console.log(`(simulated in ${elapsed} ms)`);
