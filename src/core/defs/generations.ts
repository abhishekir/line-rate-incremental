/**
 * Platform generations. Each refresh (prestige) tapes out a new switch ASIC:
 * one more optics tier, ×2 bandwidth per port. Each generation also brings a
 * new accelerator you buy mid-run (×2 compute, ×1.5 HBM per GPU).
 *
 * The two leapfrog inside every generation: the new switch starts with
 * headroom, the new accelerator eats it, and you finish network-bound, which
 * is what the next switch ASIC fixes. Each generation must also reach one
 * capability further before it can refresh, and algorithmic efficiency
 * carries over and compounds.
 */
import { K } from '../constants';
import { CAPABILITIES } from './capabilities';
import { maxStage, STAGES } from './scale';

export interface GenerationName {
  name: string;
  /** Short story line for the generation popover. */
  motto: string;
}

/** Codenames, in order. After the list runs out they repeat with a numeral. */
export const GENERATION_NAMES: GenerationName[] = [
  { name: 'Aquamarine', motto: 'One rack, a top-of-rack switch and a model that babbles.' },
  { name: 'Cobalt', motto: 'Twice the bandwidth per port, until the new GPUs arrive.' },
  { name: 'Rhodolite', motto: 'The fabric catches up; the accelerators pull ahead again.' },
  { name: 'Topaz', motto: 'Every port doubles. So does every GPU.' },
  { name: 'Opal', motto: 'Bigger models, bigger KV caches, faster everything.' },
  { name: 'Peridot', motto: 'Faster SerDes, hungrier accelerators.' },
  { name: 'Obsidian', motto: 'Compute keeps doubling. So must everything that feeds it.' },
];

const ROMAN = ['', '', ' II', ' III', ' IV', ' V', ' VI', ' VII', ' VIII', ' IX', ' X'];

export function generationName(gen: number): string {
  const n = GENERATION_NAMES.length;
  const i = (gen - 1) % n;
  const cycle = Math.floor((gen - 1) / n) + 1;
  return GENERATION_NAMES[i].name + (ROMAN[cycle] ?? ` ${cycle}`);
}

export function generationMotto(gen: number): string {
  return GENERATION_NAMES[(gen - 1) % GENERATION_NAMES.length].motto;
}

/** Highest optics tier this generation's switch ASIC drives. */
export function maxLinkTier(gen: number): number {
  return Math.min(K.linkSpeeds.length - 1, K.baseMaxLinkTier + gen - 1);
}

/** Optics tier a new build starts at: a couple of tiers below the top, never below 10G. */
export function startLinkTier(gen: number): number {
  return Math.max(0, maxLinkTier(gen) - K.prestige.tiersPerRun);
}

/** Newest accelerator (level of the `accel` upgrade) this generation can buy. */
export function maxAccel(gen: number): number {
  return gen - 1;
}

/** Accelerator a new build starts with: last generation's. */
export function startAccel(gen: number): number {
  return Math.max(0, gen - 2);
}

/** Name of accelerator level `lvl` (0 = the original GPU). */
export function accelName(lvl: number): string {
  return lvl === 0 ? 'Base GPU' : `${generationName(lvl + 1)} GPU`;
}

/** Capabilities needed before generation `gen` can refresh: one more each time. */
export function gateCaps(gen: number): number {
  return Math.min(CAPABILITIES.length, K.prestige.firstGate + gen - 1);
}

export function gateCapability(gen: number) {
  return CAPABILITIES[gateCaps(gen) - 1];
}

export function linkLabel(gbps: number): string {
  if (gbps >= 1e6) return `${+(gbps / 1e6).toFixed(1)}P`;
  return gbps >= 1000 ? `${+(gbps / 1000).toFixed(1)}T` : `${gbps}G`;
}

export function tierLabel(tier: number): string {
  return linkLabel(K.linkSpeeds[Math.min(tier, K.linkSpeeds.length - 1)]);
}

/** What generation `gen`'s platform is, in one line. */
export function generationSummary(gen: number): string {
  if (gen <= 1) return `Ports up to ${tierLabel(maxLinkTier(gen))}. The original GPU.`;
  const st = STAGES[maxStage(gen)];
  return (
    `Switch ASIC: ports up to ${tierLabel(maxLinkTier(gen))}. ` +
    `Accelerator: ${accelName(maxAccel(gen))} (×${fmtMult(Math.pow(K.prestige.computeGain, maxAccel(gen)))} compute vs. the original). ` +
    `Cluster: up to ${st.short} scale (≈${st.scale}).`
  );
}

function fmtMult(x: number): string {
  return x >= 100 ? x.toFixed(0) : String(+x.toFixed(2));
}
