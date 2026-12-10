export interface CapabilityDef {
  id: string;
  name: string;
  /** Unlocks when loss <= threshold. */
  threshold: number;
  /** Multiplies serving price. */
  incomeMult: number;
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
    blurb: 'Produces fluent-looking nonsense. People will pay to chat with it anyway.',
    reveals: 'Serving: split GPUs between training and inference to earn money.',
  },
  {
    id: 'summarize',
    name: 'Summarizes logs',
    threshold: 6,
    incomeMult: 1.5,
    blurb: 'Reads your switch logs and tells you which links are hurting.',
    reveals: 'Congestion telemetry: buffer and ECN upgrades.',
  },
  {
    id: 'translate',
    name: 'Translation',
    threshold: 5,
    incomeMult: 2,
    blurb: 'Serves every language. New markets open.',
    reveals: 'Inference optimizations: serving upgrades.',
  },
  {
    id: 'code',
    name: 'Writes code',
    threshold: 4,
    incomeMult: 2,
    blurb: 'Writes a controller that watches link counters and re-hashes flows.',
    reveals: 'Auto-rebalancer: ECMP rebalancing and elephant splitting on autopilot.',
  },
  {
    id: 'tools',
    name: 'Tool use',
    threshold: 3.5,
    incomeMult: 2.5,
    blurb: 'Can drive your procurement API.',
    reveals: 'Ops agent: auto-buys ports and uplinks to keep the fabric balanced.',
  },
  {
    id: 'reasoning',
    name: 'Reasoning',
    threshold: 3,
    incomeMult: 2.5,
    blurb: 'Plans ahead. Notices the job scheduler is overrunning the fabric.',
    reveals: 'Admission control, and the next ASIC generation (prestige).',
  },
  {
    id: 'research',
    name: 'Research',
    threshold: 2.5,
    incomeMult: 3,
    blurb: 'Proposes a better switch ASIC. You should listen.',
    reveals: 'Prestige gain ×1.5.',
  },
];

export const PRESTIGE_CAP_INDEX = 6; // caps >= 6 ("Reasoning") unlocks prestige
export const RESEARCH_CAP_INDEX = 7;
