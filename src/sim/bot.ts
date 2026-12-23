/**
 * Greedy bot used for balance tuning. It plays like an attentive human:
 * clicks a few times per second until the scheduler exists, buys whatever
 * gives the best log-improvement of sqrt(tokens/s × $/s) per dollar, re-tunes
 * the serving split, rebalances when skew builds up, and fights elephants.
 */
import {
  applyFix,
  buyResearch,
  CAPABILITIES,
  healthy,
  researchBlocker,
  researched,
  researchGain,
  startCheck,
  K,
  N,
  UPGRADES,
  UPGRADE_BY_ID,
  buy,
  buyBlocker,
  canPrestige,
  canRebalance,
  gateCaps,
  generationName,
  designFx,
  designOf,
  replaceSwitch,
  layerItem,
  maxStage,
  portItem,
  STAGES,
  UPPER_LAYERS,
  tierLabel,
  refreshHardwareGain,
  cloneState,
  derive,
  initialState,
  isRevealed,
  level,
  prestige,
  prestigeGain,
  rebalance,
  setServingShare,
  step,
  trainStep,
  type GameEvent,
  type GameState,
} from '../core';

export interface BotConfig {
  clicksPerSec: number;
  /** Rebalance when skew exceeds this (active player). */
  rebalanceSkew: number;
  /** Seconds between decisions. */
  decisionEvery: number;
  /** Weight of tokens vs money in the objective. */
  tokenWeight: number;
  /** Refresh this many seconds after it unlocks unless the next capability lands first. */
  prestigeWait: number;
  /** Only consider upgrades the UI would show. */
  respectReveal: boolean;
  /**
   * Naive player model: never touches the serving split, never rebalances,
   * and buys the cheapest visible thing it can afford (GPUs included, even
   * when the fabric is saturated). Measures how much optimization matters.
   */
  naive: boolean;
  /** Tape out this ASIC design at every refresh (default: the first one offered). */
  design?: string;
  /** Seconds before an active player notices a dark spine and replaces it. */
  replaceAfter: number;
  /**
   * Seconds from the start of an incident to the right fix (one check on the
   * way). Infinity: leave them all to on-call.
   */
  diagnoseAfter: number;
  /** Stay past the gate until the refresh pays this many research points (0: use prestigeWait). A list gives one per generation; the last repeats. */
  holdFor: number | number[];
  /** Research to buy, in this order, as points come in. */
  research: string[];
}

/** Roughly by how much each point speeds a build up (measured one node at a time). */
export const RESEARCH_ORDER = [
  'warmStart', 'preplumbed', 'routing', 'curation', 'speculative', 'synthetic', 'cabling', 'errorFeedback', 'distilled', 'runbooks', 'oncall', 'postmortems',
];

export const DEFAULT_BOT: BotConfig = {
  clicksPerSec: 4,
  rebalanceSkew: 0.4,
  decisionEvery: 1,
  tokenWeight: 0.5,
  prestigeWait: 300,
  respectReveal: true,
  naive: false,
  replaceAfter: 10,
  diagnoseAfter: 15,
  holdFor: 0,
  research: RESEARCH_ORDER,
};

export interface TimelineEntry {
  t: number; // seconds since run start
  run: number;
  what: string;
}

export interface Snapshot {
  t: number;
  run: number;
  tokens: number;
  loss: number;
  money: number;
  income: number;
  tokRate: number;
  gpus: number;
  util: number;
  u: number;
  share: number;
  stage: number;
  /** Users' demand / serving capacity (>1: demand unmet). */
  demandRatio: number;
  uPort: number;
  uFabric: number;
  caps: number;
  /** Share of the whole cluster needed to serve all demand at the daily mean, without launch hype (uncapped). */
  needAll: number;
}

export interface BotResult {
  timeline: TimelineEntry[];
  snapshots: Snapshot[];
  /** Longest stretch without a purchase, per run: [seconds, ending at t]. */
  maxGap: { run: number; gap: number; at: number }[];
  runs: {
    run: number;
    duration: number;
    prestigeMult: number;
    /** Research points the refresh paid. */
    points: number;
    /** ASIC design this generation ran on. */
    design: string | null;
    /** End of run: what bound training, and what the next refresh is. */
    end?: { util: number; uPort: number; uFabric: number; knee: number; next: string; hwGain: number; gpus: number };
  }[];
  /** Money spent per upgrade id, per run. */
  spend: Record<number, Record<string, { count: number; money: number }>>;
  finalState: GameState;
}

