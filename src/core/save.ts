/**
 * Versioned save format.
 *
 *   envelope = { v: SAVE_VERSION, savedAt: <epoch ms>, state: <serialized GameState> }
 *
 * Loading runs migrations v → v+1 until current, then deep-merges onto a fresh
 * initialState so fields added later get defaults. Export strings are
 * "LR1:" + base64(JSON).
 */
import { K } from './constants';
import { N } from './num';
import type { GameState } from './state';
import { initialState } from './state';

export const SAVE_VERSION = 4;
export const SAVE_KEY = 'line-rate-save';
const EXPORT_PREFIX = 'LR1:';

export interface SaveEnvelope {
  v: number;
  savedAt: number;
  state: unknown;
}

export type Migration = (state: any) => any;

/**
 * migrations[v] upgrades a v-format state to v+1. When the state shape changes,
 * bump SAVE_VERSION and add an entry here, e.g.
 *   1: (st) => ({ ...st, newField: deriveFrom(st) }),
 * Fields that only need a default don't need a migration: mergeDefaults fills them.
 */
export const MIGRATIONS: Record<number, Migration> = {
  // v1 → v2: uplinks were an aggregate link count (6 per fabric module, 16 per
  // spine); now the fabric counts modules, each wired to every line card / leaf.
  // The single "serving" tier split into batching and KV-cache tiers.
  1: (st) => {
    const f = st.fabric ?? {};
    const up = Number(f.uplinks) || 0;
    const stage = Number(f.stage) || 0;
    const modules =
      stage === 1 ? Math.min(12, Math.max(2, Math.round(up / 6))) : stage === 2 ? Math.min(12, Math.max(2, Math.round(up / 16))) : 0;
    const { uplinks: _drop, ...fabric } = f;
    const levels = { ...(st.levels ?? {}) };
    const serving = Number(levels.serving) || 0;
    delete levels.serving;
    if (serving > 0) levels.batching = 1;
    if (serving > 1) levels.kvcache = serving - 1;
    // Module purchases now index costs from 0 per stage.
    if (stage === 1) levels.fabricModule = Math.max(0, modules - 2);
    if (stage === 2) levels.spine = Math.max(0, modules - 2);
    return { ...st, fabric: { ...fabric, modules }, levels };
  },
  // v2 → v3: each refresh is a switch ASIC (one more optics tier) and brings a
  // new accelerator to buy in-run; the multiplier became algorithmic
  // efficiency (training only) compounding ×3 per refresh. Link tiers gained
  // 50G and 200G, so optics levels move to the same speed. Past generations
  // get placeholder history entries.
  2: (st) => {
    const OLD_SPEEDS = [10, 25, 100, 400, 800, 1600];
    const NEW_SPEEDS = [10, 25, 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600];
    const levels = { ...(st.levels ?? {}) };
    const optics = Number(levels.optics) || 0;
    const speed = OLD_SPEEDS[Math.min(optics, OLD_SPEEDS.length - 1)];
    levels.optics = Math.max(0, NEW_SPEEDS.indexOf(speed));
    const p = st.prestige ?? {};
    const gen = Math.max(1, Number(p.generation) || 1);
    const history = [];
    for (let g = 1; g < gen; g++) history.push({ gen: g, time: null, caps: null, loss: null, gainedMult: Math.pow(3, g) });
    const { maxLinkTier: _drop, ...rest } = p;
    levels.accel = Math.max(0, gen - 2);
    return { ...st, levels, prestige: { ...rest, generation: gen, multiplier: Math.pow(3, gen - 1), history } };
  },
  // v3 → v4: refreshes pay research points. Generations already finished pay
  // the one point each that refreshing at the gate gives now.
  3: (st) => {
    const p = st.prestige ?? {};
    const points = K.research.perRefresh * Math.max(0, (Number(p.generation) || 1) - 1);
    return { ...st, prestige: { ...p, research: { points, owned: {} } } };
  },
};

const NUM_PATHS: (string[])[] = [['money'], ['tokens'], ['lifetimeTokens'], ['stats', 'bestTokens']];

function mapNums(obj: any, fn: (v: any) => any): any {
  for (const path of NUM_PATHS) {
    let o = obj;
    for (let i = 0; i < path.length - 1; i++) o = o?.[path[i]];
    const k = path[path.length - 1];
    if (o && k in o) o[k] = fn(o[k]);
  }
  return obj;
}

export function serialize(s: GameState, savedAt: number): string {
  const copy = mapNums(structuredClone(s), N.toJSON);
  const env: SaveEnvelope = { v: SAVE_VERSION, savedAt, state: copy };
  return JSON.stringify(env);
}

function isObj(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** Fill missing keys from defaults, recursively for plain objects. */
function mergeDefaults(def: any, val: any): any {
  if (!isObj(def) || !isObj(val)) return val === undefined ? def : val;
  const out: Record<string, any> = { ...val };
  for (const k of Object.keys(def)) out[k] = mergeDefaults(def[k], val[k]);
  return out;
}

export function migrate(
  env: SaveEnvelope,
  migrations: Record<number, Migration> = MIGRATIONS,
  target = SAVE_VERSION,
): unknown {
  if (env.v > target) throw new Error(`Save is from a newer version (v${env.v} > v${target})`);
  let st = env.state;
  for (let v = env.v; v < target; v++) {
    const m = migrations[v];
    if (!m) throw new Error(`No migration from save v${v}`);
    st = m(st);
  }
  return st;
}

export function deserialize(json: string): { state: GameState; savedAt: number } {
  const env = JSON.parse(json) as SaveEnvelope;
  if (!isObj(env) || typeof env.v !== 'number' || !isObj(env.state)) throw new Error('Not a Line Rate save');
  const migrated = migrate(env);
  const merged = mergeDefaults(initialState(), migrated) as GameState;
  mapNums(merged, N.fromJSON);
  if (!Array.isArray(merged.lossHistory)) merged.lossHistory = [];
  return { state: merged, savedAt: typeof env.savedAt === 'number' ? env.savedAt : Date.now() };
}

function b64encode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64decode(b64: string): string {
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function exportString(s: GameState, savedAt: number): string {
  return EXPORT_PREFIX + b64encode(serialize(s, savedAt));
}

export function importString(str: string): { state: GameState; savedAt: number } {
  const t = str.trim();
  if (!t.startsWith(EXPORT_PREFIX)) throw new Error('Not a Line Rate export string');
  return deserialize(b64decode(t.slice(EXPORT_PREFIX.length)));
}
