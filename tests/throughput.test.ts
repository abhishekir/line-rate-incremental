import { describe, expect, it } from 'vitest';
import {
  buy,
  congestionFactor,
  derive,
  initialState,
  K,
  N,
  rebalance,
  setServingShare,
  step,
} from '../src/core';
import { midGameState } from './helpers';

describe('throughput = min(compute, fabric) × efficiency', () => {
  it('equals GPU compute when compute-bound', () => {
    const s = initialState(1);
    const d = derive(s);
    expect(d.u).toBeLessThan(d.knee);
    expect(d.bottleneck).toBe('compute');
    expect(N.toNumber(d.throughput)).toBeCloseTo(d.demand, 9);
    expect(d.util).toBeCloseTo(1, 12);
  });

  it('is capped by port bandwidth (with congestion penalty) when network-bound', () => {
    const s = initialState(1);
    s.levels.precision = 2; // ×4 compute on 10G ports
    const d = derive(s);
    expect(d.bottleneck).toBe('ports');
    expect(d.u).toBeGreaterThan(1);
    const expected = d.capacity * congestionFactor(d.u, d.knee, d.congestionK);
    expect(N.toNumber(d.throughput)).toBeCloseTo(expected, 6);
    expect(N.toNumber(d.throughput)).toBeLessThan(d.demand);
    expect(d.util).toBeLessThan(1);
  });

  it('is capped by ECMP-hashed uplinks in a chassis, and imbalance shrinks capacity', () => {
    const s = midGameState();
    s.fabric.uplinks = 6;
    s.fabric.skew = 0;
    const d0 = derive(s);
    expect(d0.bottleneck).toBe('fabric');
    expect(d0.capacity).toBeCloseTo((6 * d0.linkCap) / (1 + K.hashImbalance[0]), 6);
    s.fabric.skew = 1;
    const d1 = derive(s);
    expect(d1.imbalance).toBeCloseTo(2 * K.hashImbalance[0], 12);
    expect(N.toNumber(d1.throughput)).toBeLessThan(N.toNumber(d0.throughput));
  });

  it('rebalancing resets skew and restores throughput', () => {
    const s = midGameState();
    s.fabric.uplinks = 8;
    step(s, 60);
    const before = N.toNumber(derive(s).throughput);
    expect(s.fabric.skew).toBeGreaterThan(0.5);
    expect(rebalance(s)).toBe(true);
    expect(s.fabric.skew).toBe(0);
    expect(N.toNumber(derive(s).throughput)).toBeGreaterThan(before);
  });

  it('adding training GPUs past saturation lowers throughput (idle GPUs hurt)', () => {
    const s = midGameState();
    s.fabric.uplinks = 6;
    setServingShare(s, 0);
    s.money = N.of(1e12);
    let prev = N.toNumber(derive(s).throughput);
    let dropped = false;
    for (let i = 0; i < 10; i++) {
      buy(s, 'gpu');
      const t = N.toNumber(derive(s).throughput);
      if (t < prev) dropped = true;
      prev = t;
    }
    expect(dropped).toBe(true);
  });

  it('admission control keeps throughput non-decreasing as GPUs are added', () => {
    const s = midGameState();
    s.fabric.uplinks = 6;
    setServingShare(s, 0);
    s.money = N.of(1e12);
    s.levels.admission = 1;
    let prev = N.toNumber(derive(s).throughput);
    for (let i = 0; i < 10; i++) {
      buy(s, 'gpu');
      const t = N.toNumber(derive(s).throughput);
      expect(t).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = t;
    }
  });

  it('serving GPUs earn money and do not load the fabric', () => {
    const s = midGameState();
    setServingShare(s, 0);
    const a = derive(s);
    setServingShare(s, 0.5);
    const b = derive(s);
    expect(b.demand).toBeCloseTo(a.demand / 2, 9);
    expect(N.toNumber(b.income)).toBeGreaterThan(N.toNumber(a.income));
  });

  it('the generation multiplier scales delivered work without changing the network balance', () => {
    const s = midGameState();
    const a = derive(s);
    s.prestige.multiplier = 5;
    const b = derive(s);
    expect(b.u).toBeCloseTo(a.u, 12);
    expect(N.toNumber(b.throughput)).toBeCloseTo(5 * N.toNumber(a.throughput), 6);
  });
});
