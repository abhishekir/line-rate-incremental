import { K } from '../constants';
import { geoCost } from '../formulas';
import type { Num } from '../num';
import { N } from '../num';
import type { GameState } from '../state';
import { level } from '../state';
import { designFx, maxOpticsTier } from './designs';
import { accelName, maxAccel, tierLabel } from './generations';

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
  /** Price multiplier from this generation's ASIC design (applied to cost and bulk cost). */
  costMult?(s: GameState): number;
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
  comm: [1, 1.5, 2.25], // gradient bucketing, gradient compression (tokens per Gbps)
  // Serving: multipliers on decode batch size (KV-cache sequences per GPU).
  batching: [1, 1.6], // continuous batching
  kvcache: [1, 2.5, 5, 7.5], // PagedAttention, FP8 KV cache, prefix caching
  hbm: [1, 1.76], // high-memory refresh (80 → 141 GB per GPU)
  kvoffload: [1, 1.5], // KV-cache offload to host memory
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
    cost: (s) => N.of(spec.costs[Math.min(level(s, id), spec.costs.length - 1)] * (extra.costMult?.(s) ?? 1)),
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
    costMult?: (s: GameState) => number;
  },
): UpgradeDef {
  const index = opts.index ?? ((s: GameState) => level(s, id));
  const mult = opts.costMult;
  return {
    id,
    category,
    kind: 'repeat',
    name: () => name,
    desc,
    max: opts.max,
    cost: (s) => (mult ? N.mul(geoCost(base, growth, index(s)), mult(s)) : geoCost(base, growth, index(s))),
    costMult: mult,
    unlocked: opts.unlocked,
    blocked: opts.blocked,
    geo: { base, growth, index },
    onBuy: opts.onBuy,
  };
}

const stageIs = (st: number) => (s: GameState) => s.fabric.stage === st;
/** Switches and ports: merchant silicon makes them cheap. */
const switchCost = (s: GameState) => designFx(s).fabricCostMult ?? 1;
const opticsCost = (s: GameState) => switchCost(s) * (designFx(s).opticsCostMult ?? 1);

/** GPU ports plus the uplinks of line cards / leaves that have GPUs. */
export function fabricLinks(s: GameState): number {
  const gpus = level(s, 'gpu');
  const st = s.fabric.stage;
  if (st === 0) return gpus;
  const f = K.fabric[st];
  return gpus + Math.ceil(gpus / f.portsPerSwitch) * s.fabric.modules * f.linksPerSwitch;
}

function ratio(ports: number, up: number): string {
  if (up <= 0) return '∞';
  const r = ports / up;
  return r >= 1 ? `${+r.toFixed(r < 10 ? 2 : 1)}:1` : `1:${+(1 / r).toFixed(2)}`;
}

