import {
  bulkCost,
  buy,
  buyBlocker,
  CAPABILITIES,
  cloneState,
  derive,
  isRevealed,
  K,
  level,
  maxBuyable,
  maxStage,
  N,
  portItem,
  stageCaps,
  stageGen,
  TOPOLOGY,
  UPGRADES,
  type Category,
  type GameEvent,
  type GameState,
  type UpgradeDef,
} from '../core';
import { h, setText } from './dom';
import { money, signedPct } from './format';

const GROUPS: { cat: Category; title: string }[] = [
  { cat: 'automation', title: 'Automation' },
  { cat: 'compute', title: 'Compute' },
  { cat: 'fabric', title: 'Fabric' },
  { cat: 'efficiency', title: 'Network efficiency' },
  { cat: 'serving', title: 'Serving' },
];

interface ItemView {
  root: HTMLElement;
  cost: HTMLElement;
  name: HTMLElement;
  desc: HTMLElement;
  effect: HTMLElement;
  blocked: HTMLElement;
  bar: HTMLElement;
  b1: HTMLButtonElement;
  b10?: HTMLButtonElement;
  bmax?: HTMLButtonElement;
}

/** Is this upgrade shown in the shop right now? */
export function shopVisible(s: GameState, def: UpgradeDef): boolean {
  if (!def.unlocked(s)) return false;
  const lvl = level(s, def.id);
  if (def.kind === 'tier' && lvl >= def.max(s)) return false;
  if (def.kind === 'repeat' && def.id !== 'gpu' && lvl >= def.max(s)) return false;
  return isRevealed(s, def.id);
}

/** Predicted effect of one purchase on training throughput and income. */
export function previewEffect(s: GameState, id: string): { dTok: number; dInc: number; ports?: number } | null {
  const t = cloneState(s);
  t.money = N.of(1e300);
  // An incident is temporary, a purchase isn't: show what it does on a healthy cluster.
  t.incident = null;
  const before = derive(t);
  const portsBefore = t.fabric.ports;
  if (buy(t, id) !== 1) return null;
  const after = derive(t);
  const thr0 = N.toNumber(before.throughput);
  const thr1 = N.toNumber(after.throughput);
  const inc0 = N.toNumber(before.income);
  const inc1 = N.toNumber(after.income);
  return {
    dTok: thr0 > 0 ? thr1 / thr0 - 1 : thr1 > 0 ? Infinity : 0,
    dInc: inc0 > 0 ? inc1 / inc0 - 1 : 0,
    ports: t.fabric.ports - portsBefore,
  };
}

export class Shop {
  readonly root = h('div');
  private views = new Map<string, ItemView>();
  private key = '';
  private lastPreview = 0;

  constructor(
    private getState: () => GameState,
    private onEvents: (evs: GameEvent[]) => void,
  ) {}

  update(now: number): void {
    const s = this.getState();
    const visible = UPGRADES.filter((u) => shopVisible(s, u));
    const key = visible.map((u) => `${u.id}:${level(s, u.id)}`).join(',') + `|${s.fabric.stage}`;
    if (key !== this.key) {
      this.rebuild(s, visible);
      this.key = key;
      this.lastPreview = 0;
    }
    const doPreview = now - this.lastPreview > 400;
    if (doPreview) this.lastPreview = now;
    for (const def of visible) this.updateItem(s, def, doPreview);
  }

  private rebuild(s: GameState, visible: UpgradeDef[]): void {
    const fresh = new Map<string, ItemView>();
    this.root.replaceChildren();
    for (const g of GROUPS) {
      const items = visible.filter((u) => u.category === g.cat);
      if (!items.length) continue;
      const group = h('div.shop-group', {}, h('h3', {}, g.title));
      for (const def of items) {
        const existing = this.views.get(def.id);
        const v = existing && existing.root.dataset.kind === def.kind ? existing : this.makeItem(def);
        const isNew = !this.views.has(def.id);
        if (isNew && this.key) {
          v.root.classList.add('reveal');
        }
        fresh.set(def.id, v);
        group.append(v.root);
      }
      this.root.append(group);
    }
    if (!visible.length) this.root.append(h('div.shop-empty', {}, 'Nothing to buy yet. Train the model.'));
    this.views = fresh;
    void s;
  }

