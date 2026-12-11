import { describe, expect, it } from 'vitest';
import {
  buy,
  canPrestige,
  cloneState,
  deserialize,
  derive,
  exportString,
  importString,
  initialState,
  K,
  level,
  migrate,
  N,
  prestige,
  SAVE_VERSION,
  serialize,
  simulateOffline,
  step,
  tick,
  trainStep,
  type GameState,
} from '../src/core';
import { runBot } from '../src/sim/bot';
import { midGameState } from './helpers';

function playedState(minutes: number): GameState {
  return runBot({ seed: 3, runs: 1, maxSeconds: minutes * 60 }).finalState;
}

describe('save / load', () => {
  it('round-trips a played state exactly', () => {
    const s = playedState(12);
    const json = serialize(s, 1234);
    const { state, savedAt } = deserialize(json);
    expect(savedAt).toBe(1234);
    expect(state).toEqual(s);
  });

  it('round-trips through export strings', () => {
    const s = playedState(6);
    const str = exportString(s, 99);
    expect(str.startsWith('LR1:')).toBe(true);
    expect(importString(str).state).toEqual(s);
    expect(() => importString('garbage')).toThrow();
  });

  it('fills defaults for fields missing from older saves', () => {
    const s = initialState(5);
    const raw = JSON.parse(serialize(s, 0));
    delete raw.state.toggles;
    delete raw.state.stats;
    delete raw.state.lossHistory;
    const { state } = deserialize(JSON.stringify(raw));
    expect(state.toggles).toEqual(initialState().toggles);
    expect(state.stats.clicks).toBe(0);
    expect(state.lossHistory).toEqual([]);
  });

  it('migrates v1 saves: aggregate uplinks become fabric modules, serving splits into tiers', () => {
    const v1 = serialize(initialState(3), 1000).replace('"v":2', '"v":1');
    const env = JSON.parse(v1);
    env.state.fabric = { ...env.state.fabric, stage: 1, ports: 48, uplinks: 24 };
    delete env.state.fabric.modules;
    env.state.levels = { gpu: 40, fabricModule: 2, serving: 2 };
    const { state } = deserialize(JSON.stringify(env));
    expect(state.fabric.modules).toBe(4);
    expect('uplinks' in state.fabric).toBe(false);
    expect(state.levels.fabricModule).toBe(2);
    expect(state.levels.batching).toBe(1);
    expect(state.levels.kvcache).toBe(1);
    expect(state.levels.serving).toBeUndefined();
    expect(state.toggles.autoscaler).toBe(true);
    expect(state.hype).toBe(0);
  });

  it('runs migrations in order and rejects saves from the future', () => {
    const migrations = {
      0: (st: any) => ({ ...st, a: 1 }),
      1: (st: any) => ({ ...st, b: st.a + 1 }),
    };
    expect(migrate({ v: 0, savedAt: 0, state: {} }, migrations, 2)).toEqual({ a: 1, b: 2 });
    expect(() => migrate({ v: SAVE_VERSION + 1, savedAt: 0, state: {} })).toThrow(/newer/);
    expect(() => migrate({ v: 0, savedAt: 0, state: {} }, {}, 1)).toThrow(/No migration/);
  });

  it('serializes to valid JSON with no NaN/Infinity leaking into the state', () => {
    const s = playedState(10);
    const { state } = deserialize(serialize(s, 0));
    expect(Number.isFinite(N.toNumber(state.money))).toBe(true);
    expect(Number.isFinite(state.nextElephantAt)).toBe(true);
  });
});

describe('offline progress', () => {
  it('matches live 60fps ticking within 1%', () => {
    const live = midGameState(9);
    const off = cloneState(live);
    for (let i = 0; i < 3600 * 60; i++) step(live, 1 / 60);
    const summary = simulateOffline(off, 3600, derive(off).loss);
    const rel = (a: number, b: number) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-9);
    expect(rel(N.toNumber(off.tokens), N.toNumber(live.tokens))).toBeLessThan(0.01);
    expect(rel(N.toNumber(off.money), N.toNumber(live.money))).toBeLessThan(0.01);
    expect(off.caps).toBe(live.caps);
    expect(summary.seconds).toBe(3600);
    expect(N.toNumber(summary.tokens)).toBeGreaterThan(0);
  });

  it('caps offline time at 8 hours', () => {
    const s = midGameState(2);
    const summary = simulateOffline(s, 48 * 3600, derive(s).loss);
    expect(summary.seconds).toBe(K.offlineCapSeconds);
    expect(summary.awaySeconds).toBe(48 * 3600);
  });

  it('trains nothing offline without the scheduler, but still earns', () => {
    const s = initialState(1);
    s.caps = 1;
    s.servingShare = 0.5;
    const t0 = N.toNumber(s.tokens);
    const m0 = N.toNumber(s.money);
    simulateOffline(s, 600, derive(s).loss);
    expect(N.toNumber(s.tokens)).toBe(t0);
    expect(N.toNumber(s.money)).toBeGreaterThan(m0);
  });
});

describe('determinism', () => {
  it('same seed and inputs give identical states (elephant flows included)', () => {
    const a = midGameState(11);
    const b = midGameState(11);
    for (let i = 0; i < 2000; i++) {
      step(a, 0.5);
      step(b, 0.5);
    }
    expect(a.stats.elephantsExpired + (a.elephant ? 1 : 0)).toBeGreaterThan(0);
    expect(a).toEqual(b);
  });

  it('tick() is pure: it does not mutate its input', () => {
    const s = midGameState(4);
    const before = cloneState(s);
    const next = tick(s, 5);
    expect(s).toEqual(before);
    expect(next.time).toBeCloseTo(s.time + 5, 9);
  });
});

describe('manual training and prestige', () => {
  it('a manual step trains clickSeconds of throughput', () => {
    const s = initialState(1);
    const thr = N.toNumber(derive(s).throughput);
    trainStep(s);
    expect(N.toNumber(s.tokens)).toBeCloseTo(thr * K.clickSeconds, 9);
  });

  it('prestige resets the run but keeps multiplier, reveals and the next link tier', () => {
    const s = midGameState(8);
    s.tokens = N.of(1e9);
    s.lifetimeTokens = N.of(1e9);
    s.caps = 6;
    s.revealed['gpu'] = true;
    expect(canPrestige(s)).toBe(true);
    const p = prestige(s);
    expect(p.prestige.generation).toBe(2);
    expect(p.prestige.multiplier).toBeGreaterThan(1);
    expect(p.prestige.maxLinkTier).toBe(s.prestige.maxLinkTier + 1);
    expect(N.toNumber(p.tokens)).toBe(0);
    expect(level(p, 'gpu')).toBe(1);
    expect(p.fabric.stage).toBe(0);
    expect(p.caps).toBe(0);
    expect(p.revealed['gpu']).toBe(true);
    expect(level(p, 'scheduler')).toBe(1);
    expect(N.toNumber(p.lifetimeTokens)).toBe(1e9);
  });

  it('prestige is refused before the Reasoning capability', () => {
    const s = midGameState(8);
    s.caps = 5;
    expect(canPrestige(s)).toBe(false);
    expect(prestige(s)).toBe(s);
  });

  it('GPUs need free ports', () => {
    const s = initialState(1);
    s.money = N.of(1e9);
    expect(buy(s, 'gpu', 10)).toBe(K.ports[0].start - 1);
    expect(level(s, 'gpu')).toBe(s.fabric.ports);
  });
});
