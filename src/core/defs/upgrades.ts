import { K } from '../constants';
import { geoCost } from '../formulas';
import type { Num } from '../num';
import { N } from '../num';
import type { GameState } from '../state';
import { level } from '../state';

export type Category = 'compute' | 'fabric' | 'efficiency' | 'serving' | 'automation';

export interface UpgradeDef {
  id: string;
  category: Category;
  kind: 'repeat' | 'tier';
  /** Display name of the next purchase. */
  name(s: GameState): string;
  desc(s: GameState): string;
  /** Level cap. */
  max(s: GameState): number;
  /** Cost of the next purchase. */
  cost(s: GameState): Num;
  /** Prerequisites met (capabilities, stage...). Hidden otherwise. */
  unlocked(s: GameState): boolean;
  /** Reason the purchase is blocked despite money, or null. */
  blocked?(s: GameState): string | null;
  /** Geometric cost params for bulk buying repeatables. */
  geo?: { base: number; growth: number; index(s: GameState): number };
  onBuy?(s: GameState): void;
  /** Bought upgrades that hide when maxed. */
  hideWhenMaxed?: boolean;
}

// ---------- Effect tables (index = level) ----------
export const FX = {
  precision: [1, 2, 4], // BF16, FP8
  kernels: [1, 1.6, 2.4], // fused kernels, graph compiler
  comm: [1, 1.5, 3], // gradient bucketing, gradient compression (tokens per Gbps)
  serving: [1, 1.5, 2.25, 3.4], // continuous batching, KV paging, speculative decoding
};

interface TierSpec {
  names: string[];
  descs: string[];
  costs: number[];
}

function tier(
  id: string,
  category: Category,
  spec: TierSpec,
  unlocked: (s: GameState) => boolean,
  extra: Partial<UpgradeDef> = {},
): UpgradeDef {
  return {
    id,
    category,
    kind: 'tier',
    name: (s) => spec.names[Math.min(level(s, id), spec.names.length - 1)],
    desc: (s) => spec.descs[Math.min(level(s, id), spec.descs.length - 1)],
    max: () => spec.names.length,
    cost: (s) => N.of(spec.costs[Math.min(level(s, id), spec.costs.length - 1)]),
    unlocked,
    hideWhenMaxed: true,
    ...extra,
  };
}

function repeat(
  id: string,
  category: Category,
  name: string,
  desc: (s: GameState) => string,
  base: number,
  growth: number,
  opts: {
    unlocked: (s: GameState) => boolean;
    max: (s: GameState) => number;
    index?: (s: GameState) => number;
    blocked?: (s: GameState) => string | null;
    onBuy?: (s: GameState) => void;
  },
): UpgradeDef {
  const index = opts.index ?? ((s: GameState) => level(s, id));
  return {
    id,
    category,
    kind: 'repeat',
    name: () => name,
    desc,
    max: opts.max,
    cost: (s) => geoCost(base, growth, index(s)),
    unlocked: opts.unlocked,
    blocked: opts.blocked,
    geo: { base, growth, index },
    onBuy: opts.onBuy,
  };
}

const stageIs = (st: number) => (s: GameState) => s.fabric.stage === st;

function portStageMax(st: 0 | 1 | 2) {
  const p = K.ports[st];
  return Math.round((p.max - p.start) / p.per);
}

