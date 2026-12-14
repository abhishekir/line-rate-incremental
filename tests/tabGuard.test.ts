import { describe, expect, it } from 'vitest';
import { type KV, openStorage, QUIET_MS, TabGuard } from '../src/ui/tabGuard';

const KEYS = { save: 'save', owner: 'owner', token: 'handoff' };

interface Write {
  seq: number;
  key: string;
  value: string;
}

/**
 * localStorage as Chromium delivers it. Writes happen in one global order.
 * Each page reads its own copy, which takes other pages' writes only when
 * their events arrive: in order, but as late as the test likes. A page's own
 * write wins over older writes still on their way to it.
 */
class Browser {
  data = new Map<string, string>();
  seq = 0;
  /** Milliseconds: one per write, plus whatever a test lets pass. */
  clock = 1000;
  pages: Page[] = [];
  /** Every item any page made while it owned the save. */
  made: string[] = [];
  /** A page reloaded while waiting for a hand-off. */
  reloadedWaiting = false;

  write(from: Page, key: string, value: string): void {
    const w = { seq: ++this.seq, key, value };
    this.clock++;
    this.data.set(key, value);
    for (const p of this.pages) if (p !== from) p.inbox.push(w);
  }

  stored(): string[] {
    return JSON.parse(this.data.get('save') ?? '{"items":[]}').items;
  }

  owners(): Page[] {
    return this.pages.filter((p) => p.guard.role === 'owner');
  }

  /** Events still on their way to some page. */
  inFlight(): boolean {
    return this.pages.some((p) => p.inbox.length > 0);
  }

  /** Deliver every event, finish every reload, let every timer run. */
  settle(): void {
    for (let guard = 0; guard < 10000; guard++) {
      const p = this.pages.find((x) => x.inbox.length) ?? this.pages.find((x) => x.reloading) ?? this.pages.find((x) => x.timers.length);
      if (!p) return;
      if (p.inbox.length) p.deliver();
      else if (p.reloading) p.tab.reload();
      else p.fire();
    }
    throw new Error('did not settle');
  }
}

/** A browser tab: its session storage outlives the pages loaded in it. */
class Tab {
  session = new Map<string, string>();
  page: Page;
  private loads = 0;
  constructor(
    readonly b: Browser,
    readonly name: string,
    snapshot?: Map<string, string>,
  ) {
    this.page = new Page(this, `${name}${++this.loads}`, snapshot);
  }
  /** location.reload(): pagehide, then a new page. */
  reload(): void {
    if (this.page.guard.role === 'waiting') this.b.reloadedWaiting = true;
    this.page.unload();
    this.page = new Page(this, `${this.name}${++this.loads}`);
  }
}

/** One page load: the game's in-memory state is a list of items. */
class Page {
  view: Map<string, string>;
  inbox: Write[] = [];
  timers: { fn: () => void; ms: number }[] = [];
  items: string[];
  reloading = false;
  /** The "waiting for your other tab" dialog is up. */
  asked = false;
  alive = true;
  guard: TabGuard;
  private own = new Map<string, number>();
  private savedBody: string;
  private count = 0;

  constructor(
    readonly tab: Tab,
    id: string,
    snapshot?: Map<string, string>,
  ) {
    const b = tab.b;
    // A new page reads storage as it is now (or, to model two pages loading
    // at once, as it was a moment ago).
    this.view = new Map(snapshot ?? b.data);
    b.pages.push(this);
    const kv: KV = {
      getItem: (k) => this.view.get(k) ?? null,
      setItem: (k, v) => {
        this.view.set(k, v);
        b.write(this, k, v);
        this.own.set(k, b.seq);
      },
    };
    const session: KV = {
      getItem: (k) => tab.session.get(k) ?? null,
      setItem: (k, v) => void tab.session.set(k, v),
    };
    this.guard = new TabGuard(
      kv,
      session,
      KEYS,
      {
        flush: (force) => {
          if (force || JSON.stringify(this.items) !== this.savedBody) this.save();
        },
        stale: () => {},
        adopt: () => (this.reloading = true),
        ready: () => (this.asked = false),
        waiting: () => (this.asked = true),
      },
      id,
      () => b.clock,
      (fn, ms) => void this.timers.push({ fn, ms }),
    );
    const env = JSON.parse(this.view.get('save') ?? 'null');
    this.items = env?.items ?? [];
    this.savedBody = JSON.stringify(this.items);
    this.guard.start(env?.savedAt ?? 0);
  }

