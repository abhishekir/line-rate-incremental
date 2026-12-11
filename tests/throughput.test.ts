import { describe, expect, it } from 'vitest';
import {
  autoscale,
  buy,
  checkCapabilities,
  congestionFactor,
  derive,
  initialState,
  K,
  N,
  rebalance,
  setServingShare,
  step,
  tokensForLoss,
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

  it('is capped by the hottest line card\'s uplinks, and imbalance shrinks capacity', () => {
    const s = midGameState(); // 38 GPUs on 3 line cards, 2 fabric modules
    s.fabric.skew = 0;
    const d0 = derive(s);
    expect(d0.bottleneck).toBe('fabric');
    expect(d0.oversub).toBe(16 / (2 * K.fabric[1].linksPerSwitch));
    // The fullest line card: 16 GPUs, each offering (1 − σ) × its compute to the uplinks.
    const hot = 16 * (1 - s.servingShare) * d0.gpuRate;
    const cap = 2 * K.fabric[1].linksPerSwitch * d0.linkCap;
    expect(d0.uFabric).toBeCloseTo((hot * (1 + K.hashImbalance[0])) / cap, 9);
    s.fabric.skew = 1;
    const d1 = derive(s);
    expect(d1.imbalance).toBeCloseTo(2 * K.hashImbalance[0], 12);
    expect(N.toNumber(d1.throughput)).toBeLessThan(N.toNumber(d0.throughput));
  });

  it('empty line cards carry nothing; filling one brings its own uplinks', () => {
    const s = midGameState();
    s.money = N.of(1e12);
    const a = derive(s);
    expect(a.litSwitches).toBe(3);
    buy(s, 'lineCard'); // a 4th, empty line card
    const b = derive(s);
    expect(b.litSwitches).toBe(3);
    expect(b.u).toBeCloseTo(a.u, 12);
    expect(N.toNumber(b.throughput)).toBeCloseTo(N.toNumber(a.throughput), 9);
    buy(s, 'gpu', 16); // fills line card 3 and lights line card 4
    const c = derive(s);
    expect(c.litSwitches).toBe(4);
    // Utilization is set by the fullest line card, so per-GPU throughput holds as the cluster grows.
    expect(c.u).toBeCloseTo(a.u, 12);
    expect(N.toNumber(c.throughput) / c.nTrain).toBeCloseTo(N.toNumber(a.throughput) / a.nTrain, 9);
  });

  it('fabric modules lower oversubscription and the hottest uplink\'s load', () => {
    const s = midGameState();
    s.money = N.of(1e12);
    const a = derive(s);
    buy(s, 'fabricModule');
    const b = derive(s);
    expect(s.fabric.modules).toBe(3);
    expect(b.oversub).toBeCloseTo(16 / 6, 12);
    expect(b.uFabric).toBeCloseTo((a.uFabric * 2) / 3, 9);
    expect(N.toNumber(b.throughput)).toBeGreaterThan(N.toNumber(a.throughput));
  });

  it('rebalancing resets skew and restores throughput', () => {
    const s = midGameState();
    step(s, 60);
    const before = N.toNumber(derive(s).throughput);
    expect(s.fabric.skew).toBeGreaterThan(0.5);
    expect(rebalance(s)).toBe(true);
    expect(s.fabric.skew).toBe(0);
    expect(N.toNumber(derive(s).throughput)).toBeGreaterThan(before);
  });

  it('more compute past the congestion knee lowers throughput (idle GPUs hurt)', () => {
    const s = midGameState();
    s.fabric.modules = 8;
    setServingShare(s, 0);
    const t = (p: number, k: number) => {
      s.levels.precision = p;
      s.levels.kernels = k;
      return N.toNumber(derive(s).throughput);
    };
    const series = [t(0, 0), t(1, 0), t(2, 0), t(2, 1), t(2, 2)];
    expect(series.some((v, i) => i > 0 && v < series[i - 1])).toBe(true);
  });

  it('admission control keeps throughput non-decreasing as compute is added', () => {
    const s = midGameState();
    s.fabric.modules = 8;
    setServingShare(s, 0);
    s.levels.admission = 1;
    let prev = 0;
    for (const [p, k] of [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2]]) {
      s.levels.precision = p;
      s.levels.kernels = k;
      const v = N.toNumber(derive(s).throughput);
      expect(v).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = v;
    }
  });

  it('serving GPUs earn money and, without disaggregation, do not load the fabric', () => {
    const s = midGameState();
    setServingShare(s, 0);
    const a = derive(s);
    setServingShare(s, 0.5);
    const b = derive(s);
    expect(b.demand).toBeCloseTo(a.demand / 2, 9);
    expect(b.fabricLoadPerGpu).toBeCloseTo(a.fabricLoadPerGpu / 2, 9);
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

describe('serving: memory-bound decode against finite demand', () => {
  it('serving past demand earns nothing more', () => {
    const s = midGameState();
    setServingShare(s, 0.02);
    const a = derive(s);
    expect(a.servingUnmet).toBeGreaterThan(0);
    setServingShare(s, 0.5);
    const b = derive(s);
    expect(b.servingUnmet).toBe(0);
    expect(b.servingIdle).toBeGreaterThan(0.5);
    setServingShare(s, 0.9);
    const c = derive(s);
    expect(N.toNumber(c.income)).toBeCloseTo(N.toNumber(b.income), 9);
    expect(N.toNumber(c.servingRate)).toBeCloseTo(N.toNumber(c.servingDemand), 9);
  });

  it('KV-cache upgrades raise serving per GPU and leave training alone', () => {
    const s = midGameState();
    const a = derive(s);
    s.levels.batching = 1;
    s.levels.kvcache = 2;
    s.levels.hbm = 1;
    const b = derive(s);
    expect(b.batch).toBeCloseTo(K.serving.kvSlots * 1.6 * 5 * 1.76, 9);
    expect(b.servingEff).toBeCloseTo(b.batch / (b.batch + K.serving.batchHalf), 12);
    expect(b.servePerGpu).toBeGreaterThan(2.5 * a.servePerGpu);
    expect(N.toNumber(b.throughput)).toBeCloseTo(N.toNumber(a.throughput), 9);
  });

  it('disaggregated prefill/decode boosts serving but puts KV traffic on the fabric', () => {
    const s = midGameState();
    s.fabric.modules = 12;
    s.levels.optics = 2;
    setServingShare(s, 0.5);
    const a = derive(s);
    s.levels.disagg = 1;
    const b = derive(s);
    expect(b.fabricLoadPerGpu).toBeGreaterThan(a.fabricLoadPerGpu);
    expect(b.uFabric).toBeGreaterThan(a.uFabric);
    expect(b.servePerGpu).toBeCloseTo(a.servePerGpu * K.serving.disagg.gain * b.delivered, 9);
  });

  it('a capability launch adds hype that raises demand and decays', () => {
    const s = midGameState();
    s.caps = 0;
    s.tokens = N.of(tokensForLoss(7.9));
    checkCapabilities(s);
    expect(s.caps).toBe(1);
    expect(s.hype).toBe(K.serving.hype.boost);
    const hot = N.toNumber(derive(s).servingDemand);
    step(s, K.serving.hype.tau);
    expect(s.hype).toBeCloseTo(K.serving.hype.boost / Math.E, 2);
    expect(N.toNumber(derive(s).servingDemand)).toBeLessThan(hot);
  });

  it('the autoscaler meets demand within the serving budget', () => {
    const s = midGameState();
    s.levels.autoscaler = 1;
    s.hype = 10;
    setServingShare(s, 0.9); // budget
    autoscale(s);
    const d = derive(s);
    expect(d.servingUnmet).toBe(0);
    expect(s.servingShare).toBeCloseTo(d.shareNeeded * K.serving.autoscaleHeadroom, 2);
    setServingShare(s, 0.1); // budget below what demand needs
    autoscale(s);
    expect(s.servingShare).toBeCloseTo(0.1, 9);
    expect(derive(s).servingUnmet).toBeGreaterThan(0);
    s.toggles.autoscaler = false;
    setServingShare(s, 0.9);
    step(s, 5);
    expect(s.servingShare).toBe(0.9);
  });
});
