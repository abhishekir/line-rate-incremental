import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES,
  derive,
  gateCaps,
  initialState,
  K,
  linkLabel,
  maxAccel,
  maxLinkTier,
  N,
  startAccel,
  startLinkTier,
  UPGRADE_BY_ID,
} from '../src/core';
import { midGameState } from './helpers';

describe('capability tree', () => {
  it('has unique ids and strictly falling thresholds above L∞', () => {
    expect(new Set(CAPABILITIES.map((c) => c.id)).size).toBe(CAPABILITIES.length);
    for (let i = 1; i < CAPABILITIES.length; i++) expect(CAPABILITIES[i].threshold).toBeLessThan(CAPABILITIES[i - 1].threshold);
    expect(CAPABILITIES[CAPABILITIES.length - 1].threshold).toBeGreaterThan(K.loss.Linf);
  });

  it('moves the refresh gate one capability per generation until the tree ends', () => {
    const lastMoving = CAPABILITIES.length - K.prestige.firstGate + 1;
    expect(lastMoving).toBeGreaterThanOrEqual(19);
    for (let g = 2; g <= lastMoving; g++) expect(gateCaps(g)).toBe(gateCaps(g - 1) + 1);
    expect(gateCaps(lastMoving)).toBe(CAPABILITIES.length);
    expect(gateCaps(lastMoving + 5)).toBe(CAPABILITIES.length);
  });
});

describe('late generations', () => {
  it('every generation up to 40 has a faster switch and a new accelerator, all priced', () => {
    for (let g = 2; g <= 40; g++) {
      expect(K.linkSpeeds[maxLinkTier(g)]).toBe(2 * K.linkSpeeds[maxLinkTier(g - 1)]);
      expect(maxAccel(g)).toBe(maxAccel(g - 1) + 1);
      for (let t = startLinkTier(g); t < maxLinkTier(g); t++) expect(Number.isFinite(K.opticsPerLink[t])).toBe(true);
      for (let a = startAccel(g); a < maxAccel(g); a++) expect(Number.isFinite(K.prestige.accelPerGpu[a])).toBe(true);
    }
    expect(linkLabel(1638400)).toBe('1.6P');
  });

  it('derives finite numbers deep into the game', () => {
    const s = midGameState(5);
    s.prestige.generation = 30;
    s.prestige.multiplier = 1e20;
    s.levels.optics = maxLinkTier(30) - 1;
    s.levels.accel = maxAccel(30);
    s.caps = CAPABILITIES.length;
    s.tokens = N.of(1e24);
    const d = derive(s) as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(d)) if (typeof v === 'number') expect(Number.isFinite(v), k).toBe(true);
    for (const id of ['optics', 'accel']) expect(Number.isFinite(N.toNumber(UPGRADE_BY_ID[id].cost(s)))).toBe(true);
    expect(initialState(1).prestige.generation).toBe(1);
  });
});