  /** Make progress, as the game does only while this tab owns the save. */
  play(): void {
    if (!this.alive || this.guard.role !== 'owner') return;
    const item = `${this.guard.id}.${this.count++}`;
    this.items.push(item);
    this.tab.b.made.push(item);
  }

  /** App.save(): autosave, the Menu, hiding the tab. */
  save(): void {
    if (!this.alive || !this.guard.canWrite()) return;
    const at = this.guard.nextSavedAt();
    this.view.set('save', JSON.stringify({ savedAt: at, items: this.items }));
    this.tab.b.write(this, 'save', JSON.stringify({ savedAt: at, items: this.items }));
    this.own.set('save', this.tab.b.seq);
    this.guard.wrote(at);
    this.savedBody = JSON.stringify(this.items);
  }

  deliver(): void {
    const w = this.inbox.shift();
    if (!w) return;
    if ((this.own.get(w.key) ?? 0) < w.seq) this.view.set(w.key, w.value);
    this.guard.event(w.key);
  }

  /**
   * Let time pass for this page's oldest timer. The model's one assumption
   * about timing: the short pause after a fresh release outlasts delivery, so
   * it ends only once every event already sent has arrived. Every other timer
   * may fire at any moment.
   */
  fire(): void {
    const t = this.timers[0];
    if (!t || (t.ms <= QUIET_MS && this.tab.b.inFlight())) return;
    this.timers.shift();
    t.fn();
  }

  /** The player closes the tab. */
  close(): void {
    if (!this.alive) return;
    this.unload();
  }

  /** pagehide. */
  unload(): void {
    this.guard.leave();
    this.gone();
  }

  /** The tab crashed: no pagehide. */
  crash(): void {
    this.gone();
  }

