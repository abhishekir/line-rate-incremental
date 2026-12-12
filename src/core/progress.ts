import { K } from './constants';
import { CAPABILITIES } from './defs/capabilities';
import { UPGRADES } from './defs/upgrades';
import { emit, type EventSink } from './events';
import { lossAt } from './formulas';
import { N } from './num';
import type { GameState } from './state';
import { level } from './state';

/** Unlock every capability whose loss threshold has been reached. */
export function checkCapabilities(s: GameState, events?: EventSink): void {
  const L = lossAt(s.tokens);
  while (s.caps < CAPABILITIES.length && L <= CAPABILITIES[s.caps].threshold) {
    s.caps++;
    s.revealed[`cap:${CAPABILITIES[s.caps - 1].id}`] = true;
    emit(events, { type: 'capability', index: s.caps - 1 });
    // A launch: users pile in for a while.
    s.hype = Math.max(s.hype, K.serving.hype.boost);
    if (s.caps === 1 && s.servingShare === 0) s.servingShare = Math.min(K.defaultServingShare, s.servingMax);
  }
}

/** Reveal key for an upgrade at its current level. */
export function revealKey(s: GameState, id: string): string {
  const def = UPGRADES.find((u) => u.id === id)!;
  return def.kind === 'tier' ? `${id}:${level(s, id)}` : id;
}

/**
 * Upgrades stay hidden until unlocked and at least half affordable; once
 * revealed they stay visible (for that tier level).
 */
export function updateReveals(s: GameState, events?: EventSink): void {
  for (const def of UPGRADES) {
    if (!def.unlocked(s)) continue;
    if (def.kind === 'tier' && level(s, def.id) >= def.max(s)) continue;
    const key = revealKey(s, def.id);
    if (s.revealed[key]) continue;
    // The next fabric stage past leaf-spine is a milestone: show it as soon as it unlocks.
    if (N.gte(N.mul(s.money, 2), def.cost(s)) || (def.id === 'topology' && s.fabric.stage >= 2)) {
      s.revealed[key] = true;
      emit(events, { type: 'reveal', key });
    }
  }
}

export function isRevealed(s: GameState, id: string): boolean {
  return !!s.revealed[revealKey(s, id)];
}
