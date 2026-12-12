import { describe, expect, it } from 'vitest';
import { accelName, gateCaps, DESIGN_BY_ID } from '../src/core';
import { runBot } from '../src/sim/bot';

/**
 * Balance guard rails. These use the same greedy bot as `npm run sim`; if a
 * tuning change moves pacing outside the targets, this fails and the sim
 * output shows where.
 */
describe('pacing (greedy bot)', () => {
  const GENS = 5;
  const res = runBot({ seed: 1, runs: GENS, maxSeconds: 6 * 3600 });
  const at = (run: number, re: RegExp) => res.timeline.find((e) => e.run === run && re.test(e.what))?.t ?? Infinity;

  it('automates training within ~2 minutes', () => {
    expect(at(1, /Job scheduler/)).toBeLessThan(150);
  });

  it('unlocks the first refresh in 25–45 minutes', () => {
    const t = at(1, /capability 6/);
    expect(t).toBeGreaterThan(25 * 60);
    expect(t).toBeLessThan(45 * 60);
  });

  it(`plays ${GENS} generations, each 15–45 minutes`, () => {
    expect(res.runs.length).toBe(GENS);
    for (const r of res.runs.slice(1)) {
      expect(r.duration).toBeGreaterThan(15 * 60);
      expect(r.duration).toBeLessThan(45 * 60);
    }
  });

  it('every generation reaches one capability further before it refreshes', () => {
    for (let run = 1; run <= GENS; run++) {
      const need = gateCaps(run);
      expect(at(run, new RegExp(`capability ${need}:`))).toBeLessThan(Infinity);
    }
  });

  it('every generation ends network-bound, so the next switch ASIC is what helps', () => {
    for (const r of res.runs) {
      expect(r.end).toBeDefined();
      // Co-packaged optics gives an extra port speed: that generation has ports to spare by design.
      if ((DESIGN_BY_ID[r.design ?? '']?.fx.opticsTierAdd ?? 0) > 0) continue;
      const e = r.end!;
      expect(Math.max(e.uPort, e.uFabric)).toBeGreaterThan(e.knee);
      expect(e.util).toBeLessThan(0.95);
      expect(e.hwGain).toBeGreaterThan(1.05);
    }
  });

  it('every later generation buys its new accelerator', () => {
    for (let run = 2; run <= GENS; run++) {
      expect(at(run, new RegExp(`buy ${accelName(run - 1)}s`))).toBeLessThan(Infinity);
    }
  });

  it('never goes 2 minutes without a purchase', () => {
    for (const g of res.maxGap) expect(g.gap).toBeLessThan(120);
  });

  it('every capability arrives in order', () => {
    for (let run = 1; run <= GENS; run++) {
      let prev = -1;
      for (let i = 1; i <= gateCaps(run); i++) {
        const t = at(run, new RegExp(`capability ${i}:`));
        expect(t).toBeGreaterThan(prev);
        prev = t;
      }
    }
  });
});
