import { K } from './constants';
import type { Num } from './num';
import { N } from './num';

export type Stage = 0 | 1 | 2;

export interface ElephantFlow {
  /** Added to hash imbalance on the hot link while active. */
  strength: number;
  /** Seconds until it ends on its own (no bounty). */
  remaining: number;
  /** Which uplink it pins (visual only). */
  link: number;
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
  /** Tokens trained across all runs (drives prestige multiplier). */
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
    /** Fabric modules (stage 1) or spines (stage 2). */
    modules: number;
    /** 0..1: hash skew drifts up, reset by rebalancing. */
    skew: number;
    hashSeed: number;
    rebalanceCooldown: number;
    autoRebalanceTimer: number;
  };

  elephant: ElephantFlow | null;
  /** Sim time of the next elephant flow; -1 = not scheduled yet. */
  nextElephantAt: number;
  elephantSplitTimer: number;

  /** Number of capabilities unlocked this run. */
  caps: number;
  /** Launch hype: extra serving demand (× (1 + hype)) after a capability, decaying. */
  hype: number;

  /** Player toggles for automation that can be switched off. */
  toggles: { opsAgent: boolean; admission: boolean; autoRebalance: boolean; autoscaler: boolean };
  opsTimer: number;
  autoscaleTimer: number;

  prestige: {
    generation: number;
    multiplier: number;
    maxLinkTier: number;
  };

  /** UI discovery memory: ids of revealed panels/upgrades. Survives prestige. */
  revealed: Record<string, true>;

  /** Recent loss samples for the chart: [log10 tokens, loss]. */
  lossHistory: [number, number][];

  stats: {
    clicks: number;
    rebalances: number;
    elephantsKilled: number;
    elephantsExpired: number;
    purchases: number;
    bestTokens: Num;
  };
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
      skew: 0,
      hashSeed: seed >>> 0,
      rebalanceCooldown: 0,
      autoRebalanceTimer: 0,
    },
    elephant: null,
    nextElephantAt: -1,
    elephantSplitTimer: 0,
    caps: 0,
    hype: 0,
    toggles: { opsAgent: true, admission: true, autoRebalance: true, autoscaler: true },
    opsTimer: 0,
    autoscaleTimer: 0,
    prestige: { generation: 1, multiplier: 1, maxLinkTier: K.baseMaxLinkTier },
    revealed: {},
    lossHistory: [],
    stats: {
      clicks: 0,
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