const AUTOMATION = new Set(['scheduler', 'autoRebalance', 'opsAgent', 'admission', 'autoscaler']);

function tokenRate(s: GameState, cfg: BotConfig): number {
  // An incident is over in seconds: value purchases on the healthy cluster.
  const d = derive(healthy(s));
  const thr = N.toNumber(d.throughput);
  return level(s, 'scheduler') > 0 ? thr : thr * cfg.clicksPerSec * K.clickSeconds;
}

function score(s: GameState, cfg: BotConfig): number {
  const tr = Math.max(1e-9, tokenRate(s, cfg));
  const inc = Math.max(1e-9, N.toNumber(derive(healthy(s)).income));
  return cfg.tokenWeight * Math.log(tr) + (1 - cfg.tokenWeight) * Math.log(inc);
}

/** Pick the serving share that maximizes the objective (coarse grid + refine). */
export function bestShare(s: GameState, cfg: BotConfig): number {
  if (s.caps < 1) return 0;
  const orig = s.servingShare;
  let best = orig;
  let bestScore = -Infinity;
  const tryShare = (x: number) => {
    s.servingShare = x;
    const sc = score(s, cfg);
    if (sc > bestScore) {
      bestScore = sc;
      best = x;
    }
  };
  for (let x = 0.05; x <= 0.951; x += 0.05) tryShare(x);
  const c = best;
  for (let x = c - 0.04; x <= c + 0.041; x += 0.01) if (x > 0 && x < 1) tryShare(x);
  s.servingShare = orig;
  return best;
}

function scoreWithBestShare(s: GameState, cfg: BotConfig): number {
  const t = cloneState(s);
  setServingShare(t, bestShare(t, cfg));
  return score(t, cfg);
}

interface Candidate {
  ids: string[];
  cost: number;
  value: number;
}

function evalBundle(s: GameState, ids: string[], base: number, cfg: BotConfig): Candidate | null {
  const t = cloneState(s);
  t.money = N.of(1e300);
  let cost = 0;
  for (const id of ids) {
    const c = N.toNumber(UPGRADE_BY_ID[id].cost(t));
    if (buy(t, id) !== 1) return null;
    cost += c;
  }
  const v = scoreWithBestShare(t, cfg) - base;
  return { ids, cost, value: v };
}

/** The fix the UI's bottleneck note names, so a player sees it before it is half affordable. */
function namedFix(s: GameState): string | null {
  const d = derive(healthy(s));
  if (d.nTrain <= 0 || d.bottleneck === 'compute') return null;
  if (d.bottleneck === 'ports') return 'optics';
  return layerItem(s, d.hotLevel);
}

function visible(s: GameState, id: string, cfg: BotConfig): boolean {
  const def = UPGRADE_BY_ID[id];
  if (!def.unlocked(s)) return false;
  return !cfg.respectReveal || isRevealed(s, id) || N.gte(N.mul(s.money, 2), def.cost(s)) || namedFix(s) === id;
}