  private makeItem(def: UpgradeDef): ItemView {
    const name = h('span.name');
    const cost = h('span.cost');
    const desc = h('div.desc');
    const effect = h('span.effect');
    const blocked = h('span.blocked');
    const bar = h('div');
    const doBuy = (n: number | 'max') => {
      const s = this.getState();
      const evs: GameEvent[] = [];
      const count = n === 'max' ? Math.max(1, maxBuyable(s, def.id)) : n;
      buy(s, def.id, count, evs);
      this.onEvents(evs);
      this.lastPreview = 0;
    };
    const b1 = h('button', { onclick: () => doBuy(1), title: 'Buy one' }, 'Buy') as HTMLButtonElement;
    const buys = h('div.buys', {}, b1);
    let b10: HTMLButtonElement | undefined;
    let bmax: HTMLButtonElement | undefined;
    if (def.kind === 'repeat') {
      b10 = h('button', { onclick: () => doBuy(10), title: 'Buy up to 10' }, '×10') as HTMLButtonElement;
      bmax = h('button', { onclick: () => doBuy('max'), title: 'Buy as many as you can afford' }, 'Max') as HTMLButtonElement;
      buys.append(b10, bmax);
    }
    const root = h(
      'div.item',
      { 'data-kind': def.kind, 'data-id': def.id },
      h('div.row1', {}, name, cost),
      desc,
      h('div.row2', {}, h('span', {}, effect, blocked), buys),
      h('div.afford-bar', {}, bar),
    );
    return { root, name, cost, desc, effect, blocked, bar, b1, b10, bmax };
  }

  private updateItem(s: GameState, def: UpgradeDef, doPreview: boolean): void {
    const v = this.views.get(def.id);
    if (!v) return;
    const lvl = level(s, def.id);
    const cost = def.cost(s);
    const blk = buyBlocker(s, def.id);
    const affordable = N.gte(s.money, cost);
    const lvlText = def.kind === 'repeat' ? ` ${def.id === 'gpu' ? `${lvl}` : `${lvl}/${def.max(s)}`}` : '';
    if (v.name.firstChild?.textContent !== def.name(s) || v.name.childNodes.length < 2) {
      v.name.replaceChildren(def.name(s), h('span.lvl', {}, lvlText));
    } else setText(v.name.childNodes[1] as Element, lvlText);
    setText(v.cost, money(cost));
    setText(v.desc, def.desc(s));
    v.root.classList.toggle('affordable', affordable && !blk);
    const ratio = Math.min(1, N.toNumber(s.money) / Math.max(1e-9, N.toNumber(cost)));
    v.bar.style.width = `${(ratio * 100).toFixed(1)}%`;
    v.bar.parentElement!.style.visibility = ratio >= 1 ? 'hidden' : 'visible';

    v.b1.disabled = blk !== null;
    if (v.b10 && v.bmax) {
      const m = maxBuyable(s, def.id);
      v.b10.disabled = m < 2;
      v.bmax.disabled = m < 1;
      v.bmax.title = m > 0 ? `Buy ${m} for ${money(bulkCost(s, def.id, m))}` : 'Buy as many as you can afford';
    }
    const hardBlock = blk && blk !== 'Not enough money' ? blk : '';
    setText(v.blocked, hardBlock ? (def.id === 'gpu' ? noPortHint(s) : hardBlock) : '');

    if (doPreview && !hardBlock) {
      v.effect.replaceChildren(...effectNodes(s, def));
    } else if (hardBlock) {
      v.effect.replaceChildren();
    }
  }
}

function noPortHint(s: GameState): string {
  const portId = portItem(s.fabric.stage);
  const portDef = UPGRADES.find((u) => u.id === portId)!;
  if (level(s, portId) < portDef.max(s)) return `No free port — buy a ${portDef.name(s).toLowerCase()}`;
  const topo = UPGRADES.find((u) => u.id === 'topology')!;
  if (topo.unlocked(s)) return `Switch full — next: ${topo.name(s)} (${money(topo.cost(s))})`;
  const st = s.fabric.stage;
  if (st < maxStage(s.prestige.generation)) return `Fabric full — ${TOPOLOGY[st].name} needs ${CAPABILITIES[stageCaps(st + 1) - 1].name}`;
  if (st < K.scale.maxStage) return `Fabric full — ${TOPOLOGY[st].name} comes with generation ${stageGen(st + 1)}`;
  return 'Fabric is at full size';
}

function effectNodes(s: GameState, def: UpgradeDef): Node[] {
  if (def.category === 'automation') return [];
  const p = previewEffect(s, def.id);
  if (!p) return [];
  const out: Node[] = [];
  const part = (val: number, label: string) => {
    if (!Number.isFinite(val) || Math.abs(val) < 1e-7) return;
    out.push(h(`span.${val > 0 ? 'up' : 'down'}`, {}, `${signedPct(val)} ${label}`));
    out.push(document.createTextNode(' '));
  };
  if (p.ports && p.ports > 0) {
    out.push(h('span.up', {}, `+${p.ports} ports`));
    out.push(document.createTextNode(' '));
  }
  if (level(s, 'scheduler') > 0 || def.id !== 'scheduler') part(p.dTok, 'tok/s');
  part(p.dInc, '$/s');
  if (!out.length && def.id === 'gpu') out.push(h('span.down', {}, 'no gain right now'));
  else if (!out.length && (def.category === 'efficiency' || def.id === 'optics' || def.id === 'fabricModule' || def.id === 'spine')) {
    out.push(document.createTextNode(def.id === 'hashing' ? 'helps when ECMP is the bottleneck' : 'helps when network-bound'));
  } else if (!out.length && def.category === 'serving') {
    out.push(document.createTextNode('helps when users outnumber serving capacity'));
  }
  return out;
}
