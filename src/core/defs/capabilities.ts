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
}

export const CAPABILITIES: CapabilityDef[] = [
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
    reveals: 'Admission control, and the next ASIC generation (prestige).',
  },
  {
    id: 'research',
    name: 'Research',
    threshold: 2.5,
    incomeMult: 3,
    demandMult: 2,
    blurb: 'Proposes a better switch ASIC. You should listen.',
    reveals: 'Prestige gain ×1.5.',
  },
];

export const PRESTIGE_CAP_INDEX = 6; // caps >= 6 ("Reasoning") unlocks prestige
export const RESEARCH_CAP_INDEX = 7;
