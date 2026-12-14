/**
 * Cluster scale. Every three generations the build may climb one fabric stage
 * further: leaf-spine (≈1k GPUs) → pods (≈10k) → campus (≈100k) → region
 * (≈1M) → continent (≈10M) → planet (≈100M). Each stage ships GPUs in lots ten
 * times bigger and adds a switching layer on top of the last, with its own
 * oversubscription and its own twist.
 */
import { K } from '../constants';
import type { GameState } from '../state';

export interface StageDef {
  /** Fabric header. */
  title: string;
  /** Short name for logs and asides. */
  short: string;
  /** Upgrade id that adds ports at this stage. */
  portItem: string;
  /** What one port purchase adds. */
  group: string;
  /** Rough cluster size this stage is built for. */
  scale: string;
}

export const STAGES: StageDef[] = [
  { title: 'TOP-OF-RACK SWITCH', short: 'ToR', portItem: 'portLicense', group: 'port', scale: '8 GPUs' },
  { title: 'CHASSIS SWITCH', short: 'chassis', portItem: 'lineCard', group: 'line card', scale: '100 GPUs' },
  { title: 'LEAF-SPINE FABRIC', short: 'leaf-spine', portItem: 'leaf', group: 'leaf', scale: '1k GPUs' },
  { title: 'PODS · SUPER-SPINE', short: 'pods', portItem: 'pod', group: 'pod', scale: '10k GPUs' },
  { title: 'CAMPUS · CORE', short: 'campus', portItem: 'building', group: 'building', scale: '100k GPUs' },
  { title: 'REGION · DCI', short: 'region', portItem: 'campus', group: 'campus', scale: '1M GPUs' },
  { title: 'CONTINENT · LONG-HAUL', short: 'continent', portItem: 'region', group: 'region', scale: '10M GPUs' },
  { title: 'PLANET · SUBSEA', short: 'planet', portItem: 'continent', group: 'continent', scale: '100M GPUs' },
];

export interface LayerDef {
  /** 1 = leaf uplinks to spines; 2 = pod uplinks to super-spines; … */
  level: number;
  /** One switch plane at this layer. */
  module: string;
  /** Upgrade id that adds a plane (level 1: fabricModule / spine). */
  item: string;
  /** What hangs below: leaf, pod, building, … */
  child: string;
  /** Abbreviation for drawn labels. */
  abbr: string;
}

/** Layers above the leaves, level 2 up (index = level − 2). */
export const UPPER_LAYERS: LayerDef[] = [
  { level: 2, module: 'Super-spine plane', item: 'superSpine', child: 'pod', abbr: 'SS' },
  { level: 3, module: 'Campus core plane', item: 'campusCore', child: 'building', abbr: 'C' },
  { level: 4, module: 'DCI line system', item: 'dci', child: 'campus', abbr: 'DCI' },
  { level: 5, module: 'Long-haul route', item: 'longHaul', child: 'region', abbr: 'LH' },
  { level: 6, module: 'Subsea cable', item: 'subsea', child: 'continent', abbr: 'SUB' },
];

/** Scale tier of a generation: 0 = leaf-spine, 1 = pods, … */
export function scaleTier(gen: number): number {
  return Math.min(K.scale.maxStage - 2, Math.floor((gen - 1) / K.scale.gensPerTier));
}

/** Token multiplier for capabilities gated at scale tier t. */
export function tierTokens(t: number): number {
  const T = K.scale.tierTokens;
  return T[Math.max(0, Math.min(T.length - 1, t))];
}

/** Highest fabric stage a generation may build. */
export function maxStage(gen: number): number {
  return 2 + scaleTier(gen);
}

/** First generation that reaches stage `stage`. */
export function stageGen(stage: number): number {
  return Math.max(1, (stage - 2) * K.scale.gensPerTier + 1);
}

/**
 * Capabilities needed before a stage past leaf-spine can be built: the model
 * has to be good enough to plan it. Pods need 8 (Long-horizon agents), campus
 * 11, region 14, continent 17, planet 20: the capabilities right before the
 * ones scaled for that cluster size.
 */
export function stageCaps(stage: number): number {
  return stage <= 2 ? 0 : K.prestige.firstGate - 1 + (stage - 2) * K.scale.gensPerTier;
}

/** GPUs per GPU purchase at the current stage. */
export function gpuUnit(s: GameState): number {
  return K.scale.unit[s.fabric.stage] ?? 1;
}

/** Topmost switching level at a stage (0 = ToR, 1 = spines, 2 = super-spines, …). */
export function topLevel(stage: number): number {
  return stage <= 0 ? 0 : stage <= 2 ? 1 : stage - 1;
}

/** Planes installed at upper level L (≥ 2). */
export function upperModules(s: GameState, L: number): number {
  return s.fabric.upper[L - 2] ?? 0;
}

/** The upgrade that adds planes at level L, for the current stage. */
export function layerItem(s: GameState, L: number): string {
  if (L <= 1) return s.fabric.stage === 1 ? 'fabricModule' : 'spine';
  return UPPER_LAYERS[L - 2].item;
}

/** Name of one plane at level L, for the current stage. */
export function layerModuleName(s: GameState, L: number): string {
  if (L <= 1) return s.fabric.stage === 1 ? 'fabric module' : 'spine';
  return UPPER_LAYERS[L - 2].module.toLowerCase();
}

/** Name of what hangs below level L (line card, leaf, pod, …). */
export function layerChildName(s: GameState, L: number): string {
  if (L <= 1) return s.fabric.stage === 1 ? 'line card' : 'leaf';
  return UPPER_LAYERS[L - 2].child;
}

export function portItem(stage: number): string {
  return STAGES[stage].portItem;
}

/** Fiber and subsea cuts happen once the cluster spans continents. */
export function cutsPossible(s: GameState): boolean {
  return s.fabric.stage >= 6;
}

/**
 * Demand multiplier for a model with `caps` capabilities: each capability that
 * unlocks a bigger fabric stage (stageCaps) brings the users to fill it.
 */
export function demandTierMult(caps: number): number {
  let t = 0;
  while (t + 3 <= K.scale.maxStage && caps >= stageCaps(t + 3)) t++;
  return K.scale.tierDemand[Math.min(t, K.scale.tierDemand.length - 1)];
}
