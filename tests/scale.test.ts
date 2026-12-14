import { describe, expect, it } from 'vitest';
import {
  buy,
  buyBlocker,
  derive,
  failuresPossible,
  gpuLotCost,
  gpuUnit,
  initialState,
  K,
  level,
  maxStage,
  N,
  portItem,
  stageCaps,
  stageGen,
  step,
  UPGRADE_BY_ID,
  type GameState,
} from '../src/core';

/** A full leaf-spine fabric (≥ 512 ports) with every port filled, in generation `gen`. */
function leafSpine(gen: number, caps = 20): GameState {
  const s = initialState(3);
  s.money = N.of(1e60);
  s.caps = caps;
  s.prestige.generation = gen;
  buy(s, 'scheduler');
  buy(s, 'portLicense', 6);
  buy(s, 'topology');
  buy(s, 'lineCard', 5);
  buy(s, 'topology');
  while (s.fabric.ports < K.scale.nextAt[2]) expect(buy(s, 'leaf')).toBe(1);
  buy(s, 'gpu', s.fabric.ports - level(s, 'gpu'));
  return s;
}

const topologyOpen = (s: GameState) => UPGRADE_BY_ID.topology.unlocked(s);

describe('scale tiers', () => {
  it('opens one fabric stage every three generations', () => {
    expect([1, 3, 4, 6, 7, 10, 13, 16, 30].map(maxStage)).toEqual([2, 2, 3, 3, 4, 5, 6, 7, 7]);
    for (let st = 3; st <= K.scale.maxStage; st++) expect(maxStage(stageGen(st))).toBe(st);
    expect([3, 4, 5, 6, 7].map(stageCaps)).toEqual([8, 11, 14, 17, 20]);
  });

  it('gates pods on generation, capability and ports', () => {
    expect(topologyOpen(leafSpine(3))).toBe(false); // generation 3: leaf-spine is the top
    expect(topologyOpen(leafSpine(4, stageCaps(3) - 1))).toBe(false);
    expect(topologyOpen(leafSpine(4, stageCaps(3)))).toBe(true);
  });

  it('climbing to pods rounds ports to whole pods, adds super-spine planes and ships GPUs by the rack', () => {
    const s = leafSpine(4);
    const gpus = level(s, 'gpu');
    const oneGpu = gpuLotCost(s);
    expect(buy(s, 'topology')).toBe(1);
    expect(s.fabric.stage).toBe(3);
    expect(s.fabric.ports % K.ports[3].per).toBe(0);
    expect(s.fabric.upper).toEqual([K.upper[0].start]);
    expect(gpuUnit(s)).toBe(10);
    // The price index restarts in lots: ten GPUs now cost far less than one did.
    expect(gpuLotCost(s)).toBeLessThan(oneGpu);
    expect(buy(s, 'gpu')).toBe(1);
    expect(level(s, 'gpu')).toBe(gpus + 10);
    // A lot needs ten free ports.
    buy(s, 'gpu', 1e6);
    expect(s.fabric.ports - level(s, 'gpu')).toBeLessThan(10);
    expect(buyBlocker(s, 'gpu')).toBe('No free switch port');
    expect(buy(s, 'pod')).toBe(1);
    expect(buyBlocker(s, 'gpu')).toBeNull();
  });

  it('loads the super-spine only once a second pod lights up; planes and hierarchical all-reduce relieve it', () => {
    const s = leafSpine(4);
    buy(s, 'topology');
    const ss = () => derive(s).layers.find((l) => l.level === 2)!;
    expect(ss().lit).toBe(1);
    expect(ss().u).toBe(0);
    buy(s, 'pod');
    buy(s, 'gpu', 1e6);
    expect(ss().lit).toBe(2);
    const u0 = ss().u;
    expect(u0).toBeGreaterThan(0);
    buy(s, 'superSpine');
    expect(ss().u).toBeCloseTo((u0 * 2) / 3, 6); // 2 → 3 planes
    const u1 = ss().u;
    buy(s, 'hierAllreduce');
    expect(ss().u).toBeCloseTo(u1 * 0.6, 6);
  });

  it('cuts long-haul routes at continent scale; diverse paths halve the damage', () => {
    const s = leafSpine(13);
    for (let st = 3; st <= 6; st++) {
      expect(buy(s, 'topology')).toBe(1);
      const item = portItem(st);
      if (st < 6) while (s.fabric.ports < K.scale.nextAt[st]) expect(buy(s, item)).toBe(1);
      else buy(s, item);
      buy(s, 'gpu', 1e6);
    }
    expect(s.fabric.stage).toBe(6);
    expect(failuresPossible(s)).toBe(true);
    const lh = () => derive(s).layers.find((l) => l.level === 5)!;
    expect(lh().u).toBeGreaterThan(0);
    const healthy = lh().cap;
    s.nextFailureAt = s.time;
    step(s, 0.1);
    expect(s.failure?.level).toBe(5);
    const planes = s.fabric.upper[3];
    expect(lh().cap).toBeCloseTo((healthy * (planes - 1)) / planes, 3);
    buy(s, 'diversePaths');
    expect(lh().cap).toBeCloseTo((healthy * (planes - 0.5)) / planes, 3);
  });
});
