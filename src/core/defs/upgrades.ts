import { K } from '../constants';
import { geoCost } from '../formulas';
import type { Num } from '../num';
import { N } from '../num';
import type { GameState } from '../state';
import { level } from '../state';
import { designFx, maxOpticsTier } from './designs';
import { accelName, maxAccel, tierLabel } from './generations';
import { researched } from './research';
import { gpuUnit, maxStage, stageCaps, STAGES, UPPER_LAYERS, upperModules } from './scale';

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
  name: string | ((s: GameState) => string),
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
    name: typeof name === 'function' ? name : () => name,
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
/** Switches and ports: merchant silicon and structured cabling make them cheap. */
const switchCost = (s: GameState) => (designFx(s).fabricCostMult ?? 1) * (researched(s, 'cabling') ? K.research.cabling : 1);
const opticsCost = (s: GameState) => switchCost(s) * (designFx(s).opticsCostMult ?? 1);

/** GPU ports plus the lit uplinks at every switching level. */
export function fabricLinks(s: GameState): number {
  const gpus = level(s, 'gpu');
  const st = s.fabric.stage;
  if (st === 0) return gpus;
  const f = K.fabric[Math.min(2, st)];
  let links = gpus + Math.ceil(gpus / f.portsPerSwitch) * s.fabric.modules * f.linksPerSwitch;
  for (let L = 2; L <= st - 1; L++) {
    const u = K.upper[L - 2];
    links += Math.ceil(gpus / u.childPorts) * upperModules(s, L) * (u.childPorts / 8);
  }
  return links;
}

/** What the next lot of GPUs costs: stages ≥ 3 price their fabric in these. */
export function gpuLotCost(s: GameState): number {
  const u = gpuUnit(s);
  return 10 * u * Math.pow(1.04, level(s, 'gpu') / u - 1);
}

/** Price in GPU purchases (switch hardware: merchant silicon makes it cheap). */
const inLots = (s: GameState) => gpuLotCost(s) * switchCost(s);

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

function portStageMax(st: number) {
  const p = K.ports[st];
  return Math.round((p.max - p.start) / p.per);
}

/** "10", "1,000", … for a lot of GPUs. */
function lotName(u: number): string {
  return u.toLocaleString('en-US');
}

/** What a lot of GPUs ships as. */
function lotNoun(u: number): string {
  return u <= 10 ? 'rack' : u <= 100 ? 'row' : u <= 1000 ? 'hall' : u <= 1e4 ? 'building' : 'campus';
}

/** 1.2k, 3.4M, … */
export function fmtCount(n: number): string {
  if (n < 1e4) return Math.round(n).toLocaleString('en-US');
  const units: [number, string][] = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'k'],
  ];
  for (const [v, sfx] of units) if (n >= v) return `${+(n / v).toFixed(n / v < 10 ? 2 : n / v < 100 ? 1 : 0)}${sfx}`;
  return String(n);
}

/** Next topology purchase, by current stage. */
export const TOPOLOGY: { name: string; desc: string }[] = [
  {
    name: 'Chassis switch',
    desc: `Modular chassis: line cards for GPU ports, fabric modules wired to every line card. Up to ${K.ports[1].max} ports.`,
  },
  {
    name: 'Leaf-spine fabric',
    desc: `Explode the chassis into leaf and spine switches; each fabric module becomes a spine. Up to ${K.ports[2].max} ports.`,
  },
  {
    name: 'Pods',
    desc: 'Split the fabric into pods of 32 leaves joined by super-spine planes: a third switching layer. GPUs ship 10 at a time. Built for ≈10k GPUs.',
  },
  {
    name: 'Campus',
    desc: 'Buildings of 10 pods, joined by a campus core. GPUs ship 100 at a time. Built for ≈100k GPUs.',
  },
  {
    name: 'Region',
    desc: 'Campuses across a metro, joined by data-center interconnect: coherent optics on dark fiber, with round trips long enough to cost bandwidth. GPUs ship 1,000 at a time. Built for ≈1M GPUs.',
  },
  {
    name: 'Continent',
    desc: 'Regions joined by long-haul fiber routes, and fiber gets cut. GPUs ship 10,000 at a time. Built for ≈10M GPUs.',
  },
  {
    name: 'Planet',
    desc: 'Continents joined by subsea cables. GPUs ship 100,000 at a time. Built for ≈100M GPUs.',
  },
  { name: 'Planet-scale fabric', desc: 'Nothing bigger to build.' },
];

