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
    reveals: 'Co-design: this generation’s refresh carries ×1.25 more algorithmic efficiency.',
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
    reveals: 'Its ideas carry over: this generation’s refresh carries ×1.5 more algorithmic efficiency.',
    refreshBonus: 1.5,
  },
  {
    id: 'openended',
    name: 'Open-ended discovery',
    threshold: 2.0,
    incomeMult: 3,
    demandMult: 2,
    blurb: 'Finds questions nobody asked. The frontier of this layer.',
    reveals: 'Price ×3. Every refresh from here needs this capability.',
  },
];
