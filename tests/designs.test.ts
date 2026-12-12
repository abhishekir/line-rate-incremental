import { describe, expect, it } from 'vitest';
import {
  buy,
  DESIGNS,
  designOffers,
  derive,
  level,
  N,
  prestige,
  rebuild,
  rebuildPending,
  replaceSwitch,
  step,
  UPGRADE_BY_ID,
  type GameState,
} from '../src/core';
import { runBot } from '../src/sim/bot';
import { midGameState } from './helpers';

function onDesign(id: string | null): GameState {
  const s = midGameState(9);
  s.prestige.generation = 3;
  s.prestige.design = id;
  return s;
}

describe('switch-ASIC designs', () => {
  it('offers three distinct designs, fixed per save and generation, never the current one', () => {
    const s = midGameState(1);
    s.prestige.design = 'spray';
    const a = designOffers(s).map((d) => d.id);
    expect(a).toHaveLength(3);
    expect(new Set(a).size).toBe(3);
    expect(a).not.toContain('spray');
    expect(designOffers(s).map((d) => d.id)).toEqual(a);
    const seen = new Set<string>();
    for (let g = 1; g <= 30; g++) {
      s.prestige.generation = g;
      for (const d of designOffers(s)) seen.add(d.id);
    }
    expect(seen.size).toBe(DESIGNS.length - 1); // all but the current one
  });

  it('the chosen design is taped out and recorded', () => {
    const s = runBot({ seed: 4, runs: 1 }).finalState;
    const pick = designOffers(s)[2].id;
    const p = prestige(s, undefined, pick);
    expect(p.prestige.design).toBe(pick);
    const p2 = prestige(Object.assign(p, { caps: 7 }), undefined, null);
    expect(p2.prestige.history[1].design).toBe(pick);
  });

  it('in-network reduction cuts gradient load; co-packaged optics adds a port speed', () => {
    const ref = derive(onDesign(null));
    expect(derive(onDesign('reduce')).uPort).toBeCloseTo(ref.uPort * 0.65, 9);
    expect(UPGRADE_BY_ID.optics.max(onDesign('cpo'))).toBe(UPGRADE_BY_ID.optics.max(onDesign(null)) + 1);
    expect(UPGRADE_BY_ID.optics.max(onDesign('reduce'))).toBe(UPGRADE_BY_ID.optics.max(onDesign(null)) - 1);
  });

  it('merchant silicon prices the fabric ×0.4 and blinds the automation', () => {
    const ref = onDesign(null);
    const m = onDesign('merchant');
    for (const id of ['lineCard', 'fabricModule', 'optics'])
      expect(N.toNumber(UPGRADE_BY_ID[id].cost(m))).toBeCloseTo(0.4 * N.toNumber(UPGRADE_BY_ID[id].cost(ref)), 6);
    m.money = N.of(1e12);
    buy(m, 'autoRebalance');
    m.fabric.skew = 0.9;
    step(m, 30);
    expect(m.fabric.skew).toBeGreaterThan(0.9); // nobody rebalanced
  });

  it('a failed spine takes its links dark until replaced', () => {
    const s = onDesign('cpo');
    const before = derive(s).switchUplinkCap;
    s.failure = { module: 0, remaining: 60 };
    const during = derive(s).switchUplinkCap;
    expect(during).toBeCloseTo((before * (s.fabric.modules - 1)) / s.fabric.modules, 6);
    expect(replaceSwitch(s)).toBe(true);
    expect(derive(s).switchUplinkCap).toBeCloseTo(before, 6);
  });
});

describe('rebuild', () => {
  it('buys back last generation’s one-time upgrades, not its optics or accelerator', () => {
    const s = runBot({ seed: 2, runs: 1 }).finalState;
    const p = prestige(s, undefined, null);
    expect(p.prestige.blueprint.precision).toBe(level(s, 'precision'));
    expect(p.prestige.blueprint.optics).toBeUndefined();
    p.money = N.of(1e9);
    p.caps = 6;
    p.levels.gpu = 3; // mixed precision unlocks at 3 GPUs
    const pending = rebuildPending(p).length;
    expect(pending).toBeGreaterThan(5);
    expect(rebuild(p)).toBeGreaterThan(5);
    expect(level(p, 'precision')).toBe(level(s, 'precision'));
  });
});
