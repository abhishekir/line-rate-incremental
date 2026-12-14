import { K } from '../constants';
import { lossAt, tokensForLoss } from '../formulas';
import { N } from '../num';
import { scaleTier, tierTokens } from './scale';

export interface CapabilityDef {
  id: string;
  name: string;
  /** Unlocks when loss <= threshold. */
  threshold: number;
  /** Multiplies serving price. */
  incomeMult: number;
  /** Multiplies user demand for served tokens. */
  demandMult: number;
  /** One-line flavor of what the model can now do. */
  blurb: string;
  /** What it reveals in the game (shown in the unlock toast). */
  reveals: string;
  /** Multiplies the algorithmic-efficiency gain of this generation's refresh once reached. */
  refreshBonus?: number;
}

/** Base table: thresholds as tuned for a leaf-spine cluster (see CAPABILITIES below). */
const BASE: CapabilityDef[] = [
  {
    id: 'babbling',
    name: 'Babbling',
    threshold: 8,
    incomeMult: 1,
    demandMult: 1,
    blurb: 'Produces fluent-looking nonsense. People will pay to chat with it anyway.',
    reveals: 'Serving: users want tokens. Split GPUs between training and serving; serving past demand sits idle.',
  },
  {
    id: 'summarize',
    name: 'Summarizes logs',
    threshold: 6,
    incomeMult: 1.5,
    demandMult: 2,
    blurb: 'Reads your switch logs and tells you which links are hurting.',
    reveals: 'Congestion telemetry: buffer and ECN upgrades. Continuous batching for serving.',
  },
  {
    id: 'translate',
    name: 'Translation',
    threshold: 5,
    incomeMult: 2.5,
    demandMult: 2.5,
    blurb: 'Serves every language. New markets open.',
    reveals: 'New markets: KV-cache upgrades, and an autoscaler that tracks demand.',
  },
  {
    id: 'code',
    name: 'Writes code',
    threshold: 4,
    incomeMult: 2.5,
    demandMult: 2,
    blurb: 'Writes a controller that watches link counters and re-hashes flows.',
    reveals: 'Auto-rebalancer: ECMP rebalancing and elephant splitting on autopilot. High-memory GPUs for serving.',
  },
  {
    id: 'tools',
    name: 'Tool use',
    threshold: 3.5,
    incomeMult: 2.5,
    demandMult: 2,
    blurb: 'Can drive your procurement API.',
    reveals: 'Ops agent auto-buys ports and uplinks. Agents send long prompts: disaggregated prefill/decode.',
  },
  {
    id: 'reasoning',
    name: 'Reasoning',
    threshold: 3,
    incomeMult: 2.5,
    demandMult: 3,
    blurb: 'Plans ahead. Notices the job scheduler is overrunning the fabric.',
    reveals: 'Admission control: the scheduler stops overrunning the fabric.',
  },
  {
    id: 'research',
    name: 'Research',
    threshold: 2.7,
    incomeMult: 3,
    demandMult: 2,
    blurb: 'Reads papers faster than you. Labs start paying for it.',
    reveals: 'Research customers: serving price ×3.',
  },
  // Beyond Research: each later generation reaches one of these first.
  {
    id: 'agents',
    name: 'Long-horizon agents',
    threshold: 2.5,
    incomeMult: 2,
    demandMult: 2.5,
    blurb: 'Works for hours on one task. Sessions keep their context the whole time.',
    reveals: 'KV-cache offload: park idle sessions’ KV cache in host memory.',
  },
  {
    id: 'chips',
    name: 'Chip design',
    threshold: 2.33,
    incomeMult: 2,
    demandMult: 2,
    blurb: 'Floorplans a switch ASIC and fixes your kernels while it waits.',
    reveals: 'Co-design: ×1.25 algorithmic efficiency on a refresh that reaches this at or past its gate.',
    refreshBonus: 1.25,
  },
  {
    id: 'science',
    name: 'Scientific discovery',
    threshold: 2.2,
    incomeMult: 3,
    demandMult: 3,
    blurb: 'Proposes experiments that work. Every lab wants a seat.',
    reveals: 'Science customers: price ×3, demand ×3.',
  },
  {
    id: 'airesearch',
    name: 'Automated AI research',
    threshold: 2.09,
    incomeMult: 2.5,
    demandMult: 2,
    blurb: 'Runs its own ablations overnight.',
    reveals: 'Its ideas carry over: ×1.5 algorithmic efficiency on a refresh that reaches this at or past its gate.',
    refreshBonus: 1.5,
  },
  {
    id: 'openended',
    name: 'Open-ended discovery',
    threshold: 2.0,
    incomeMult: 3,
    demandMult: 2,
    blurb: 'Finds questions nobody asked.',
    reveals: 'Discovery customers: price ×3.',
  },
  {
    id: 'robotics',
    name: 'Embodied robotics',
    threshold: 1.9323,
    incomeMult: 2,
    demandMult: 3,
    blurb: 'Drives the robot arms in your data hall. Re-cabling now happens overnight.',
    reveals: 'Factory customers: demand ×3.',
  },
  {
    id: 'protein',
    name: 'Protein design',
    threshold: 1.8796,
    incomeMult: 3,
    demandMult: 2,
    blurb: 'Designs a binder for a target nobody could drug.',
    reveals: 'Pharma customers: price ×3.',
  },
  {
    id: 'photonics',
    name: 'Photonics design',
    threshold: 1.8386,
    incomeMult: 2,
    demandMult: 2,
    blurb: 'Lays out the co-packaged optics for your next switch.',
    reveals: 'Co-design: ×1.25 algorithmic efficiency on a refresh that reaches this at or past its gate.',
    refreshBonus: 1.25,
  },
  {
    id: 'theorems',
    name: 'Proves theorems',
    threshold: 1.8068,
    incomeMult: 2.5,
    demandMult: 2,
    blurb: 'Closes a conjecture that stood for sixty years. The proof checks.',
    reveals: 'Mathematicians queue up: price ×2.5.',
  },
  {
    id: 'plasma',
    name: 'Plasma control',
    threshold: 1.7822,
    incomeMult: 3,
    demandMult: 2,
    blurb: 'Holds a fusion plasma steady for an hour. The grid takes note.',
    reveals: 'Energy customers: price ×3.',
  },
  {
    id: 'companies',
    name: 'Runs companies',
    threshold: 1.7631,
    incomeMult: 3,
    demandMult: 3,
    blurb: 'Operates a company end to end, payroll included.',
    reveals: 'Enterprise customers: price ×3, demand ×3.',
  },
  {
    id: 'materials',
    name: 'Materials discovery',
    threshold: 1.7484,
    incomeMult: 2.5,
    demandMult: 2,
    blurb: 'Finds a superconductor that works at room temperature. Probably.',
    reveals: 'Industry customers: price ×2.5.',
  },
  {
    id: 'selfimprove',
    name: 'Recursive self-improvement',
    threshold: 1.7371,
    incomeMult: 2,
    demandMult: 2,
    blurb: 'Writes the optimizer that will train its successor.',
    reveals: 'Its ideas carry over: ×1.5 algorithmic efficiency on a refresh that reaches this at or past its gate.',
    refreshBonus: 1.5,
  },
  {
    id: 'cell',
    name: 'Whole-cell simulation',
    threshold: 1.7284,
    incomeMult: 3,
    demandMult: 2,
    blurb: 'Simulates a living cell, molecule by molecule.',
    reveals: 'Biotech customers: price ×3.',
  },
  {
    id: 'physics',
    name: 'New physics',
    threshold: 1.7217,
    incomeMult: 3,
    demandMult: 3,
    blurb: 'Explains dark matter. Three labs reproduce it.',
    reveals: 'Price ×3, demand ×3.',
  },
  {
    id: 'planet',
    name: 'Planet-scale planning',
    threshold: 1.7165,
    incomeMult: 2.5,
    demandMult: 2,
    blurb: 'Schedules every datacenter on Earth as one fabric. Yours included.',
    reveals: 'Price ×2.5.',
  },
  {
    id: 'asi',
    name: 'Superintelligence',
    threshold: 1.7126,
    incomeMult: 3,
    demandMult: 2,
    blurb: 'Better than every expert at everything. The frontier of this layer.',
    reveals: 'Price ×3. The end of the tree: every refresh from here needs it.',
  },
];

/**
 * Capabilities gated at a larger cluster scale need more tokens: the gate of
 * a scale-tier-t generation needs tierTokens(t) times what the base table says
 * (the cluster that reaches it is about 12^t times bigger). Generation g's
 * gate is capability index firstGate + g − 2.
 */
export const CAPABILITIES: CapabilityDef[] = BASE.map((c, i) => {
  const gen = Math.max(1, i - K.prestige.firstGate + 2);
  const t = scaleTier(gen);
  if (t === 0) return c;
  const tokens = N.mul(tokensForLoss(c.threshold), tierTokens(t));
  return { ...c, threshold: Math.round(lossAt(tokens) * 1e4) / 1e4 };
});