  private gone(): void {
    this.alive = false;
    this.tab.b.pages = this.tab.b.pages.filter((p) => p !== this);
  }
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('one tab writes the save', () => {
  it('waits for a late hand-off instead of saving over it (review scenario)', () => {
    const b = new Browser();
    const a = new Tab(b, 'A').page;
    a.play(); // one GPU
    a.save();
    a.play(); // a second GPU, not saved yet
    const tb = new Tab(b, 'B');
    expect(tb.page.guard.role).toBe('waiting');
    // B opens the Menu (which saves) before A hears of B's claim.
    tb.page.save();
    expect(b.stored()).toHaveLength(1);
    expect(tb.page.guard.canWrite()).toBe(false);
    // B waits long enough to ask; nobody answers yet.
    tb.page.fire();
    expect(tb.page.asked).toBe(true);
    // A hears the claim: hands over both GPUs and stops.
    while (a.inbox.length) a.deliver();
    expect(a.guard.role).toBe('stale');
    expect(b.stored()).toHaveLength(2);
    // B hears the hand-off and starts over from it.
    b.settle();
    expect(tb.page.items).toHaveLength(2);
    expect(tb.page.guard.role).toBe('owner');
    expect(tb.page.asked).toBe(false);
    tb.page.close();
    a.save();
    expect(new Tab(b, 'C').page.items).toHaveLength(2);
  });

  it('opens without asking after the owner tab was closed or reloaded', () => {
    const b = new Browser();
    const a = new Tab(b, 'A');
    a.page.play();
    a.page.play();
    a.reload(); // pagehide writes the progress and frees the save
    b.settle();
    expect(a.page.guard.role).toBe('owner');
    expect(a.page.items).toHaveLength(2);
    a.page.play();
    a.page.close();
    // A moment later: a short pause, in case a claim A never saw is on its way.
    const c = new Tab(b, 'C').page;
    expect(c.guard.role).toBe('waiting');
    b.settle();
    expect(c.guard.role).toBe('owner');
    expect(c.asked).toBe(false);
    expect(c.items).toHaveLength(3);
    c.close();
    // Later on: straight away.
    b.clock += QUIET_MS + 1;
    const d = new Tab(b, 'D').page;
    expect(d.guard.role).toBe('owner');
    expect(d.items).toHaveLength(3);
  });

  it('asks before taking over from a tab that died, and only then writes', () => {
    const b = new Browser();
    const a = new Tab(b, 'A').page;
    a.play();
    a.save();
    a.crash();
    const c = new Tab(b, 'C').page;
    expect(c.guard.role).toBe('waiting');
    c.fire();
    expect(c.asked).toBe(true);
    c.guard.continueHere();
    expect(c.guard.role).toBe('owner');
    c.play();
    c.save();
    expect(b.stored()).toHaveLength(2);
  });

  it('a tab the browser froze after saving hands over without overwriting', () => {
    const b = new Browser();
    const a = new Tab(b, 'A').page;
    a.play();
    a.save(); // hidden: saved, then frozen with its events queued
    const c = new Tab(b, 'C').page;
    c.fire();
    c.guard.continueHere();
    c.play();
    c.save();
    while (a.inbox.length) a.deliver(); // A wakes up
    b.settle();
    expect(a.guard.role).toBe('stale');
    expect(c.guard.role).toBe('owner');
    expect(b.stored()).toEqual(c.items);
    expect(c.items).toHaveLength(2);
  });

  it('after "Continue here", the chosen tab wins over a late hand-off', () => {
    const b = new Browser();
    const a = new Tab(b, 'A').page;
    a.play();
    a.save();
    a.play(); // alive, with unsaved progress, but hearing nothing
    const c = new Tab(b, 'C').page;
    c.fire();
    expect(c.asked).toBe(true);
    c.guard.continueHere();
    c.play();
    c.save();
    a.deliver(); // A finally hears C's claim: flushes over C's save, then answers
    expect(a.guard.role).toBe('stale');
    expect(b.stored()).toEqual(a.items);
    b.settle();
    // C puts its own state back, as the dialog said it would.
    expect(b.owners()).toEqual([c]);
    expect(c.reloading).toBe(false);
    expect(b.stored()).toEqual(c.items);
    c.close();
    expect(new Tab(b, 'D').page.items).toEqual(c.items);
  });

  it('"Play here" takes the save back through the same hand-off', () => {
    const b = new Browser();
    const a = new Tab(b, 'A').page;
    const c = new Tab(b, 'C').page;
    b.settle();
    expect(a.guard.role).toBe('stale');
    c.play();
    c.play(); // unsaved in C
    a.guard.reclaim();
    expect(a.guard.role).toBe('waiting');
    b.settle();
    expect(c.guard.role).toBe('stale');
    const a2 = a.tab.page;
    expect(a2.guard.role).toBe('owner');
    expect(a2.items).toHaveLength(2);
  });

  it('two tabs loading at once settle on one owner', () => {
    const b = new Browser();
    const a = new Tab(b, 'A').page;
    a.play();
    a.close();
    const before = new Map(b.data);
    const tb = new Tab(b, 'B'); // both read storage before either claims
    const tc = new Tab(b, 'C', before);
    tb.page.play();
    b.settle();
    expect(b.owners()).toHaveLength(1);
    expect(b.pages.some((p) => p.guard.role === 'waiting')).toBe(false);
    // B's progress went to the tab that took over.
    expect(b.owners()[0].items).toEqual(expect.arrayContaining(tb.page.items));
    void tc;
  });

  it('stops rather than fighting a tab that ignores the protocol', () => {
    const b = new Browser();
    const a = new Tab(b, 'A').page;
    a.play();
    a.save();
    // An older build of the game writes the save directly.
    b.data.set('save', JSON.stringify({ savedAt: b.clock + 100, items: ['old'] }));
    a.view.set('save', b.data.get('save')!);
    a.guard.event('save');
    a.save();
    expect(b.stored()).toEqual(['old']);
    a.fire(); // no hand-off explains the newer save
    expect(a.guard.role).toBe('stale');
    expect(a.reloading).toBe(false);
  });

  /**
   * Random sessions: tabs open, reload, take the save back, play, save, and
   * hear each other's writes in any order. With `closing`, the player also
   * closes tabs, including ones mid hand-off.
   */
  function session(seed: number, closing: boolean): Browser {
    const r = rng(seed);
    const b = new Browser();
    const tabs = [new Tab(b, 'A')];
    tabs[0].page.play();
    tabs[0].page.save();
    const pick = <T>(xs: T[]): T | undefined => xs[Math.floor(r() * xs.length)];
    const trace = process.env.TRACE_SEED === String(seed);
    for (let step = 0; step < 250; step++) {
      const x = r();
      const p = pick(b.pages);
      let act = '-';
      if (x < 0.04 && tabs.length < 5) act = 'open';
      else if (!p) act = '-';
      else if (x < 0.06) act = closing ? 'close' : 'deliver';
      else if (x < 0.07 && !p.reloading) act = 'F5';
      else if (x < 0.1 && p.reloading) act = 'finish-reload';
      else if (x < 0.12) act = 'reclaim';
      else if (x < 0.17) act = 'fire';
      else if (x < 0.55) act = 'deliver';
      else if (x < 0.8) act = 'play';
      else act = 'save';
      if (trace && act !== '-') {
        const show = b.pages.map((q) => `${q.guard.id}:${q.guard.role}${q.reloading ? '(reloading)' : ''}[${q.inbox.map((w) => w.value.slice(0, 14)).join(',')}]`);
        console.log(step, act, p?.guard.id, '|', show.join('  '), '| owner=', b.data.get('owner'));
      }
      if (act === 'open') tabs.push(new Tab(b, String.fromCharCode(65 + tabs.length)));
      else if (!p) continue;
      else if (act === 'close') p.close();
      else if (act === 'F5' || act === 'finish-reload') p.tab.reload();
      else if (act === 'reclaim') p.guard.reclaim(); // "Play here"
      else if (act === 'fire') p.fire();
      else if (act === 'deliver') p.deliver();
      else if (act === 'play') p.play();
      else p.save();
      expect(b.owners().length, `seed ${seed} step ${step}`).toBeLessThanOrEqual(1);
    }
    b.settle();
    if (trace) console.log('settled:', b.pages.map((q) => `${q.guard.id}:${q.guard.role}`).join(' '), '| owner=', b.data.get('owner'));
    return b;
  }

  /** Close every tab, then check that the save holds everything any owner made. */
  function nothingLost(b: Browser, seed: number): void {
    for (const p of [...b.pages]) {
      p.close();
      b.settle();
    }
    const stored = new Set(b.stored());
    expect(
      b.made.filter((i) => !stored.has(i)),
      `seed ${seed}`,
    ).toEqual([]);
  }

  it('never loses an owner\'s progress or has two owners, whatever order events arrive in', () => {
    for (let seed = 1; seed <= 3000; seed++) nothingLost(session(seed, true), seed);
  });

  it('settles on exactly one owner, asking the player only when a hand-off went to a page that reloaded', () => {
    let asked = 0;
    for (let seed = 10001; seed <= 13000; seed++) {
      const b = session(seed, false);
      const waiting = b.pages.filter((p) => p.guard.role === 'waiting');
      if (waiting.length) {
        // Every event has arrived, so no tab is still holding progress: the
        // dialog is up, and the player continues.
        asked++;
        expect(b.reloadedWaiting, `seed ${seed}`).toBe(true);
        expect(waiting, `seed ${seed}`).toHaveLength(1);
        expect(waiting[0].asked, `seed ${seed}`).toBe(true);
        waiting[0].guard.continueHere();
        b.settle();
      }
      expect(b.owners(), `seed ${seed}`).toHaveLength(1);
      nothingLost(b, seed);
    }
    console.log(`asked the player in ${asked} of 3000 sessions`);
    expect(asked).toBeLessThan(300);
  });
});

describe('storage the browser refuses', () => {
  it('falls back to memory for this session', () => {
    const { kv, persistent } = openStorage(() => {
      throw new DOMException('The document is sandboxed and lacks the allow-same-origin flag.', 'SecurityError');
    });
    expect(persistent).toBe(false);
    kv.setItem('k', 'v');
    expect(kv.getItem('k')).toBe('v');
    const g = new TabGuard(kv, kv, KEYS, { flush() {}, stale() {}, adopt() {}, ready() {}, waiting() {} });
    g.start(0);
    expect(g.role).toBe('owner');
    expect(g.canWrite()).toBe(true);
  });

  it('keeps real storage when it works', () => {
    const m = new Map<string, string>();
    const real: KV = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
    const { kv, persistent } = openStorage(() => real);
    expect(persistent).toBe(true);
    expect(kv).toBe(real);
    expect(m.size).toBe(0);
  });
});
