/**
 * Every balance constant lives here. DESIGN.md documents what each one does.
 * Tune with `npm run sim`.
 */
export const K = {
  // ---- Scaling law: L(T) = Linf + A * (1 + T/T0)^-alpha ----
  loss: { Linf: 1.7, A: 9.3, T0: 1200, alpha: 0.15 },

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
  /** Highest optics tier reachable in generation 1. */
  baseMaxLinkTier: 2,
  /** Training tokens/s one Gbps of link carries (gradient traffic per token). */
  tokensPerGbps: 70,
  /** Ports per stage: [start, per purchase, max] */
  ports: [
    { start: 2, per: 1, max: 8 }, // 0: top-of-rack switch, port licenses
    { start: 16, per: 16, max: 128 }, // 1: chassis, line cards
    { start: 160, per: 32, max: 2048 }, // 2: leaf-spine, leaf switches (chassis ports + one leaf)
  ],
  /** Uplinks per purchase in stage 1 (fabric module) and 2 (spine). Stage 0 is non-blocking. */
  uplinks: [
    { start: 0, per: 0 },
    { start: 12, per: 6 },
    { start: 0, per: 16 },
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
  price: { p0: 0.002, q: 3 },
  defaultServingShare: 0.3,

  // ---- Prestige ----
  prestige: { a: 1, b: 5, researchBonus: 1.5 },

  // ---- Offline ----
  offlineCapSeconds: 8 * 3600,
  offlineChunk: 1,

  // ---- Save ----
  autosaveSeconds: 10,
};

export type Constants = typeof K;
