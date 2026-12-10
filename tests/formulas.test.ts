import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES,
  congestionFactor,
  deliveredFraction,
  K,
  lossAt,
  N,
  optimalUtilization,
  prestigeMultiplier,
  tokensForLoss,
  geoCost,
  geoCostBulk,
  geoMaxAffordable,
} from '../src/core';

describe('loss curve', () => {
  it('starts at Linf + A and decreases monotonically toward Linf', () => {
    expect(lossAt(N.zero)).toBeCloseTo(K.loss.Linf + K.loss.A, 10);
    let prev = Infinity;
    for (let lg = 0; lg <= 15; lg += 0.5) {
      const L = lossAt(N.of(10 ** lg));
      expect(L).toBeLessThan(prev);
      expect(L).toBeGreaterThan(K.loss.Linf);
      prev = L;
    }
    expect(lossAt(N.of(1e40))).toBeCloseTo(K.loss.Linf, 3);
  });

  it('is a power law in (L - Linf) for T >> T0: slope -alpha on log-log', () => {
    const t1 = 1e9;
    const t2 = 1e10;
    const slope =
      (Math.log10(lossAt(N.of(t2)) - K.loss.Linf) - Math.log10(lossAt(N.of(t1)) - K.loss.Linf)) /
      (Math.log10(t2) - Math.log10(t1));
    expect(slope).toBeCloseTo(-K.loss.alpha, 4);
  });

  it('tokensForLoss inverts lossAt', () => {
    for (const cap of CAPABILITIES) {
      const T = tokensForLoss(cap.threshold);
      expect(lossAt(T)).toBeCloseTo(cap.threshold, 8);
    }
    expect(N.toNumber(tokensForLoss(K.loss.Linf))).toBe(Infinity);
    expect(N.toNumber(tokensForLoss(100))).toBe(0);
  });

  it('capability thresholds are strictly decreasing and reachable', () => {
    for (let i = 1; i < CAPABILITIES.length; i++) {
      expect(CAPABILITIES[i].threshold).toBeLessThan(CAPABILITIES[i - 1].threshold);
    }
    expect(CAPABILITIES[CAPABILITIES.length - 1].threshold).toBeGreaterThan(K.loss.Linf);
  });
});

describe('congestion penalty', () => {
  const knee = K.congestionKnee[0];
  const k = K.congestionK[0];

  it('is exactly 1 at or below the knee', () => {
    for (const u of [0, 0.3, 0.5, knee]) expect(congestionFactor(u, knee, k)).toBe(1);
  });

  it('decreases strictly above the knee', () => {
    let prev = 1;
    for (let u = knee + 0.05; u < 3; u += 0.05) {
      const f = congestionFactor(u, knee, k);
      expect(f).toBeLessThan(prev);
      expect(f).toBeGreaterThan(0);
      prev = f;
    }
  });

  it('deeper buffers (higher knee) and ECN (lower k) reduce the penalty', () => {
    const u = 1.1;
    const base = congestionFactor(u, knee, k);
    expect(congestionFactor(u, K.congestionKnee[1], k)).toBeGreaterThan(base);
    expect(congestionFactor(u, knee, K.congestionK[1])).toBeGreaterThan(base);
  });

  it('optimalUtilization maximizes delivered throughput', () => {
    for (const kn of K.congestionKnee) {
      for (const kk of K.congestionK) {
        const uOpt = optimalUtilization(kn, kk);
        const best = deliveredFraction(uOpt, kn, kk);
        for (let u = 0.01; u < 3; u += 0.01) {
          expect(deliveredFraction(u, kn, kk)).toBeLessThanOrEqual(best + 1e-12);
        }
      }
    }
  });
});

describe('costs and prestige', () => {
  it('bulk cost equals the sum of single costs', () => {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += N.toNumber(geoCost(10, 1.07, 5 + i));
    expect(N.toNumber(geoCostBulk(10, 1.07, 5, 10))).toBeCloseTo(sum, 6);
  });

  it('max affordable is consistent with bulk cost', () => {
    const money = N.of(12345);
    const n = geoMaxAffordable(10, 1.07, 3, money);
    expect(N.toNumber(geoCostBulk(10, 1.07, 3, n))).toBeLessThanOrEqual(12345);
    expect(N.toNumber(geoCostBulk(10, 1.07, 3, n + 1))).toBeGreaterThan(12345);
  });

  it('prestige multiplier grows with log10 of lifetime tokens', () => {
    expect(prestigeMultiplier(N.of(10))).toBe(1);
    const m9 = prestigeMultiplier(N.of(1e9));
    const m10 = prestigeMultiplier(N.of(1e10));
    expect(m10 - m9).toBeCloseTo(K.prestige.a, 10);
  });
});
