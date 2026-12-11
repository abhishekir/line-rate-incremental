/**
 * Player actions. Each mutates the given state in place and is deterministic
 * (no DOM, no wall clock, randomness only from the state's own PRNG).
 */
import { K } from './constants';
import { derive } from './derive';
import { PRESTIGE_CAP_INDEX, RESEARCH_CAP_INDEX } from './defs/capabilities';
import { PURCHASE_EFFECTS, UPGRADE_BY_ID, type UpgradeDef } from './defs/upgrades';
import { emit, type EventSink } from './events';
import { geoCostBulk, geoMaxAffordable, prestigeMultiplier } from './formulas';
import type { Num } from './num';
import { N } from './num';
import { nextRandom } from './rng';
import type { GameState } from './state';
import { initialState, level } from './state';
import { checkCapabilities } from './progress';

/** Manual "Run training step": one step's worth of training throughput. */
export function trainStep(s: GameState, events?: EventSink): Num {
  const d = derive(s);
  const gained = N.mul(d.throughput, K.clickSeconds);
  s.tokens = N.add(s.tokens, gained);
  s.lifetimeTokens = N.add(s.lifetimeTokens, gained);
  s.stats.clicks++;
  checkCapabilities(s, events);
  return gained;
}

export function remaining(s: GameState, def: UpgradeDef): number {
  return Math.max(0, def.max(s) - (def.id === 'gpu' ? 0 : level(s, def.id)));
}

/** Why a single purchase can't happen right now (null = can buy). */
export function buyBlocker(s: GameState, id: string): string | null {
  const def = UPGRADE_BY_ID[id];
  if (!def) return 'Unknown upgrade';
  if (!def.unlocked(s)) return 'Locked';
  if (def.kind === 'tier' && level(s, id) >= def.max(s)) return 'Maxed';
  if (def.kind === 'repeat' && def.id !== 'gpu' && level(s, id) >= def.max(s)) return 'Maxed';
  const b = def.blocked?.(s);
  if (b) return b;
  if (!N.gte(s.money, def.cost(s))) return 'Not enough money';
  return null;
}

export function canBuy(s: GameState, id: string): boolean {
  return buyBlocker(s, id) === null;
}

/** How many of a repeatable fit: limited by money, level cap, and free ports for GPUs. */
export function maxBuyable(s: GameState, id: string): number {
  const def = UPGRADE_BY_ID[id];
  if (!def || !def.unlocked(s)) return 0;
  if (def.kind === 'tier') return canBuy(s, id) ? 1 : 0;
  const g = def.geo!;
  let n = geoMaxAffordable(g.base, g.growth, g.index(s), s.money);
  if (id === 'gpu') n = Math.min(n, s.fabric.ports - level(s, 'gpu'));
  else n = Math.min(n, def.max(s) - level(s, id));
  return Math.max(0, n);
}

export function bulkCost(s: GameState, id: string, count: number): Num {
  const def = UPGRADE_BY_ID[id];
  if (def.kind === 'tier' || !def.geo) return def.cost(s);
  return geoCostBulk(def.geo.base, def.geo.growth, def.geo.index(s), count);
}

/** Buy up to `count` of an upgrade. Returns how many were bought. */
export function buy(s: GameState, id: string, count = 1, events?: EventSink): number {
  let bought = 0;
  for (let i = 0; i < count; i++) {
    if (!canBuy(s, id)) break;
    const def = UPGRADE_BY_ID[id];
    const cost = def.cost(s);
    s.money = N.sub(s.money, cost);
    s.levels[id] = level(s, id) + 1;
    PURCHASE_EFFECTS[id]?.(s);
    const stageBefore = s.fabric.stage;
    def.onBuy?.(s);
    if (s.fabric.stage !== stageBefore) {
      emit(events, { type: 'stage', stage: s.fabric.stage });
      scheduleElephant(s, true);
    }
    bought++;
  }
  if (bought > 0) {
    s.stats.purchases += bought;
    emit(events, { type: 'purchase', id, count: bought });
  }
  return bought;
}

