import { K } from './constants';
import type { Num } from './num';
import { N } from './num';

/** Fabric stage: 0 ToR, 1 chassis, 2 leaf-spine, 3 pods, 4 campus, 5 region, 6 continent, 7 planet. */
export type Stage = number;

export interface ElephantFlow {
  /** Added to hash imbalance on the hot link while active. */
  strength: number;
  /** Seconds until it ends on its own (no bounty). */
  remaining: number;
  /** Which uplink it pins (visual only). */
  link: number;
}

/** A fault the player has to diagnose (defs/incidents.ts). */
export interface Incident {
  kind: 'optic' | 'straggler' | 'hash' | 'incast' | 'pfc';
  /** The GPU at fault, or the one whose switch has the fault. */
  gpu: number;
  /** Which spine / fabric module its uplink goes to. */
  plane: number;
  /** Fixes the numbers its checks read. */
  seed: number;
  /** Seconds since it started. */
  age: number;
  /** Seconds until on-call finds it. */
  remaining: number;
  /** The check running now. */
  checking: { id: string; left: number } | null;
  /** Seconds the crew is still tied up by a wrong fix. */
  busy: number;
  /** Checks done, in order. */
  checks: string[];
  /** Fixes tried that weren't it. */
  wrong: string[];
}

export interface GameState {
  /** Sim seconds elapsed in this run. */
  time: number;
  /** Sim seconds across all runs. */
  totalTime: number;
  rng: number;

  money: Num;
  /** Tokens trained in this run (drives loss). */
  tokens: Num;
  /** Tokens trained across all runs. */
  lifetimeTokens: Num;
  /** Share of GPUs serving users, 0..1. */
  servingShare: number;
  /** Serving budget: the most the autoscaler may move to serving. */
  servingMax: number;

  /** Upgrade levels by id (repeatables count purchases; tiers count levels). */
  levels: Record<string, number>;

  fabric: {
    stage: Stage;
    ports: number;
    /** Fabric modules (stage 1) or spines (stage ≥ 2): level-1 planes. */
    modules: number;
    /** Planes at the layers above the leaves: [super-spine, campus core, DCI, long-haul, subsea]. */
    upper: number[];
    /** 0..1: hash skew drifts up, reset by rebalancing. */
    skew: number;
    hashSeed: number;
    rebalanceCooldown: number;
    autoRebalanceTimer: number;
  };

  elephant: ElephantFlow | null;
  /** Sim time of the next elephant flow; -1 = not scheduled yet. */
  nextElephantAt: number;
  /** A failed spine / fabric module (co-packaged optics designs only). */
  failure: SwitchFailure | null;
  /** Sim time of the next switch failure; -1 = not scheduled yet. */
  nextFailureAt: number;
  elephantSplitTimer: number;
  /** The fault slowing training right now. */
  incident: Incident | null;
  /** Sim time of the next incident; -1 = not scheduled yet. */
  nextIncidentAt: number;
  /** Kind of the last incident: the next one is something else. */
  lastIncident: string | null;
  /** Seconds left of the training boost after a first-try diagnosis (research: blameless postmortems). */
  boost: number;

  /** Number of capabilities unlocked this run. */
  caps: number;
  /** Launch hype: extra serving demand (× (1 + hype)) after a capability, decaying. */
  hype: number;

  /** Player toggles for automation that can be switched off. */
  toggles: { opsAgent: boolean; admission: boolean; autoRebalance: boolean; autoscaler: boolean };
  opsTimer: number;
  autoscaleTimer: number;

  prestige: {
    /** Current generation, 1-based. Its hardware follows from it (see defs/generations). */
    generation: number;
    /** Algorithmic efficiency: every trained token counts this many times. Compounds per refresh. */
    multiplier: number;
    /** Finished generations, oldest first. */
    history: GenerationRecord[];
    /** This generation's switch-ASIC design (defs/designs); null = reference design. */
    design: string | null;
    /** Fixed per save: picks the designs on offer at each refresh. */
    seed: number;
    /** One-time upgrade levels at the last refresh, for "Rebuild". */
    blueprint: Record<string, number>;
    /** Permanent research (defs/research.ts): unspent points and nodes bought. */
    research: { points: number; owned: Record<string, true> };
    /** Incident kinds diagnosed right first time, and how often. */
    diagnosed: Record<string, number>;
  };

  /** UI discovery memory: ids of revealed panels/upgrades. Survives prestige. */
  revealed: Record<string, true>;

  /** Recent loss samples for the chart: [log10 tokens, loss]. */
  lossHistory: [number, number][];

  stats: {
    clicks: number;
    incidentsFixed: number;
    incidentsMissed: number;
    rebalances: number;
    elephantsKilled: number;
    elephantsExpired: number;
    purchases: number;
    bestTokens: Num;
  };
}

export interface SwitchFailure {
  /** Index of the failed plane at its level. */
  module: number;
  /** Switching level: 1 = spine / fabric module (laser failure); 5–6 = long-haul / subsea cut. Missing = 1. */
  level?: number;
  /** Seconds until the vendor swaps it on its own. */
  remaining: number;
}

export interface GenerationRecord {
  gen: number;
  /** Switch-ASIC design it ran on (null = reference design or unknown). */
  design?: string | null;
  /** Sim seconds the generation lasted; null for generations played before records existed. */
  time: number | null;
  /** Capabilities reached. */
  caps: number | null;
  /** Final loss. */
  loss: number | null;
  /** Algorithmic efficiency multiplier carried out of it. */
  gainedMult: number | null;
}

export function initialState(seed = 12345): GameState {
  return {
    time: 0,
    totalTime: 0,
    rng: seed >>> 0,
    money: N.of(K.startMoney),
    tokens: N.zero,
    lifetimeTokens: N.zero,
    servingShare: 0,
    servingMax: K.defaultServingShare,
    levels: { gpu: 1 },
    fabric: {
      stage: 0,
      ports: K.ports[0].start,
      modules: 0,
      upper: [],
      skew: 0,
      hashSeed: seed >>> 0,
      rebalanceCooldown: 0,
      autoRebalanceTimer: 0,
    },
    elephant: null,
    nextElephantAt: -1,
    failure: null,
    nextFailureAt: -1,
    elephantSplitTimer: 0,
    incident: null,
    nextIncidentAt: -1,
    lastIncident: null,
    boost: 0,
    caps: 0,
    hype: 0,
    toggles: { opsAgent: true, admission: true, autoRebalance: true, autoscaler: true },
    opsTimer: 0,
    autoscaleTimer: 0,
    prestige: { generation: 1, multiplier: 1, history: [], design: null, seed: seed >>> 0, blueprint: {}, research: { points: 0, owned: {} }, diagnosed: {} },
    revealed: {},
    lossHistory: [],
    stats: {
      clicks: 0,
      incidentsFixed: 0,
      incidentsMissed: 0,
      rebalances: 0,
      elephantsKilled: 0,
      elephantsExpired: 0,
      purchases: 0,
      bestTokens: N.zero,
    },
  };
}

export function level(s: GameState, id: string): number {
  return s.levels[id] ?? 0;
}

export function cloneState(s: GameState): GameState {
  return structuredClone(s);
}