export function candidates(s: GameState, cfg: BotConfig): Candidate[] {
  const base = scoreWithBestShare(s, cfg);
  const out: Candidate[] = [];
  const portId = portItem(s.fabric.stage);
  const canClimb = UPGRADE_BY_ID.topology.unlocked(s) && level(s, 'topology') < maxStage(s.prestige.generation);
  for (const def of UPGRADES) {
    const id = def.id;
    if (!visible(s, id, cfg)) continue;
    const blk = buyBlocker(s, id);
    if (blk && blk !== 'Not enough money') {
      if (id === 'gpu' && blk === 'No free switch port') {
        // Value a port by the GPU it lets us add.
        if (buyBlocker(s, portId) === null || buyBlocker(s, portId) === 'Not enough money') {
          const c = evalBundle(s, [portId, 'gpu'], base, cfg);
          if (c) out.push(c);
        } else if (canClimb) {
          const c = evalBundle(s, ['topology', 'gpu'], base, cfg);
          if (c) out.push({ ...c, value: Math.max(c.value, 1e-6) });
        }
      }
      continue;
    }
    // Past leaf-spine, the next stage makes GPUs ship ×10 per lot: always worth climbing.
    if (AUTOMATION.has(id) || (id === 'topology' && s.fabric.stage >= 2)) {
      out.push({ ids: [id], cost: N.toNumber(def.cost(s)), value: Infinity });
      continue;
    }
    if (id === portId || id === 'topology') continue; // valued via GPU bundles
    const c = evalBundle(s, [id], base, cfg);
    if (c && c.value > 1e-9) out.push(c);
  }
  // Compute upgrades can hurt until the network catches up, and network upgrades
  // do nothing until it is the bottleneck: value the pairs a player would see.
  const relief = [
    'optics',
    'comm',
    'fabricModule',
    'spine',
    'buffers',
    'ecn',
    'hashing',
    ...UPPER_LAYERS.map((l) => l.item),
    'hierAllreduce',
    'ocs',
    'localSgd',
    'diversePaths',
    'laserRelay',
  ];
  const compute = ['precision', 'kernels', 'accel'];
  for (const a of relief) {
    for (const b of compute) {
      if (!visible(s, a, cfg) || !visible(s, b, cfg)) continue;
      const ba = buyBlocker(s, a);
      const bb = buyBlocker(s, b);
      if ((ba && ba !== 'Not enough money') || (bb && bb !== 'Not enough money')) continue;
      const c = evalBundle(s, [a, b], base, cfg);
      if (c && c.value > 1e-9) out.push(c);
    }
  }
  // A new pod / building lights a layer that had no traffic: value planes with the GPUs they make room for.
  if (buyBlocker(s, 'gpu') === null || buyBlocker(s, 'gpu') === 'Not enough money') {
    for (const ly of UPPER_LAYERS) {
      if (!visible(s, ly.item, cfg)) continue;
      const blk = buyBlocker(s, ly.item);
      if (blk && blk !== 'Not enough money') continue;
      for (let k = 1; k <= 3; k++) {
        const c = evalBundle(s, [...Array(k).fill(ly.item), 'gpu'], base, cfg);
        if (c && c.value > 1e-9) out.push(c);
      }
    }
  }
  // Topology is also worth it when ports are nearly exhausted for the stage.
  if (canClimb && s.fabric.stage < 2 && level(s, portId) >= UPGRADE_BY_ID[portId].max(s)) {
    const c = evalBundle(s, ['topology', 'gpu'], base, cfg);
    if (c) out.push({ ...c, value: Math.max(c.value, 1e-6) });
  }
  return out;
}

/** One decision: retune the split, then buy greedily. Returns purchases made. */
export function decide(
  s: GameState,
  cfg: BotConfig,
  events: GameEvent[],
  spendSink?: Record<string, { count: number; money: number }>,
): number {
  if (cfg.naive) return decideNaive(s, cfg, events, spendSink);
  setServingShare(s, bestShare(s, cfg));
  let bought = 0;
  for (let guard = 0; guard < 200; guard++) {
    const cands = candidates(s, cfg);
    if (cands.length === 0) break;
    const income = Math.max(1e-9, N.toNumber(derive(s).income));
    const money = N.toNumber(s.money);
    // Rank by value per dollar; automation first.
    cands.sort((a, b) => b.value / b.cost - a.value / a.cost);
    const top = cands[0];
    const wait = (top.cost - money) / income;
    // A player saves longer for the fix the bottleneck note names.
    // Saving for the next fabric stage is worth a few minutes: it makes GPUs ship ×10 per lot.
    const patience = top.ids.includes('topology') && s.fabric.stage >= 2 ? 90 : top.ids.includes(namedFix(s) ?? '') ? 110 : 60;
    let pick: Candidate | undefined;
    if (top.cost <= money) pick = top;
    else if (wait > patience) {
      // Too far off; take the best thing we can afford now instead of idling.
      pick = cands.find((c) => c.cost <= money && c.value !== Infinity);
    }
    if (!pick) break;
    let ok = true;
    for (const id of pick.ids) {
      const c = N.toNumber(UPGRADE_BY_ID[id].cost(s));
      if (buy(s, id, 1, events) !== 1) ok = false;
      else if (spendSink) {
        const e = (spendSink[id] ??= { count: 0, money: 0 });
        e.count++;
        e.money += c;
      }
    }
    if (!ok) break;
    bought++;
    setServingShare(s, bestShare(s, cfg));
  }
  return bought;
}

