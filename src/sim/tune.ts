// Dev aid: `npx tsx src/sim/tune.ts <runs> [key=value ...]` overrides K.scale fields and prints pacing.
import { K } from '../core/constants';
const runs = Number(process.argv[2] ?? 10);
for (const kv of process.argv.slice(3)) {
  const [k, v] = kv.split('=');
  (K.scale as unknown as Record<string, number>)[k] = Number(v);
}
const { runBot } = await import('./bot');
const r = runBot({ seed: 1, runs });
const fmt = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
console.log(process.argv.slice(3).join(' ') + ': ' + r.runs.map((x) => fmt(x.duration)).join(' '));
console.log('  gaps ' + r.maxGap.map((g) => `${Math.round(g.gap)}@${fmt(g.at)}`).join(' '));
console.log('  gpus ' + r.runs.map((x) => x.end?.gpus ?? '-').join(' '));
console.log('  climbs ' + r.timeline.filter((e) => /stage → (pods|campus|region|continent|planet)/.test(e.what)).map((e) => `g${e.run}@${fmt(e.t)}`).join(' '));