export function buyMax(s: GameState, id: string, events?: EventSink): number {
  return buy(s, id, Math.max(1, maxBuyable(s, id)), events);
}

/** The split slider. With the autoscaler running it sets the serving budget. */
export function setServingShare(s: GameState, share: number): void {
  const x = Math.min(1, Math.max(0, share));
  s.servingShare = x;
  s.servingMax = x;
}

export function autoscalerActive(s: GameState): boolean {
  return level(s, 'autoscaler') > 0 && s.toggles.autoscaler;
}

export function canRebalance(s: GameState): boolean {
  return s.fabric.stage >= 1 && s.fabric.rebalanceCooldown <= 0;
}

/** Re-hash ECMP flows: resets skew and splits an active elephant flow. */
export function rebalance(s: GameState, events?: EventSink, auto = false): boolean {
  if (s.fabric.stage < 1) return false;
  if (!auto && s.fabric.rebalanceCooldown > 0) return false;
  s.fabric.skew = 0;
  s.fabric.hashSeed = (nextRandom(s) * 4294967296) >>> 0;
  if (!auto) s.fabric.rebalanceCooldown = K.rebalanceCooldown;
  s.stats.rebalances++;
  emit(events, { type: 'rebalance', auto });
  splitElephant(s, events);
  return true;
}

export function splitElephant(s: GameState, events?: EventSink): void {
  const e = s.elephant;
  if (!e) return;
  e.strength *= K.elephant.splitFactor;
  if (e.strength < K.elephant.killBelow) {
    const bounty = N.mul(derive(s).income, K.elephant.bountySeconds);
    s.elephant = null;
    s.money = N.add(s.money, bounty);
    s.stats.elephantsKilled++;
    emit(events, { type: 'elephantKilled', bounty: N.toNumber(bounty) });
    scheduleElephant(s, false);
  }
}

export function scheduleElephant(s: GameState, first: boolean): void {
  if (s.fabric.stage < 1) return;
  const E = K.elephant;
  s.nextElephantAt = s.time + (first ? E.firstDelay : E.minGap + nextRandom(s) * E.gapJitter);
}

export function setToggle(s: GameState, key: keyof GameState['toggles'], on: boolean): void {
  s.toggles[key] = on;
}

// ---------------- Prestige ----------------

export function canPrestige(s: GameState): boolean {
  return s.caps >= PRESTIGE_CAP_INDEX;
}

export function prestigeGain(s: GameState): number {
  const bonus = s.caps >= RESEARCH_CAP_INDEX ? K.prestige.researchBonus : 1;
  return Math.max(s.prestige.multiplier, prestigeMultiplier(s.lifetimeTokens, bonus));
}

/** "Next ASIC generation": reset the run, keep the multiplier and unlock the next link tier. */
export function prestige(s: GameState, events?: EventSink): GameState {
  if (!canPrestige(s)) return s;
  const mult = prestigeGain(s);
  const fresh = initialState(s.rng);
  fresh.totalTime = s.totalTime;
  fresh.rng = s.rng;
  fresh.lifetimeTokens = s.lifetimeTokens;
  fresh.prestige = {
    generation: s.prestige.generation + 1,
    multiplier: mult,
    maxLinkTier: Math.min(K.linkSpeeds.length - 1, s.prestige.maxLinkTier + 1),
  };
  fresh.revealed = s.revealed;
  fresh.toggles = s.toggles;
  fresh.stats = { ...s.stats, bestTokens: N.max(s.stats.bestTokens, s.tokens) };
  // The scheduler is burned into firmware: later generations start automated.
  fresh.levels.scheduler = 1;
  emit(events, { type: 'prestige', generation: fresh.prestige.generation, multiplier: mult });
  return fresh;
}
