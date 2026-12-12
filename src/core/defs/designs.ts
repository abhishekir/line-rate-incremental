import type { GameState } from '../state';
import { maxLinkTier } from './generations';

/**
 * Switch-ASIC designs. At every refresh the player tapes out one of three
 * designs for the next generation; each bends the rules for that generation
 * only, so the best build changes from one generation to the next.
 */
export interface DesignFx {
  /** Added to the congestion knee (capped below 1). */
  kneeAdd?: number;
  /** Multiplies the tail-latency penalty k. */
  ckMult?: number;
  /** Multiplies every uplink's capacity (line card / leaf → module / spine). */
  uplinkMult?: number;
  /** Multiplies gradient bytes per training token, on GPU ports and uplinks. */
  trainTrafficMult?: number;
  /** Multiplies ECMP hash imbalance. */
  imbalanceMult?: number;
  /** false: no elephant flows. */
  elephants?: boolean;
  /** Optics tiers added to (or removed from) this generation's top speed. */
  opticsTierAdd?: number;
  /** Multiplies the price of switches, ports and optics. */
  fabricCostMult?: number;
  /** Multiplies the price of optics (on top of fabricCostMult). */
  opticsCostMult?: number;
  /** No link counters: auto-rebalancer, elephant auto-split and ops agent do nothing. */
  noTelemetry?: boolean;
  /** Multiplies the decode batch (KV-cache sequences per serving GPU). */
  batchMult?: number;
  /** Every serving GPU ships KV cache over the backend, disaggregated or not. */
  kvPool?: boolean;
  /** Spines / fabric modules fail now and then until replaced. */
  failures?: boolean;
}

export interface AsicDesign {
  id: string;
  name: string;
  /** One line of flavor. */
  pitch: string;
  upside: string;
  downside: string;
  /** What tends to win with it. */
  play: string;
  fx: DesignFx;
}

export const DESIGNS: AsicDesign[] = [
  {
    id: 'deepbuffer',
    name: 'Deep-buffer ASIC',
    pitch: 'Gigabytes of packet buffer on the die. Bursts queue instead of dropping.',
    upside: 'Links run hotter before tail latency bites: congestion knee +0.08, tail penalty ×0.5.',
    downside: 'The buffers took the fabric SerDes: every uplink carries half as much.',
    play: 'Spines are the fix this generation, and the fabric can run hot.',
    fx: { kneeAdd: 0.08, ckMult: 0.5, uplinkMult: 0.5 },
  },
  {
    id: 'spray',
    name: 'Packet-spraying ASIC',
    pitch: 'Sprays every flow across every uplink, Ultra Ethernet style.',
    upside: 'No ECMP hash imbalance and no elephant flows. Nothing to rebalance.',
    downside: 'Packets arrive out of order and the NICs reorder them: congestion knee −0.08.',
    play: 'A calm fabric that saturates early: buffers, ECN and optics first.',
    fx: { imbalanceMult: 0, elephants: false, kneeAdd: -0.08 },
  },
  {
    id: 'reduce',
    name: 'In-network reduction',
    pitch: 'The switch sums gradients in flight, like NVIDIA SHARP.',
    upside: 'Training sends 35% fewer bytes per token on every port and uplink.',
    downside: 'The reduction engines took the die area of the next SerDes: no new optics speed this generation.',
    play: 'Skip the optics. Spend it on GPUs and the new accelerator.',
    fx: { trainTrafficMult: 0.65, opticsTierAdd: -1 },
  },
  {
    id: 'merchant',
    name: 'Merchant silicon',
    pitch: 'An off-the-shelf switch. Cheap, everywhere, and blind.',
    upside: 'Switches, ports and optics cost ×0.4.',
    downside:
      'No telemetry: the auto-rebalancer, elephant auto-split and ops agent can’t see link counters. Hash imbalance ×2.',
    play: 'Hands on: rebalance, split elephants and buy ports yourself. Top optics come early.',
    fx: { fabricCostMult: 0.4, noTelemetry: true, imbalanceMult: 2 },
  },
  {
    id: 'cpo',
    name: 'Co-packaged optics',
    pitch: 'The lasers sit on the switch package. No pluggables.',
    upside: 'One extra optics speed this generation: ports to spare.',
    downside: 'Lasers fail: every few minutes a spine goes dark until you replace it.',
    play: 'Ports to spare, but watch the fabric: replace failed spines fast.',
    fx: { opticsTierAdd: 1, failures: true },
  },
  {
    id: 'kvpool',
    name: 'KV-cache pooling',
    pitch: 'The switch pools KV cache across the rack, like a memory fabric.',
    upside: 'Serving GPUs share KV memory: decode batch ×2.',
    downside: 'Every serving GPU now moves KV cache over the training fabric, and a congested fabric slows serving.',
    play: 'The train/serve split is the puzzle: serving earns more but competes for uplinks.',
    fx: { batchMult: 2, kvPool: true },
  },
];

export const DESIGN_BY_ID: Record<string, AsicDesign> = Object.fromEntries(DESIGNS.map((d) => [d.id, d]));

const NO_FX: DesignFx = {};

/** This generation's design, or null for the reference design (generation 1). */
export function designOf(s: GameState): AsicDesign | null {
  const id = s.prestige.design;
  return id ? (DESIGN_BY_ID[id] ?? null) : null;
}

export function designFx(s: GameState): DesignFx {
  return designOf(s)?.fx ?? NO_FX;
}

/** Highest optics tier buyable this generation. */
export function maxOpticsTier(s: GameState): number {
  return Math.max(0, maxLinkTier(s.prestige.generation) + (designFx(s).opticsTierAdd ?? 0));
}

export const OFFERS_PER_REFRESH = 3;

function hash(a: number, b: number): number {
  let h = (a ^ Math.imul(b + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * The designs on offer for the next generation: fixed per save and generation
 * (reopening the dialog doesn't reroll), never the design you have now.
 */
export function designOffers(s: GameState): AsicDesign[] {
  const pool = DESIGNS.filter((d) => d.id !== s.prestige.design);
  let h = hash(s.prestige.seed >>> 0, s.prestige.generation);
  const out: AsicDesign[] = [];
  while (out.length < OFFERS_PER_REFRESH && pool.length > 0) {
    out.push(pool.splice(h % pool.length, 1)[0]);
    h = hash(h, out.length);
  }
  return out;
}
