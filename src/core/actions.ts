/**
 * Player actions. Each mutates the given state in place and is deterministic
 * (no DOM, no wall clock, randomness only from the state's own PRNG).
 */
import { K } from './constants';
import { derive, healthy } from './derive';
import { CAPABILITIES } from './defs/capabilities';
import { designFx, designOffers, DESIGN_BY_ID, maxOpticsTier } from './defs/designs';
import { gateCapability, gateCaps, maxLinkTier, startAccel, startLinkTier } from './defs/generations';
import { checkSeconds, incidentPool, incidentsPossible, INCIDENT_BY_ID, wrongFixSeconds, type CheckId, type IncidentKind } from './defs/incidents';
import { researchBlocker, researched, RESEARCH_BY_ID } from './defs/research';
import { PURCHASE_EFFECTS, UPGRADE_BY_ID, UPGRADES, type UpgradeDef } from './defs/upgrades';
import { cutsPossible, gpuUnit } from './defs/scale';
import { emit, type EventSink } from './events';
import { geoCostBulk, geoMaxAffordable, lossAt, tokensForLoss } from './formulas';
import type { Num } from './num';
import { N } from './num';
import { nextRandom } from './rng';
import type { GameState } from './state';
import { cloneState, initialState, level } from './state';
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
  const mult = def.costMult?.(s) ?? 1;
  let n = geoMaxAffordable(g.base, g.growth, g.index(s), N.mul(s.money, 1 / mult));
  if (id === 'gpu') n = Math.min(n, Math.floor((s.fabric.ports - level(s, 'gpu')) / gpuUnit(s)));
  else n = Math.min(n, def.max(s) - level(s, id));
  return Math.max(0, n);
}

export function bulkCost(s: GameState, id: string, count: number): Num {
  const def = UPGRADE_BY_ID[id];
  if (def.kind === 'tier' || !def.geo) return def.cost(s);
  return N.mul(geoCostBulk(def.geo.base, def.geo.growth, def.geo.index(s), count), def.costMult?.(s) ?? 1);
}

