import { describe, expect, it } from 'vitest';
import { buy, derive, fitServingShare, initialState, K, level, N, setServingShare, TOPOLOGY, type GameEvent, type GameState } from '../src/core';

/** Pods with 12 spines each and the minimum super-spine planes: the super-spines run hottest. */
function podsSuperSpineBound(): GameState {
  const s = initialState(3);
  s.money = N.of(1e60);
  s.caps = 20;
  s.prestige.generation = 4;
  buy(s, 'scheduler');
  buy(s, 'portLicense', 6);
  buy(s, 'topology');
  buy(s, 'lineCard', 5);
  buy(s, 'topology');
  while (s.fabric.ports < K.scale.nextAt[2]) buy(s, 'leaf');
  buy(s, 'topology'); // pods
  buy(s, 'pod', 6);
  buy(s, 'gpu', 1e6);
  buy(s, 'spine', 20);
  setServingShare(s, 0.25);
  return s;
}

describe('Fit training to fabric', () => {
  it('fits the hottest layer, even when it is above the leaves', () => {
    const s = podsSuperSpineBound();
    const d = derive(s);
    expect(d.bottleneck).toBe('fabric');
    expect(d.hotLevel).toBeGreaterThanOrEqual(2);
    expect(d.uFabric).toBeGreaterThan(d.uOpt);
    const share = fitServingShare(s)!;
    // Over the target, the fix serves more (trains less); the old leaf-only
    // formula went the other way.
    expect(share).toBeGreaterThan(0.25);
    setServingShare(s, share);
    const after = derive(s);
    expect(after.uFabric).toBeLessThanOrEqual(d.uOpt + 1e-6);
    expect(after.uFabric).toBeGreaterThan(d.uOpt - 0.01);
  });

  it('matches the leaf-uplink answer when the leaves are the bottleneck', () => {
    const s = podsSuperSpineBound();
    s.fabric.stage = 2; // one leaf-spine fabric: only the leaf layer
    s.fabric.ports = K.scale.nextAt[2];
    s.levels.gpu = s.fabric.ports;
    s.fabric.modules = 2;
    setServingShare(s, 0.25);
    const d = derive(s);
    expect(d.bottleneck).toBe('fabric');
    expect(d.hotLevel).toBe(1);
    // The closed form the button used before: leaf uplink load = uOpt.
    const perGpu = (d.uOpt * d.switchUplinkCap) / (1 + d.imbalance) / Math.min(d.gpus, d.portsPerSwitch);
    const closed = (d.gpuRate - perGpu) / d.gpuRate;
    expect(fitServingShare(s)).toBeCloseTo(closed, 6);
  });
});

describe('purchase log', () => {
  it('names the tier that was bought, not the next one', () => {
    const s = initialState(1);
    s.money = N.of(1e12);
    s.caps = 20;
    buy(s, 'portLicense', 6);
    const evs: GameEvent[] = [];
    expect(buy(s, 'topology', 1, evs)).toBe(1);
    expect(s.fabric.stage).toBe(1);
    const e = evs.find((x) => x.type === 'purchase');
    expect(e && e.type === 'purchase' && e.name).toBe(TOPOLOGY[0].name);
    expect(level(s, 'topology')).toBe(1);
  });
});
