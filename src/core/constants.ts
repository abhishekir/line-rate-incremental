/**
 * Every balance constant lives here. DESIGN.md documents what each one does.
 * Tune with `npm run sim`.
 */
/** Extends a hand-tuned list geometrically so late generations never run off its end. */
function extend(base: number[], ratio: number, length: number): number[] {
  const out = [...base];
  while (out.length < length) out.push(out[out.length - 1] * ratio);
  return out;
}

export const K = {
  // ---- Scaling law: L(T) = Linf + A * (1 + T/T0)^-alpha ----
  loss: { Linf: 1.7, A: 9.3, T0: 1700, alpha: 0.15 },

  // ---- Training ----
  /** Seconds of throughput one manual "Run training step" click is worth. */
  clickSeconds: 0.25,
  /** Max sim step; tick() subdivides larger dt so live and offline integrate alike. */
  maxStep: 0.25,

  // ---- Compute ----
  /** Base per-GPU training rate (tokens/s) at 100% utilization. */
  gpuBaseRate: 400,

  // ---- Fabric ----
  /**
   * Link speeds (Gbps) by optics tier. Generation 1's switch drives up to 25G;
   * every switch-ASIC refresh adds the next tier (×2 per port).
   */
  linkSpeeds: extend([10, 25, 50, 100, 200, 400, 800, 1600], 2, 48),
  /**
   * Optics refresh cost per link (GPU ports + lit uplinks), indexed by the
   * current tier. Re-cabling a big cluster costs more: upgrade before you scale out.
   */
  opticsPerLink: extend([50, 2e4, 2e6, 2e7, 2e8, 2e9, 2e10], 5, 47),
  /** Highest optics tier reachable in generation 1. */
  baseMaxLinkTier: 1,
  /** Training tokens/s one Gbps of link carries (gradient traffic per token). */
  tokensPerGbps: 55,
  /** Ports per stage: [start, per purchase, max] */
  ports: [
    { start: 2, per: 1, max: 8 }, // 0: top-of-rack switch, port licenses
    { start: 16, per: 16, max: 128 }, // 1: chassis, line cards
    { start: 160, per: 32, max: 2048 }, // 2: leaf-spine, leaf switches (chassis ports + one leaf)
    { start: 1024, per: 1024, max: 32 * 1024 }, // 3: pods of 32 leaves
    { start: 10240, per: 10240, max: 32 * 10240 }, // 4: campus: buildings of 10 pods
    { start: 102400, per: 102400, max: 32 * 102400 }, // 5: region: campuses of 10 buildings
    { start: 1024000, per: 1024000, max: 32 * 1024000 }, // 6: continent: regions of 10 campuses
    { start: 10240000, per: 10240000, max: 32 * 10240000 }, // 7: planet: continents of 10 regions
  ],
  /**
   * Switching layer above the GPU-facing switches. Stage 1: line cards (16 GPU
   * ports each) under fabric modules; stage 2: leaves (32 GPU ports) under
   * spines. Every module wires `linksPerSwitch` links to every installed line
   * card / leaf, so each one's uplink bandwidth is modules × linksPerSwitch ×
   * link speed, and links to empty line cards / leaves stay dark.
   * Oversubscription = portsPerSwitch : (modules × linksPerSwitch).
   */
  fabric: [
    { portsPerSwitch: 1, linksPerSwitch: 0, startModules: 0, maxModules: 0 }, // ToR: non-blocking ASIC
    { portsPerSwitch: 16, linksPerSwitch: 2, startModules: 2, maxModules: 12 },
    { portsPerSwitch: 32, linksPerSwitch: 4, startModules: 2, maxModules: 12 },
  ],

  /**
   * Cluster scale (defs/scale.ts). Every `gensPerTier` generations the build
   * may climb one stage past leaf-spine. Each stage ships GPUs in lots ×10
   * bigger and adds a switching layer above the last. Prices of stages ≥ 3
   * are in "GPU purchases": multiples of what the next lot of GPUs costs.
   */
  scale: {
    gensPerTier: 3,
    /** Highest stage reachable at all (planet). */
    maxStage: 7,
    /** GPUs per GPU purchase, by stage. */
    unit: [1, 1, 1, 10, 100, 1e3, 1e4, 1e5],
    /** Ports a stage needs before the next stage can be bought. */
    nextAt: [6, 96, 512, 5 * 1024, 5 * 10240, 5 * 102400, 5 * 1024000, Infinity],
    /** Climbing to stage ≥ 3 costs this many GPU purchases. */
    stagePrice: 8,
    /** A pod / building / campus / … costs this many GPU purchases, × growth per one owned. */
    groupPrice: 2,
    groupGrowth: 1,
    /** An upper-layer switch plane costs this many GPU purchases, × growth per one owned. */
    modulePrice: 1.5,
    moduleGrowth: 1.45,
    /**
     * Capabilities gated at scale tier t need tierTokens[t] times the tokens of
     * the base table. Clusters grow ≈×12 per tier; the first tier also frees
     * most serving GPUs for training (demand doesn't grow with the cluster).
     * Tuned with the bot for 20–40 minute generations.
     */
    tierTokens: [1, 16, 250, 3500, 30000, 330000],
    /**
     * Demand once the model is smart enough for the next cluster size: reaching
     * the capability that unlocks pods / campus / region / continent / planet
     * multiplies user demand by these (cumulative from leaf-spine).
     */
    tierDemand: [1, 1.7, 7, 70, 470, 3700],
  },
  /**
   * Switching layers above the leaves, lowest first (level 2 = pods → super-spines).
   * Each plane wires `childPorts / 8` links to every child: 8 planes = 1:1.
   * `cross`: share of a child's traffic that leaves it once there are many
   * children (× (1 − 1/lit)). `capMult`: usable share of a link's rate.
   */
  upper: [
    { child: 'pod', childPorts: 1024, cross: 0.5, capMult: 1, start: 2, max: 12 },
    { child: 'building', childPorts: 10240, cross: 0.4, capMult: 1, start: 2, max: 12 },
    { child: 'campus', childPorts: 102400, cross: 0.3, capMult: 0.6, start: 2, max: 12 },
    { child: 'region', childPorts: 1024000, cross: 0.25, capMult: 1, start: 2, max: 12 },
    { child: 'continent', childPorts: 10240000, cross: 0.2, capMult: 1, start: 2, max: 12 },
  ],

  // ---- ECMP hash imbalance ----
  /** Base imbalance (hottest link load / mean − 1) by hashing tier. */
  hashImbalance: [0.6, 0.4, 0.22, 0.1],
  /** Elephant-flow severity reduction by hashing tier. */
  elephantMitigation: [0, 0.2, 0.5, 0.75],
  /** Skew grows from 0 to 1 at this rate (/s); imbalance = base * (1 + skew). */
  skewDriftPerSec: 1 / 75,
  rebalanceCooldown: 2,
  autoRebalanceInterval: 12,

  // ---- Congestion: phi(u) = 1 / (1 + k * max(0, u - knee)^2) ----
  congestionKnee: [0.8, 0.86, 0.92],
  congestionK: [4, 2, 1],

  // ---- Elephant flows ----
  elephant: {
    strength: 1.2,
    duration: 60,
    splitFactor: 0.7,
    killBelow: 0.1,
    firstDelay: 90,
    minGap: 150,
    gapJitter: 150,
    bountySeconds: 45,
    autoSplitInterval: 8,
  },
  /**
   * A switch plane goes dark: a laser failure (co-packaged optics, level 1) or a
   * fiber / subsea cable cut (continent and planet stages, levels 5–6).
   */
  failure: {
    firstDelay: 120,
    minGap: 120,
    gapJitter: 120,
    /** Seconds until the vendor swaps it if nobody does. */
    duration: 75,
    /** Cable cuts take longer for the crew to splice. */
    cutDuration: 90,
  },

  /**
   * Incidents (defs/incidents.ts): a fault slows training until the player
   * diagnoses it or on-call finds it. Never at the same time as an elephant
   * flow or a dark switch.
   */
  incident: {
    /** Capabilities needed before the first one. */
    fromCaps: 2,
    firstDelay: 75,
    minGap: 210,
    gapJitter: 180,
    /** Most of its throughput a cluster can lose to one incident. */
    worstHit: 0.6,
    /** Seconds until on-call finds it if the player doesn't. */
    duration: 90,
    /** Seconds one check takes. */
    checkTime: 3,
    /** Seconds the crew is tied up by a wrong fix. */
    wrongTime: 10,
    /** Bounty in seconds of income: right first time, on the second try, later. */
    bountySeconds: [60, 20, 0],
  },

  // ---- Economy ----
  startMoney: 15,
  grantIncome: 1,
  /** Serving price per token at loss L: p0 * (8 / L)^q * capability multipliers. */
  price: { p0: 0.008, q: 3 },
  defaultServingShare: 0.5,

  // ---- Serving ----
  serving: {
    /**
     * Decode is memory-bound: a serving GPU reaches batch / (batch + batchHalf)
     * of its compute peak, and its batch is capped by how many sequences' KV
     * cache fit in HBM (kvSlots × KV upgrades).
     */
    kvSlots: 6,
    batchHalf: 18,
    /**
     * User demand, tokens/s: d0 * (8 / L)^q * capability demand multipliers
     * * (1 + hype). Serving beyond demand earns nothing.
     */
    demand: { d0: 400, q: 4 },
    /**
     * Users follow the sun: demand × (1 + swing · cos(2π (hour − peakHour) / 24)).
     * One in-game day lasts `period` seconds of play; play starts at startHour.
     */
    day: { period: 240, swing: 0.5, peakHour: 14, startHour: 8 },
    /** A capability launch adds this much hype; it decays with time constant tau (s). */
    hype: { boost: 2, tau: 120 },
    /** Disaggregated prefill/decode: serving ×gain, but each serving GPU ships KV cache
     * over the backend fabric worth kvTraffic × its decode rate in training-token units. */
    disagg: { gain: 1.4, kvTraffic: 0.25 },
    /** Autoscaler re-targets the split every interval seconds, with this headroom over demand. */
    autoscaleInterval: 1,
    autoscaleHeadroom: 1.05,
  },

  // ---- Prestige ----
  prestige: {
    /** Generation 1 refreshes at this many capabilities; each later one needs one more. */
    firstGate: 6,
    /** Algorithmic efficiency carried into the next generation, per refresh. */
    algoGain: 2.5,
    /** Extra algorithmic gain per capability reached past the gate. */
    pastGate: 1.5,
    /** Each accelerator generation: per-GPU compute and HBM multipliers. */
    computeGain: 2,
    hbmGain: 1.5,
    /** Swapping the fleet to the next accelerator: cost per GPU, by current accelerator level. */
    accelPerGpu: extend([1e5, 1e7, 6e7, 4e8, 3e9, 2e10], 5, 47),
    /** Optics tiers a build climbs per generation (start = top − this). */
    tiersPerRun: 2,
  },

  // ---- Research (defs/research.ts) ----
  research: {
    /** Points for a refresh at the gate. */
    perRefresh: 1,
    /**
     * Overtraining: one more point at each of these multiples of the gate's
     * tokens. Tokens come in at a steady rate by then, so the marks add about
     * 7, 20 and 45% to a run.
     */
    overtrainAt: [1.1, 1.3, 1.7],
    /** Node costs along each branch. */
    costs: [1, 3, 5],
    /** Warm start: capabilities a new build already has. */
    warmCaps: 3,
    curation: 1.15,
    synthetic: 1.25,
    cabling: 0.4,
    errorFeedback: 1.15,
    /** Serving tokens per GPU, by node. */
    routing: 1.15,
    speculative: 1.35,
    distilled: 1.9,
    /** Runbooks: time a check or a wrong fix takes. Seasoned on-call: how much incidents hurt, and how long. */
    runbooks: 0.5,
    oncall: 0.5,
    /** Blameless postmortems: training boost after a first-try diagnosis, and its seconds. */
    postmortem: { boost: 1.6, seconds: 90 },
  },

  // ---- Offline ----
  offlineCapSeconds: 8 * 3600,
  offlineChunk: 1,

  // ---- Save ----
  autosaveSeconds: 10,
};

export type Constants = typeof K;