function decideNaive(
  s: GameState,
  cfg: BotConfig,
  events: GameEvent[],
  spendSink?: Record<string, { count: number; money: number }>,
): number {
  let bought = 0;
  for (let guard = 0; guard < 200; guard++) {
    const opts = UPGRADES.filter((u) => visible(s, u.id, cfg) && buyBlocker(s, u.id) === null).sort(
      (a, b) => N.toNumber(a.cost(s)) - N.toNumber(b.cost(s)),
    );
    const pick = opts[0];
    if (!pick) break;
    const c = N.toNumber(pick.cost(s));
    if (buy(s, pick.id, 1, events) !== 1) break;
    if (spendSink) {
      const e = (spendSink[pick.id] ??= { count: 0, money: 0 });
      e.count++;
      e.money += c;
    }
    bought++;
  }
  return bought;
}

export function runBot(opts: {
  seed?: number;
  runs?: number;
  maxSeconds?: number;
  cfg?: Partial<BotConfig>;
  snapshotEvery?: number;
  state?: GameState;
}): BotResult {
  const cfg = { ...DEFAULT_BOT, ...opts.cfg };
  const runsWanted = opts.runs ?? 1;
  const maxSeconds = opts.maxSeconds ?? 4 * 3600;
  const snapEvery = opts.snapshotEvery ?? 300;
  let s = opts.state ?? initialState(opts.seed ?? 1);
  const dt = 0.25;
  const timeline: TimelineEntry[] = [];
  const snapshots: Snapshot[] = [];
  const maxGap: BotResult['maxGap'] = [];
  const runs: BotResult['runs'] = [];
  const spend: BotResult['spend'] = {};
  let run = 1;
  let lastPurchase = 0;
  let worstGap = { gap: 0, at: 0 };
  let nextDecision = 0;
  let nextSnap = 0;
  let clickAcc = 0;
  let prestigeAt = -1;
  const seen = new Set<string>();
  const events: GameEvent[] = [];
  const log = (what: string) => timeline.push({ t: s.time, run, what });

  while (s.time < maxSeconds) {
    events.length = 0;
    // Manual clicking until the scheduler exists.
    if (level(s, 'scheduler') === 0) {
      clickAcc += cfg.clicksPerSec * dt;
      while (clickAcc >= 1) {
        trainStep(s, events);
        clickAcc -= 1;
      }
    }
    step(s, dt, events);

    if (s.time >= nextDecision) {
      nextDecision += cfg.decisionEvery;
      const n = decide(s, cfg, events, (spend[run] ??= {}));
      if (n > 0) {
        const gap = s.time - lastPurchase;
        if (gap > worstGap.gap) worstGap = { gap, at: s.time };
        lastPurchase = s.time;
      }
      // Active play: rebalance on skew or elephants.
      const autoOn = level(s, 'autoRebalance') > 0 && !designFx(s).noTelemetry;
      if (!cfg.naive && canRebalance(s) && ((!autoOn && s.fabric.skew > cfg.rebalanceSkew) || s.elephant)) {
        rebalance(s, events);
      }
      if (!cfg.naive && s.failure) {
        const full = (s.failure.level ?? 1) === 1 ? K.failure.duration : K.failure.cutDuration;
        if (full - s.failure.remaining >= cfg.replaceAfter) replaceSwitch(s, events);
      }
      if (!cfg.naive && s.incident && Number.isFinite(cfg.diagnoseAfter)) {
        startCheck(s, 'steps');
        if (s.incident.age >= cfg.diagnoseAfter) applyFix(s, s.incident.kind, events);
      }
      // Strictly in order: save up for the next node rather than skip ahead.
      for (const id of cfg.naive ? [] : cfg.research) {
        if (researched(s, id)) continue;
        if (researchBlocker(s, id) !== null) break;
        buyResearch(s, id, events);
      }
    }

    for (const e of events) {
      switch (e.type) {
        case 'capability':
          log(`capability ${e.index + 1}: ${CAPABILITIES[e.index].name} (L≤${CAPABILITIES[e.index].threshold})`);
          if (e.index + 1 >= gateCaps(s.prestige.generation) && prestigeAt < 0) prestigeAt = s.time + cfg.prestigeWait;
          break;
        case 'purchase': {
          const def = UPGRADE_BY_ID[e.id];
          if (def.kind === 'tier' && !seen.has(`${run}:${e.id}:${level(s, e.id)}`)) {
            seen.add(`${run}:${e.id}:${level(s, e.id)}`);
            const name = e.id === 'optics' ? `${tierLabel(level(s, 'optics'))} optics` : nameAtLevel(e.id, level(s, e.id) - 1);
            log(`buy ${name}`);
          }
          break;
        }
        case 'stage':
          log(`fabric stage → ${STAGES[e.stage].short} (${level(s, 'gpu')} GPUs)`);
          break;
        case 'elephantSpawn':
          if (!seen.has(`${run}:elephant`)) {
            seen.add(`${run}:elephant`);
            log('first elephant flow');
          }
          break;
        case 'research':
          log(`research: ${e.id}`);
          break;
        default:
          break;
      }
    }

    if (s.time >= nextSnap) {
      nextSnap += snapEvery;
      snapshots.push(snap(s, run));
    }

    const hold = Array.isArray(cfg.holdFor) ? cfg.holdFor[Math.min(runs.length, cfg.holdFor.length - 1)] : cfg.holdFor;
    const ready = hold > 0 ? researchGain(s) >= hold : s.caps > gateCaps(s.prestige.generation) || (prestigeAt >= 0 && s.time >= prestigeAt);
    if (canPrestige(s) && ready) {
      const gap = s.time - lastPurchase;
      if (gap > worstGap.gap) worstGap = { gap, at: s.time };
      maxGap.push({ run, ...worstGap });
      const mult = prestigeGain(s);
      const points = researchGain(s);
      const d = derive(healthy(s));
      const next = 'network';
      const hwGain = refreshHardwareGain(s);
      log(
        `REFRESH → gen ${s.prestige.generation + 1} ${generationName(s.prestige.generation + 1)}; ` +
          `algo ×${mult.toPrecision(3)}; end util ${(d.util * 100).toFixed(0)}% uPort ${d.uPort.toFixed(2)} uFab ${d.uFabric.toFixed(2)}; ` +
          `hardware gain at this cluster ×${hwGain.toFixed(2)}`,
      );
      snapshots.push(snap(s, run));
      runs.push({
        run,
        duration: s.time,
        prestigeMult: mult,
        points,
        design: s.prestige.design,
        end: { util: d.util, uPort: d.uPort, uFabric: d.uFabric, knee: d.knee, next, hwGain, gpus: d.gpus },
      });
      if (run >= runsWanted) break;
      s = prestige(s, events, cfg.design === 'reference' ? null : cfg.design);
      log(`tape-out: ${designOf(s)?.name ?? 'reference design'}`);
      run++;
      lastPurchase = 0;
      worstGap = { gap: 0, at: 0 };
      nextDecision = 0;
      nextSnap = 0;
      prestigeAt = -1;
    }
  }
  if (runs.length < run) {
    maxGap.push({ run, ...worstGap });
    runs.push({ run, duration: s.time, prestigeMult: NaN, points: 0, design: s.prestige.design });
  }
  return { timeline, snapshots, maxGap, runs, spend, finalState: s };
}

function nameAtLevel(id: string, lvl: number): string {
  const t = cloneState(initialState());
  t.levels[id] = lvl;
  if (id === 'topology') t.fabric.stage = 0;
  return UPGRADE_BY_ID[id].name(t);
}

function snap(s: GameState, run: number): Snapshot {
  const d = derive(s);
  return {
    t: s.time,
    run,
    tokens: N.toNumber(s.tokens),
    loss: d.loss,
    money: N.toNumber(s.money),
    income: N.toNumber(d.income),
    tokRate: N.toNumber(level(s, 'scheduler') > 0 ? d.throughput : N.mul(d.throughput, 0)),
    gpus: d.gpus,
    util: d.util,
    u: d.u,
    share: s.servingShare,
    stage: s.fabric.stage,
    demandRatio: N.toNumber(d.servingCapacity) > 0 ? N.toNumber(d.servingDemand) / N.toNumber(d.servingCapacity) : 0,
    uPort: d.uPort,
    uFabric: d.uFabric,
    caps: s.caps,
    needAll: d.servePerGpu > 0 && d.gpus > 0 ? N.toNumber(d.servingDemand) / (1 + s.hype) / d.dayFactor / (d.servePerGpu * d.gpus) : 0,
  };
}