const GROUP_DESC: Record<string, string> = {
  pod: 'a new pod of 32 leaves and their spines, wired to every super-spine plane',
  building: 'a new building of 10 pods, wired into every campus core plane',
  campus: 'a new campus of 10 buildings, on every DCI line system',
  region: 'a new region of 10 campuses, on every long-haul route',
  continent: 'a new continent of 10 regions, landing every subsea cable',
};

function upperDesc(s: GameState, L: number): string {
  const ly = K.upper[L - 2];
  const m = upperModules(s, L);
  return (
    `${fmtCount(ly.childPorts / 8)} more links to every ${ly.child}. ` +
    `Oversubscription ${ratio(8, m)} → ${ratio(8, m + 1)} (ECMP-hashed).`
  );
}

/** A one-time upgrade priced in GPU purchases. */
function lotTier(id: string, name: string, desc: string, lots: number, minStage: number): UpgradeDef {
  return {
    id,
    category: 'efficiency',
    kind: 'tier',
    name: () => name,
    desc: () => desc,
    max: () => 1,
    cost: (s) => N.of(lots * inLots(s)),
    unlocked: (s) => s.fabric.stage >= minStage,
    hideWhenMaxed: true,
  };
}

export const UPGRADES: UpgradeDef[] = [
  // ---------------- Compute ----------------
  repeat(
    'gpu',
    'compute',
    (s) => (gpuUnit(s) > 1 ? `${lotName(gpuUnit(s))} GPUs` : 'GPU'),
    (s) =>
      gpuUnit(s) > 1
        ? `${lotName(gpuUnit(s))} more accelerators at once: at this scale they ship by the ${lotNoun(gpuUnit(s))}. Each needs a free switch port.`
        : 'One more accelerator. Needs a free switch port.',
    10,
    1.04,
    {
      unlocked: () => true,
      max: () => Infinity,
      // Priced per lot: a lot of u GPUs costs what one GPU did at index n/u.
      index: (s) => level(s, 'gpu') / gpuUnit(s) - 1,
      costMult: (s) => gpuUnit(s),
      blocked: (s) => (level(s, 'gpu') + gpuUnit(s) > s.fabric.ports ? 'No free switch port' : null),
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
    cost: (s) => N.of((K.prestige.accelPerGpu[level(s, 'accel')] ?? Infinity) * Math.max(1, level(s, 'gpu') / gpuUnit(s))),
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
    { unlocked: (s) => s.fabric.stage >= 2, max: () => K.fabric[2].maxModules - K.fabric[2].startModules, costMult: switchCost },
  ),
  ...STAGES.slice(3).map((st, i) =>
    repeat(
      st.portItem,
      'fabric',
      st.group[0].toUpperCase() + st.group.slice(1),
      () => `+${fmtCount(K.ports[i + 3].per)} ports: ${GROUP_DESC[st.portItem]}.`,
      K.scale.groupPrice,
      K.scale.groupGrowth,
      { unlocked: stageIs(i + 3), max: () => portStageMax(i + 3), costMult: inLots },
    ),
  ),
  ...UPPER_LAYERS.map((ly) =>
    repeat(ly.item, 'fabric', ly.module, (s) => upperDesc(s, ly.level), K.scale.modulePrice, K.scale.moduleGrowth, {
      unlocked: (s) => s.fabric.stage >= ly.level + 1,
      max: () => K.upper[ly.level - 2].max - K.upper[ly.level - 2].start,
      costMult: inLots,
    }),
  ),
  {
    id: 'topology',
    category: 'fabric',
    kind: 'tier',
    name: (s) => TOPOLOGY[Math.min(s.fabric.stage, TOPOLOGY.length - 1)].name,
    desc: (s) => TOPOLOGY[Math.min(s.fabric.stage, TOPOLOGY.length - 1)].desc,
    max: (s) => maxStage(s.prestige.generation),
    cost: (s) => {
      const st = s.fabric.stage;
      return N.of(st < 2 ? [1200, 5e5][st] * switchCost(s) : K.scale.stagePrice * inLots(s));
    },
    costMult: switchCost,
    unlocked: (s) =>
      s.fabric.stage < maxStage(s.prestige.generation) &&
      s.caps >= stageCaps(s.fabric.stage + 1) &&
      (s.fabric.stage === 0 ? s.fabric.ports >= K.ports[0].max - 2 : s.fabric.ports >= K.scale.nextAt[s.fabric.stage]),
    hideWhenMaxed: true,
    onBuy: (s) => {
      const st = s.fabric.stage + 1;
      s.fabric.stage = st;
      s.fabric.skew = 0;
      if (st <= 2) {
        const f = K.fabric[st];
        s.fabric.ports = Math.max(s.fabric.ports, K.ports[st].start);
        // Fabric modules become spines one-for-one: a leaf's 32 ports over
        // 4 links per spine keeps the line cards' 16 ports over 2 per module.
        const modules = Math.min(f.maxModules, Math.max(f.startModules, s.fabric.modules));
        s.fabric.modules = modules;
        s.levels[st === 1 ? 'fabricModule' : 'spine'] = modules - f.startModules;
        return;
      }
      // Pods and up: round the ports up to whole groups and add a layer of planes on top.
      const p = K.ports[st];
      s.fabric.ports = Math.max(p.start, Math.ceil(s.fabric.ports / p.per) * p.per);
      const up = s.fabric.upper.slice();
      up[st - 3] = Math.max(up[st - 3] ?? 0, K.upper[st - 3].start);
      s.fabric.upper = up;
    },
  },
  {
    id: 'optics',
    category: 'fabric',
    kind: 'tier',
    name: (s) => `${tierLabel(level(s, 'optics') + 1)} optics`,
    desc: (s) =>
      `Re-cable all ${fmtCount(Math.max(8, fabricLinks(s)))} links: ${tierLabel(level(s, 'optics'))} → ${tierLabel(level(s, 'optics') + 1)}. Priced per link${gpuUnit(s) > 1 ? `, bought by the ${lotNoun(gpuUnit(s))}` : ''}.`,
    max: (s) => maxOpticsTier(s),
    cost: (s) => N.of((K.opticsPerLink[level(s, 'optics')] ?? Infinity) * Math.max(8, fabricLinks(s) / gpuUnit(s)) * opticsCost(s)),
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

  lotTier(
    'hierAllreduce',
    'Hierarchical all-reduce',
    'Reduce inside each pod first, then send one shard per GPU across: traffic above the pods ×0.6.',
    20,
    3,
  ),
  lotTier(
    'ocs',
    'Optical circuit switches',
    'Mirrors steer light between buildings: nothing to hash, so the campus core has no ECMP imbalance, and it carries ×1.5.',
    25,
    4,
  ),
  lotTier(
    'localSgd',
    'Local-SGD sync',
    'Each campus trains on its own and syncs every few hundred steps: traffic between campuses and above ×0.3.',
    30,
    5,
  ),
  lotTier(
    'diversePaths',
    'Diverse fiber paths',
    'Every route gets a second path on different poles and ducts: a cut takes down half a route, not all of it.',
    30,
    6,
  ),
  lotTier(
    'laserRelay',
    'Laser relay constellation',
    'Satellites with laser crosslinks add a path over every ocean: the subsea layer carries ×1.5.',
    40,
    7,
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
  ...Object.fromEntries(STAGES.slice(3).map((st, i) => [st.portItem, (s: GameState) => (s.fabric.ports += K.ports[i + 3].per)])),
  ...Object.fromEntries(
    UPPER_LAYERS.map((ly) => [
      ly.item,
      (s: GameState) => {
        const up = s.fabric.upper.slice();
        up[ly.level - 2] = (up[ly.level - 2] ?? 0) + 1;
        s.fabric.upper = up;
      },
    ]),
  ),
};
