import { describe, expect, it } from 'vitest';
import { runBot } from '../src/sim/bot';

/**
 * Balance guard rails. These use the same greedy bot as `npm run sim`; if a
 * tuning change moves pacing outside the targets, this fails and the sim
 * output shows where.
 */
describe('pacing (greedy bot)', () => {
  const res = runBot({ seed: 1, runs: 2, maxSeconds: 3 * 3600 });
  const at = (run: number, re: RegExp) => res.timeline.find((e) => e.run === run && re.test(e.what))?.t ?? Infinity;

  it('automates training within ~2 minutes', () => {
    expect(at(1, /Job scheduler/)).toBeLessThan(150);
  });

  it('unlocks prestige in 25–45 minutes on the first run', () => {
    const t = at(1, /capability 6/);
    expect(t).toBeGreaterThan(25 * 60);
    expect(t).toBeLessThan(45 * 60);
  });

  it('never goes 2 minutes without a purchase', () => {
    for (const g of res.maxGap) expect(g.gap).toBeLessThan(120);
  });

  it('makes the second run much faster (≥ 3× to the same capability)', () => {
    expect(at(2, /capability 6/) * 3).toBeLessThan(at(1, /capability 6/));
  });

  it('every capability arrives in order', () => {
    for (const run of [1, 2]) {
      let prev = -1;
      for (let i = 1; i <= 6; i++) {
        const t = at(run, new RegExp(`capability ${i}:`));
        expect(t).toBeGreaterThan(prev);
        prev = t;
      }
    }
  });
});