export const UPGRADES: UpgradeDef[] = [
  // ---------------- Compute ----------------
  repeat(
    'gpu',
    'compute',
    'GPU',
    () => 'One more accelerator. Needs a free switch port.',
    10,
    1.04,
    {
      unlocked: () => true,
      max: () => Infinity,
      index: (s) => level(s, 'gpu') - 1,
      blocked: (s) => (level(s, 'gpu') >= s.fabric.ports ? 'No free switch port' : null),
    },
  ),
  tier(
    'precision',
    'compute',
    {
      names: ['Mixed precision (BF16)', 'FP8 training'],
      descs: ['×2 GPU compute. Your links will notice.', '×2 GPU compute.'],
      costs: [120, 2.5e6],
    },
    (s) => level(s, 'gpu') >= 3 || level(s, 'precision') > 0,
  ),
  tier(
    'kernels',
    'compute',
    {
      names: ['Fused kernels', 'Graph compiler'],
      descs: ['×1.6 GPU compute.', '×1.5 GPU compute.'],
      costs: [6000, 2.5e7],
    },
    (s) => s.caps >= 1,
  ),

  // ---------------- Fabric ----------------
  repeat(
    'portLicense',
    'fabric',
    'Port license',
    () => 'Activate one more port on the top-of-rack switch.',
    20,
    1.5,
    {
      unlocked: stageIs(0),
      max: () => portStageMax(0),
    },
  ),
  repeat(
    'lineCard',
    'fabric',
    'Line card',
    () => `+${K.ports[1].per} ports in the chassis.`,
    2000,
    1.7,
    {
      unlocked: stageIs(1),
      max: () => portStageMax(1),
    },
  ),
  repeat(
    'leaf',
    'fabric',
    'Leaf switch',
    () => `+${K.ports[2].per} ports on a new leaf.`,
    1.5e4,
    2.5,
    {
      unlocked: stageIs(2),
      max: () => portStageMax(2),
    },
  ),
  repeat(
    'fabricModule',
    'fabric',
    'Fabric module',
    () => `+${K.uplinks[1].per} backplane links between line cards (ECMP-hashed).`,
    1500,
    1.5,
    { unlocked: stageIs(1), max: () => 24 },
  ),
  repeat(
    'spine',
    'fabric',
    'Spine switch',
    () => `+${K.uplinks[2].per} leaf→spine uplinks (ECMP-hashed).`,
    1.5e4,
    2.3,
    { unlocked: stageIs(2), max: () => 160 },
  ),
  tier(
    'topology',
    'fabric',
    {
      names: ['Chassis switch', 'Leaf-spine fabric'],
      descs: [
        `Modular chassis: line cards for ports, fabric modules between them. Up to ${K.ports[1].max} ports.`,
        `Explode the chassis into leaf and spine switches. Up to ${K.ports[2].max} ports.`,
      ],
      costs: [2000, 5e5],
    },
    (s) =>
      (s.fabric.stage === 0 && s.fabric.ports >= K.ports[0].max - 2) ||
      (s.fabric.stage === 1 && s.fabric.ports >= K.ports[1].max - 32),
    {
      onBuy: (s) => {
        const st = (s.fabric.stage + 1) as 1 | 2;
        s.fabric.stage = st;
        s.fabric.ports = Math.max(s.fabric.ports, K.ports[st].start);
        s.fabric.uplinks = s.fabric.uplinks + K.uplinks[st].start;
        if (st === 2) {
          // Fabric modules become spine uplinks one-for-one; nothing is lost.
          s.fabric.skew = 0;
        }
      },
    },
  ),
  {
    id: 'optics',
    category: 'fabric',
    kind: 'tier',
    name: (s) => `${K.linkSpeeds[level(s, 'optics') + 1]}G optics`,
    desc: (s) =>
      `All links ${K.linkSpeeds[level(s, 'optics')]}G → ${K.linkSpeeds[level(s, 'optics') + 1]}G.`,
    max: (s) => s.prestige.maxLinkTier,
    cost: (s) => N.of([400, 2.5e7, 1e9, 3e12, 3e15][level(s, 'optics')] ?? Infinity),
    unlocked: (s) => level(s, 'gpu') >= 2 || level(s, 'optics') > 0,
    hideWhenMaxed: true,
  },

  // ---------------- Efficiency ----------------
  tier(
    'comm',
    'efficiency',
    {
      names: ['Gradient bucketing', 'Gradient compression'],
      descs: [
        'Overlap all-reduce with backward pass: ×1.5 tokens per Gbps.',
        'Compress gradients: ×2 tokens per Gbps.',
      ],
      costs: [900, 5e6],
    },
    (s) => level(s, 'precision') > 0,
  ),
  tier(
    'hashing',
    'efficiency',
    {
      names: ['Entropy injection', 'Flowlet switching', 'Adaptive routing'],
      descs: [
        'Vary UDP source ports so ECMP spreads flows: imbalance 0.60 → 0.40.',
        'Re-hash on flow gaps: imbalance → 0.22, elephants ×0.5.',
        'Switches steer by queue depth: imbalance → 0.10, elephants ×0.25.',
      ],
      costs: [6000, 2e5, 2e8],
    },
    (s) => s.fabric.stage >= 1,
  ),
  tier(
    'buffers',
    'efficiency',
    {
      names: ['Deep buffers', 'Shared buffer pool'],
      descs: ['Congestion knee 80% → 86% utilization.', 'Congestion knee → 92%.'],
      costs: [1500, 8e5],
    },
    (s) => s.caps >= 2,
  ),
  tier(
    'ecn',
    'efficiency',
    {
      names: ['ECN marking', 'DCQCN tuning'],
      descs: ['Senders back off before queues explode: congestion penalty ×0.5.', 'Penalty ×0.5 again.'],
      costs: [3000, 3e6],
    },
    (s) => s.caps >= 2,
  ),

  // ---------------- Serving ----------------
  tier(
    'serving',
    'serving',
    {
      names: ['Continuous batching', 'KV-cache paging', 'Speculative decoding'],
      descs: ['×1.5 serving revenue.', '×1.5 serving revenue.', '×1.5 serving revenue.'],
      costs: [8e4, 4e6, 6e7],
    },
    (s) => s.caps >= 3,
  ),

  // ---------------- Automation ----------------
  tier(
    'scheduler',
    'automation',
    {
      names: ['Job scheduler'],
      descs: ['Runs training steps continuously. No more clicking.'],
      costs: [150],
    },
    () => true,
  ),
  tier(
    'autoRebalance',
    'automation',
    {
      names: ['Auto-rebalancer'],
      descs: [`Re-hashes ECMP every ${K.autoRebalanceInterval}s and splits elephant flows.`],
      costs: [2e5],
    },
    (s) => s.caps >= 4,
  ),
  tier(
    'opsAgent',
    'automation',
    {
      names: ['Ops agent'],
      descs: ['Buys ports and uplinks automatically when the fabric needs them.'],
      costs: [5e6],
    },
    (s) => s.caps >= 5,
  ),
  tier(
    'admission',
    'automation',
    {
      names: ['Admission control'],
      descs: ['Scheduler throttles offered load to the fabric optimum. Over-buying GPUs stops hurting.'],
      costs: [5e7],
    },
    (s) => s.caps >= 6,
  ),
];

export const UPGRADE_BY_ID: Record<string, UpgradeDef> = Object.fromEntries(
  UPGRADES.map((u) => [u.id, u]),
);

/** Port/uplink purchase effects (kept here so actions stay generic). */
export const PURCHASE_EFFECTS: Record<string, (s: GameState) => void> = {
  portLicense: (s) => (s.fabric.ports += K.ports[0].per),
  lineCard: (s) => (s.fabric.ports += K.ports[1].per),
  leaf: (s) => (s.fabric.ports += K.ports[2].per),
  fabricModule: (s) => (s.fabric.uplinks += K.uplinks[1].per),
  spine: (s) => (s.fabric.uplinks += K.uplinks[2].per),
};
