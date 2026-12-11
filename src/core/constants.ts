/**
 * Every balance constant lives here. DESIGN.md documents what each one does.
 * Tune with `npm run sim`.
 */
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
  /** Link speeds (Gbps) by optics tier. Layer 1 reaches index 2; prestige unlocks the next. */
  linkSpeeds: [10, 25, 100, 400, 800, 1600],
  /**
   * Optics refresh cost per link (GPU ports + lit uplinks), by target tier.
   * Re-cabling a big cluster costs more: upgrade before you scale out.
   */
  opticsPerLink: [50, 1.5e5, 1e9, 3e12, 3e15],
  /** Highest optics tier reachable in generation 1. */
  baseMaxLinkTier: 2,
  /** Training tokens/s one Gbps of link carries (gradient traffic per token). */
  tokensPerGbps: 55,
  /** Ports per stage: [start, per purchase, max] */
  ports: [
    { start: 2, per: 1, max: 8 }, // 0: top-of-rack switch, port licenses
    { start: 16, per: 16, max: 128 }, // 1: chassis, line cards
    { start: 160, per: 32, max: 2048 }, // 2: leaf-spine, leaf switches (chassis ports + one leaf)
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
     * * generation multiplier * (1 + hype). Serving beyond demand earns nothing.
     */
    demand: { d0: 400, q: 4 },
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
  prestige: { a: 1, b: 5, researchBonus: 1.5 },

  // ---- Offline ----
  offlineCapSeconds: 8 * 3600,
  offlineChunk: 1,

  // ---- Save ----
  autosaveSeconds: 10,
};

export type Constants = typeof K;