function moduleDesc(s: GameState, st: 1 | 2): string {
  const f = K.fabric[st];
  const m = s.fabric.modules;
  const who = st === 1 ? 'line card' : 'leaf';
  return (
    `${f.linksPerSwitch} more links to every ${who}. Oversubscription ` +
    `${ratio(f.portsPerSwitch, m * f.linksPerSwitch)} → ${ratio(f.portsPerSwitch, (m + 1) * f.linksPerSwitch)} (ECMP-hashed).`
  );
}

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
  {
    id: 'accel',
    category: 'compute',
    kind: 'tier',
    name: (s) => `${accelName(level(s, 'accel') + 1)}s`,
    desc: (s) =>
      `New accelerator: swap all ${level(s, 'gpu')} GPUs. ×${K.prestige.computeGain} compute and ×${K.prestige.hbmGain} HBM per GPU, so ×${K.prestige.computeGain} the gradient traffic per port. GPUs bought later ship as this model.`,
    max: (s) => maxAccel(s.prestige.generation),
    cost: (s) => N.of((K.prestige.accelPerGpu[level(s, 'accel')] ?? Infinity) * Math.max(1, level(s, 'gpu'))),
    unlocked: (s) => maxAccel(s.prestige.generation) > 0 && s.caps >= 2,
    hideWhenMaxed: true,
  },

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
      costMult: switchCost,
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
      costMult: switchCost,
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
      costMult: switchCost,
    },
  ),
  repeat(
    'fabricModule',
    'fabric',
    'Fabric module',
    (s) => moduleDesc(s, 1),
    1500,
    1.6,
    { unlocked: stageIs(1), max: () => K.fabric[1].maxModules - K.fabric[1].startModules, costMult: switchCost },
  ),
  repeat(
    'spine',
    'fabric',
    'Spine switch',
    (s) => moduleDesc(s, 2),
    1.5e4,
    2.1,
    { unlocked: stageIs(2), max: () => K.fabric[2].maxModules - K.fabric[2].startModules, costMult: switchCost },
  ),
  tier(
    'topology',
    'fabric',
    {
      names: ['Chassis switch', 'Leaf-spine fabric'],
      descs: [
        `Modular chassis: line cards for GPU ports, fabric modules wired to every line card. Up to ${K.ports[1].max} ports.`,
        `Explode the chassis into leaf and spine switches; each fabric module becomes a spine. Up to ${K.ports[2].max} ports.`,
      ],
      costs: [1200, 5e5],
    },
    (s) =>
      (s.fabric.stage === 0 && s.fabric.ports >= K.ports[0].max - 2) ||
      (s.fabric.stage === 1 && s.fabric.ports >= K.ports[1].max - 32),
    {
      costMult: switchCost,
      onBuy: (s) => {
        const st = (s.fabric.stage + 1) as 1 | 2;
        const f = K.fabric[st];
        s.fabric.stage = st;
        s.fabric.ports = Math.max(s.fabric.ports, K.ports[st].start);
        // Fabric modules become spines one-for-one: a leaf's 32 ports over
        // 4 links per spine keeps the line cards' 16 ports over 2 per module.
        const modules = Math.min(f.maxModules, Math.max(f.startModules, s.fabric.modules));
        s.fabric.modules = modules;
        s.levels[st === 1 ? 'fabricModule' : 'spine'] = modules - f.startModules;
        s.fabric.skew = 0;
      },
    },
  ),
  {
    id: 'optics',
    category: 'fabric',
    kind: 'tier',
    name: (s) => `${tierLabel(level(s, 'optics') + 1)} optics`,
    desc: (s) =>
      `Re-cable all ${Math.max(8, fabricLinks(s))} links: ${tierLabel(level(s, 'optics'))} → ${tierLabel(level(s, 'optics') + 1)}. Priced per link.`,
    max: (s) => maxOpticsTier(s),
    cost: (s) => N.of((K.opticsPerLink[level(s, 'optics')] ?? Infinity) * Math.max(8, fabricLinks(s)) * opticsCost(s)),
    costMult: opticsCost,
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
        'Compress gradients: ×1.5 tokens per Gbps.',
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
    'batching',
    'serving',
    {
      names: ['Continuous batching'],
      descs: ['Refill the decode batch every step instead of waiting for the longest reply: batch ×1.6.'],
      costs: [2500],
    },
    (s) => s.caps >= 2,
  ),
  tier(
    'kvcache',
    'serving',
    {
      names: ['PagedAttention', 'FP8 KV cache', 'Prefix caching'],
      descs: [
        'Page the KV cache like virtual memory: no fragmentation, batch ×2.5.',
        'Keys and values in 8 bits: twice the sequences fit in HBM.',
        'Share the KV cache of common system prompts: batch ×1.5.',
      ],
      costs: [8e4, 4e6, 6e7],
    },
    (s) => s.caps >= 3,
  ),
  tier(
    'hbm',
    'serving',
    {
      names: ['High-memory GPU refresh'],
      descs: ['Same compute, 141 GB of HBM instead of 80: serving batch ×1.76. Training barely notices.'],
      costs: [1.5e7],
    },
    (s) => s.caps >= 4,
  ),
  tier(
    'disagg',
    'serving',
    {
      names: ['Disaggregated prefill/decode'],
      descs: [
        `Prompts and replies on separate GPUs: serving ×${K.serving.disagg.gain}. The KV cache now crosses the backend fabric, competing with training.`,
      ],
      costs: [3e7],
    },
    (s) => s.caps >= 5,
  ),
  tier(
    'kvoffload',
    'serving',
    {
      names: ['KV-cache offload'],
      descs: ['Idle agent sessions park their KV cache in host memory and page back in on the next turn: batch ×1.5.'],
      costs: [2e9],
    },
    (s) => s.caps >= 8,
  ),

  // ---------------- Automation ----------------
  tier(
    'scheduler',
    'automation',
    {
      names: ['Job scheduler'],
      descs: ['Runs training steps continuously. No more clicking.'],
      costs: [100],
    },
    () => true,
  ),
  tier(
    'autoscaler',
    'automation',
    {
      names: ['Autoscaler'],
      descs: ['Moves GPUs between training and serving to track demand, launch spikes included.'],
      costs: [1.5e5],
    },
    (s) => s.caps >= 3,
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
  fabricModule: (s) => (s.fabric.modules += 1),
  spine: (s) => (s.fabric.modules += 1),
};
