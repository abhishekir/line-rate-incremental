import { describe, expect, it } from 'vitest';
import { buy, derive, fitServingShare, initialState, K, level, N, setServingShare, TOPOLOGY, type GameEvent, type GameState } from '../src/core';
import { TabGuard, type KV } from '../src/ui/tabGuard';

/** Pods with 12 spines each and the minimum super-spine planes: the super-spines run hottest. */
function podsSuperSpineBound(): GameState {
  const s = initialState(3);
  s.money = N.of(1e60);
  s.caps = 20;
  s.prestige.generation = 4;
  buy(s, 'scheduler');
  buy(s, 'portLicense', 6);
  buy(s, 'topology');
  buy(s, 'lineCard', 5);
  buy(s, 'topology');
  while (s.fabric.ports < K.scale.nextAt[2]) buy(s, 'leaf');
  buy(s, 'topology'); // pods
  buy(s, 'pod', 6);
  buy(s, 'gpu', 1e6);
  buy(s, 'spine', 20);
  setServingShare(s, 0.25);
  return s;
}

describe('Fit training to fabric', () => {
  it('fits the hottest layer, even when it is above the leaves', () => {
    const s = podsSuperSpineBound();
    const d = derive(s);
    expect(d.bottleneck).toBe('fabric');
    expect(d.hotLevel).toBeGreaterThanOrEqual(2);
    expect(d.uFabric).toBeGreaterThan(d.uOpt);
    const share = fitServingShare(s)!;
    // Over the target, the fix serves more (trains less); the old leaf-only
    // formula went the other way.
    expect(share).toBeGreaterThan(0.25);
    setServingShare(s, share);
    const after = derive(s);
    expect(after.uFabric).toBeLessThanOrEqual(d.uOpt + 1e-6);
    expect(after.uFabric).toBeGreaterThan(d.uOpt - 0.01);
  });

  it('matches the leaf-uplink answer when the leaves are the bottleneck', () => {
    const s = podsSuperSpineBound();
    s.fabric.stage = 2; // one leaf-spine fabric: only the leaf layer
    s.fabric.ports = K.scale.nextAt[2];
    s.levels.gpu = s.fabric.ports;
    s.fabric.modules = 2;
    setServingShare(s, 0.25);
    const d = derive(s);
    expect(d.bottleneck).toBe('fabric');
    expect(d.hotLevel).toBe(1);
    // The closed form the button used before: leaf uplink load = uOpt.
    const perGpu = (d.uOpt * d.switchUplinkCap) / (1 + d.imbalance) / Math.min(d.gpus, d.portsPerSwitch);
    const closed = (d.gpuRate - perGpu) / d.gpuRate;
    expect(fitServingShare(s)).toBeCloseTo(closed, 6);
  });
});

describe('purchase log', () => {
  it('names the tier that was bought, not the next one', () => {
    const s = initialState(1);
    s.money = N.of(1e12);
    s.caps = 20;
    buy(s, 'portLicense', 6);
    const evs: GameEvent[] = [];
    expect(buy(s, 'topology', 1, evs)).toBe(1);
    expect(s.fabric.stage).toBe(1);
    const e = evs.find((x) => x.type === 'purchase');
    expect(e && e.type === 'purchase' && e.name).toBe(TOPOLOGY[0].name);
    expect(level(s, 'topology')).toBe(1);
  });
});

/** localStorage shared by several tabs: a write raises `storage` in the other tabs. */
class Browser {
  data = new Map<string, string>();
  tabs: { id: string; guard: TabGuard }[] = [];
  kv(id: string): KV {
    return {
      getItem: (k) => this.data.get(k) ?? null,
      setItem: (k, v) => {
        this.data.set(k, v);
        for (const t of this.tabs) if (t.id !== id) t.guard.event(k, v);
      },
    };
  }
}

/** A game tab: in-memory GPUs, saved through the guard like App.save(). */
class Tab {
  gpus = 1;
  reloads = 0;
  stopped = false;
  guard: TabGuard;
  constructor(
    private b: Browser,
    readonly id: string,
    clock: { t: number },
  ) {
    this.guard = new TabGuard(
      b.kv(id),
      { save: 'save', owner: 'owner' },
      { flush: () => this.save(), stale: () => (this.stopped = true), newer: () => this.reload() },
      id,
      () => clock.t,
    );
    b.tabs.push({ id, guard: this.guard });
    this.open();
  }
  private open(): void {
    const raw = this.b.data.get('save');
    const env = raw ? JSON.parse(raw) : null;
    this.gpus = env?.gpus ?? 1;
    this.guard.start(env?.savedAt ?? 0);
  }
  reload(): void {
    this.reloads++;
    this.stopped = false;
    this.guard.stale = false;
    this.open();
  }
  save(): void {
    if (!this.guard.canWrite()) return;
    const at = this.guard.nextSavedAt();
    this.b.kv(this.id).setItem('save', JSON.stringify({ savedAt: at, gpus: this.gpus }));
    this.guard.wrote(at);
  }
  close(): void {
    this.save();
    this.b.tabs = this.b.tabs.filter((t) => t.id !== this.id);
  }
}

describe('one tab writes the save', () => {
  it('a stale tab cannot erase newer progress (review scenario)', () => {
    const b = new Browser();
    const clock = { t: 1000 };
    const a = new Tab(b, 'A', clock);
    a.save();
    clock.t += 5000;
    const tb = new Tab(b, 'B', clock); // B opens: A hands over and stops
    expect(a.stopped).toBe(true);
    expect(tb.stopped).toBe(false);
    // The review's steps, in the other order of ownership: the owner buys and
    // saves, the stale tab tries to save its older state.
    clock.t += 5000;
    tb.gpus = 2;
    tb.save();
    tb.close();
    clock.t += 5000;
    a.save();
    const c = new Tab(b, 'C', clock);
    expect(c.gpus).toBe(2);
  });

  it('hands the newest state to a tab that opens later', () => {
    const b = new Browser();
    const clock = { t: 1000 };
    const a = new Tab(b, 'A', clock);
    a.save();
    a.gpus = 5; // unsaved progress in A
    clock.t += 3000;
    const c = new Tab(b, 'C', clock);
    // A flushed its 5 GPUs on the claim; C reloaded from them.
    expect(a.stopped).toBe(true);
    expect(c.reloads).toBe(1);
    expect(c.gpus).toBe(5);
  });

  it('"Play here" takes the save back the same way', () => {
    const b = new Browser();
    const clock = { t: 1000 };
    const a = new Tab(b, 'A', clock);
    clock.t += 1000;
    const c = new Tab(b, 'C', clock);
    c.gpus = 9;
    clock.t += 10000;
    a.guard.claim(); // A: Play here
    expect(c.stopped).toBe(true);
    a.reload();
    expect(a.gpus).toBe(9);
    c.gpus = 1;
    c.save();
    expect(JSON.parse(b.data.get('save')!).gpus).toBe(9);
  });

  it('stops rather than reloading when an unguarded tab keeps saving', () => {
    const b = new Browser();
    const clock = { t: 1000 };
    const a = new Tab(b, 'A', clock);
    clock.t += 60000;
    b.data.set('save', JSON.stringify({ savedAt: clock.t, gpus: 3 })); // an old version of the game
    a.guard.event('save', b.data.get('save')!);
    expect(a.reloads).toBe(0);
    expect(a.stopped).toBe(true);
  });
});