/** Buy up to `count` of an upgrade. Returns how many were bought. */
export function buy(s: GameState, id: string, count = 1, events?: EventSink): number {
  let bought = 0;
  let name: string | undefined;
  for (let i = 0; i < count; i++) {
    if (!canBuy(s, id)) break;
    const def = UPGRADE_BY_ID[id];
    // A tier's name describes the next step, so read it before buying.
    if (def.kind === 'tier') name = def.name(s);
    const cost = def.cost(s);
    s.money = N.sub(s.money, cost);
    // A GPU purchase is a lot of gpuUnit GPUs; everything else counts purchases.
    s.levels[id] = level(s, id) + (id === 'gpu' ? gpuUnit(s) : 1);
    PURCHASE_EFFECTS[id]?.(s);
    const stageBefore = s.fabric.stage;
    def.onBuy?.(s);
    if (s.fabric.stage !== stageBefore) {
      emit(events, { type: 'stage', stage: s.fabric.stage });
      scheduleElephant(s, true);
      scheduleFailure(s, true);
      // New switches, new faults: whatever was wrong went out with the old fabric.
      s.incident = null;
      scheduleIncident(s, true);
    }
    bought++;
  }
  if (bought > 0) {
    s.stats.purchases += bought;
    emit(events, { type: 'purchase', id, count: bought, name });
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

/**
 * "Fit training to fabric": the serving share that trains as many GPUs as the
 * fabric carries at its congestion optimum. Every switching layer is checked
 * with the sim's own load model, so an upper layer that runs hotter than the
 * leaves sets the answer. Null when the fabric is not the bottleneck.
 */
export function fitServingShare(s: GameState, lo = 0.05, hi = 0.95): number | null {
  s = healthy(s);
  const d = derive(s);
  if (s.caps < 1 || d.gpus <= 0 || d.bottleneck !== 'fabric') return null;
  const load = (x: number) => derive({ ...s, servingShare: x }).uFabric;
  const target = d.uOpt;
  const atLo = load(lo);
  const atHi = load(hi);
  // Serving loads the fabric at least as much as training: train with everything.
  if (atLo <= atHi || atLo <= target) return lo;
  // Not even mostly serving gets it down: serve as much as the split allows.
  if (atHi > target) return hi;
  // Load falls as serving rises: find the smallest share that meets the target.
  let a = lo;
  let b = hi;
  for (let i = 0; i < 40; i++) {
    const m = (a + b) / 2;
    if (load(m) > target) a = m;
    else b = m;
  }
  return b;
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

/** Whether planes can go dark: co-packaged optics lasers, or cable cuts at continent scale. */
export function failuresPossible(s: GameState): boolean {
  return s.fabric.stage >= 1 && (!!designFx(s).failures || cutsPossible(s));
}

/** When the next laser failure or cable cut takes a plane dark. */
export function scheduleFailure(s: GameState, first: boolean): void {
  if (!failuresPossible(s)) {
    s.nextFailureAt = -1;
    return;
  }
  const F = K.failure;
  s.nextFailureAt = s.time + (first ? F.firstDelay : F.minGap + nextRandom(s) * F.gapJitter);
}

/** Swap the failed spine / fabric module now. */
export function replaceSwitch(s: GameState, events?: EventSink, manual = true): boolean {
  if (!s.failure) return false;
  s.failure = null;
  emit(events, { type: 'switchReplaced', manual });
  scheduleFailure(s, false);
  return true;
}

// ---------------- Incidents ----------------

export function scheduleIncident(s: GameState, first: boolean): void {
  if (!incidentsPossible(s)) {
    s.nextIncidentAt = -1;
    return;
  }
  const I = K.incident;
  s.nextIncidentAt = s.time + (first ? I.firstDelay : I.minGap + nextRandom(s) * I.gapJitter);
}

/** Start reading one set of counters. One check at a time, and none while the crew is busy. */
export function startCheck(s: GameState, id: CheckId): boolean {
  const inc = s.incident;
  if (!inc || inc.checking || inc.busy > 0 || inc.checks.includes(id)) return false;
  inc.checking = { id, left: checkSeconds(s, id) };
  return true;
}

/**
 * Try a fix. The right one ends the incident and pays a bounty that shrinks
 * with every wrong guess; a wrong one ties up the crew. The first time a kind
 * is diagnosed on the first try pays a research point.
 */
export function applyFix(s: GameState, kind: IncidentKind, events?: EventSink): boolean {
  const inc = s.incident;
  if (!inc || inc.busy > 0 || inc.wrong.includes(kind) || !incidentPool(s).some((i) => i.id === kind)) return false;
  if (kind !== inc.kind) {
    inc.wrong.push(kind);
    inc.busy = wrongFixSeconds(s);
    inc.checking = null;
    emit(events, { type: 'incidentWrong', fix: kind });
    return false;
  }
  const B = K.incident.bountySeconds;
  const seconds = B[Math.min(inc.wrong.length, B.length - 1)];
  const bounty = N.mul(derive(healthy(s)).income, seconds);
  s.money = N.add(s.money, bounty);
  let research = 0;
  s.stats.incidentsFixed++;
  if (inc.wrong.length === 0) {
    const seen = s.prestige.diagnosed[kind] ?? 0;
    if (seen === 0) research = 1;
    s.prestige.diagnosed = { ...s.prestige.diagnosed, [kind]: seen + 1 };
    s.prestige.research.points += research;
    if (researched(s, 'postmortems')) s.boost = K.research.postmortem.seconds;
  }
  endIncident(s);
  emit(events, { type: 'incidentOver', kind, by: 'player', bounty: N.toNumber(bounty), research });
  return true;
}

export function endIncident(s: GameState): void {
  if (!s.incident) return;
  s.lastIncident = INCIDENT_BY_ID[s.incident.kind].id;
  s.incident = null;
  scheduleIncident(s, false);
}

// ---------------- Research ----------------

export function buyResearch(s: GameState, id: string, events?: EventSink): boolean {
  if (researchBlocker(s, id) !== null) return false;
  s.prestige.research.points -= RESEARCH_BY_ID[id].cost;
  s.prestige.research.owned = { ...s.prestige.research.owned, [id]: true };
  applyHeadStart(s);
  emit(events, { type: 'research', id });
  return true;
}

/** Research that sets how a build starts. Applied at each refresh, and to the build it is bought in. */
function applyHeadStart(s: GameState): void {
  if (researched(s, 'warmStart')) s.tokens = N.max(s.tokens, tokensForLoss(CAPABILITIES[K.research.warmCaps - 1].threshold));
  if (researched(s, 'preplumbed'))
    s.levels.optics = Math.max(level(s, 'optics'), Math.min(maxOpticsTier(s), startLinkTier(s.prestige.generation) + 1));
}

/** Tokens at each overtraining mark of this generation. */
export function overtrainMarks(s: GameState): number[] {
  const gate = N.toNumber(tokensForLoss(gateCapability(s.prestige.generation).threshold));
  return K.research.overtrainAt.map((m) => gate * m);
}

/** Research points a refresh would pay right now. */
export function researchGain(s: GameState): number {
  if (!canPrestige(s)) return 0;
  const t = N.toNumber(s.tokens);
  return K.research.perRefresh + overtrainMarks(s).filter((m) => t >= m).length;
}

/** One-time upgrades owned at the last refresh that this build hasn't bought back yet. */
export function rebuildPending(s: GameState): string[] {
  return Object.keys(s.prestige.blueprint).filter((id) => UPGRADE_BY_ID[id] && level(s, id) < s.prestige.blueprint[id]);
}

/** What "Rebuild" would buy right now: affordable together, cheapest first. */
export function rebuildPlan(s: GameState): { ids: string[]; cost: number } {
  const t = cloneState(s);
  const ids: string[] = [];
  let cost = 0;
  for (let guard = 0; guard < 100; guard++) {
    const next = rebuildPending(t)
      .filter((id) => canBuy(t, id))
      .sort((a, b) => N.toNumber(UPGRADE_BY_ID[a].cost(t)) - N.toNumber(UPGRADE_BY_ID[b].cost(t)))[0];
    if (!next) break;
    cost += N.toNumber(UPGRADE_BY_ID[next].cost(t));
    buy(t, next);
    ids.push(next);
  }
  return { ids, cost };
}

/** Buy back last generation's one-time upgrades, cheapest first, as money allows. */
export function rebuild(s: GameState, events?: EventSink): number {
  const { ids } = rebuildPlan(s);
  let n = 0;
  for (const id of ids) n += buy(s, id, 1, events);
  if (n > 0) emit(events, { type: 'rebuild', count: n });
  return n;
}

export function setToggle(s: GameState, key: keyof GameState['toggles'], on: boolean): void {
  s.toggles[key] = on;
}

// ---------------- Prestige ----------------

export function canPrestige(s: GameState): boolean {
  return s.caps >= gateCaps(s.prestige.generation);
}

/** Algorithmic-efficiency factor this refresh adds (×, before compounding). */
export function refreshGainFactor(s: GameState): number {
  const gate = gateCaps(s.prestige.generation);
  const past = Math.max(0, s.caps - gate);
  return K.prestige.algoGain * Math.pow(K.prestige.pastGate, past) * frontierBonus(s);
}

/**
 * Capability refresh bonuses count only at or past this generation's gate: once, on the
 * refresh where the capability is new frontier. Later generations pass it on the way
 * and would otherwise compound it every refresh.
 */
export function frontierBonus(s: GameState): number {
  let f = 1;
  for (let i = gateCaps(s.prestige.generation) - 1; i < s.caps && i < CAPABILITIES.length; i++)
    f *= CAPABILITIES[i].refreshBonus ?? 1;
  return f;
}

/** Algorithmic efficiency the next generation starts with. */
export function prestigeGain(s: GameState): number {
  return s.prestige.multiplier * refreshGainFactor(s);
}

/**
 * Training throughput of today's cluster re-cabled at the next switch ASIC's
 * top port speed, relative to now (algorithmic gain excluded): how much the
 * network is holding this build back.
 */
export function refreshHardwareGain(s: GameState): number {
  const before = derive(healthy(s));
  const t = cloneState(s);
  t.incident = null;
  t.prestige.generation += 1;
  t.levels.optics = maxLinkTier(t.prestige.generation);
  const after = derive(t);
  const b = N.toNumber(before.throughput);
  return b > 0 ? N.toNumber(after.throughput) / b : 1;
}

/** Upgrades whose levels "Rebuild" restores: one-time tiers, not the generation's hardware. */
const BLUEPRINT_SKIP = new Set(['optics', 'accel', 'scheduler']);

/**
 * Next switch ASIC: reset the build, carry algorithmic efficiency, unlock the
 * next port speed and accelerator. `designId` picks one of the offered designs
 * (default: the first offer).
 */
export function prestige(s: GameState, events?: EventSink, designId?: string | null): GameState {
  if (!canPrestige(s)) return s;
  const offers = designOffers(s);
  // null: the reference design (no twist), used by the balance sim.
  const design = designId === null ? null : designId && DESIGN_BY_ID[designId] ? designId : (offers[0]?.id ?? null);
  const mult = prestigeGain(s);
  const points = researchGain(s);
  const gen = s.prestige.generation + 1;
  const fresh = initialState(s.rng);
  fresh.totalTime = s.totalTime;
  fresh.rng = s.rng;
  fresh.lifetimeTokens = s.lifetimeTokens;
  const blueprint: Record<string, number> = {};
  for (const u of UPGRADES) if (u.kind === 'tier' && !BLUEPRINT_SKIP.has(u.id) && level(s, u.id) > 0) blueprint[u.id] = level(s, u.id);
  fresh.prestige = {
    generation: gen,
    multiplier: mult,
    history: [
      ...s.prestige.history,
      {
        gen: s.prestige.generation,
        design: s.prestige.design,
        time: s.time,
        caps: s.caps,
        loss: lossAt(s.tokens),
        gainedMult: mult,
      },
    ],
    design,
    seed: s.prestige.seed,
    blueprint,
    research: { points: s.prestige.research.points + points, owned: s.prestige.research.owned },
    diagnosed: s.prestige.diagnosed,
  };
  fresh.lastIncident = s.lastIncident;
  fresh.levels.optics = startLinkTier(gen);
  fresh.levels.accel = startAccel(gen);
  applyHeadStart(fresh);
  fresh.revealed = s.revealed;
  fresh.toggles = s.toggles;
  fresh.stats = { ...s.stats, bestTokens: N.max(s.stats.bestTokens, s.tokens) };
  // The scheduler is burned into firmware: later generations start automated.
  fresh.levels.scheduler = 1;
  emit(events, { type: 'prestige', generation: gen, multiplier: mult, design });
  return fresh;
}
