import { describe, expect, it } from 'vitest';
import { autoscale, cloneState, derive, demandTierMult, K, N, stageCaps, timeOfDay, type GameState } from '../src/core';
import { midGameState } from './helpers';

/** Move the clock to an in-game hour (keeps every other field). */
function at(s: GameState, hour: number): GameState {
  const t = cloneState(s);
  const D = K.serving.day;
  t.totalTime = (((hour - D.startHour + 24) % 24) / 24) * D.period;
  return t;
}

function servingState(): GameState {
  const s = midGameState(5);
  s.caps = 4;
  s.hype = 0;
  s.levels.autoscaler = 1;
  s.toggles.autoscaler = true;
  return s;
}

describe('user demand', () => {
  it('follows the sun: ×1.5 at 14:00, ×0.5 at 02:00, play starts at 08:00', () => {
    const s = servingState();
    expect(timeOfDay(at(s, 14)).factor).toBeCloseTo(1.5, 6);
    expect(timeOfDay(at(s, 2)).factor).toBeCloseTo(0.5, 6);
    s.totalTime = 0;
    expect(timeOfDay(s).hour).toBeCloseTo(K.serving.day.startHour, 6);
    s.totalTime = K.serving.day.period;
    expect(timeOfDay(s).hour).toBeCloseTo(K.serving.day.startHour, 6);
    const peak = N.toNumber(derive(at(s, 14)).servingDemand);
    const night = N.toNumber(derive(at(s, 2)).servingDemand);
    expect(peak / night).toBeCloseTo(3, 6);
  });

  it('grows with intelligence: each capability that unlocks a bigger fabric brings more users', () => {
    expect(demandTierMult(stageCaps(3) - 1)).toBe(1);
    const mults = [3, 4, 5, 6, 7].map((st) => demandTierMult(stageCaps(st)));
    expect(mults).toEqual(K.scale.tierDemand.slice(1));
    for (let i = 1; i < mults.length; i++) expect(mults[i]).toBeGreaterThan(mults[i - 1]);
  });

  it('the autoscaler trains with the GPUs the night frees, within the budget', () => {
    const s = servingState();
    s.servingMax = 0.9;
    const peak = at(s, 14);
    const night = at(s, 2);
    autoscale(peak);
    autoscale(night);
    expect(night.servingShare).toBeLessThan(peak.servingShare);
    expect(peak.servingShare).toBeLessThanOrEqual(0.9);
    expect(N.toNumber(derive(night).servingDemand)).toBeLessThanOrEqual(N.toNumber(derive(night).servingCapacity) * 1.0001);
  });

  it('never rounds a tiny serving need down to zero', () => {
    const s = servingState();
    s.servingMax = 0.5;
    s.levels.gpu = 1e9; // a cluster far bigger than its users
    autoscale(s);
    expect(s.servingShare).toBeGreaterThan(0);
    expect(derive(s).servingUnmet).toBeLessThan(0.01);
  });
});
