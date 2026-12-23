/**
 * The fabric past leaf-spine: pods, buildings, campuses, regions, continents.
 * Purely visual. A view shows the children of one node (the whole cluster at
 * the top) and the switch planes that join them; clicking a child drills into
 * it, down to one pod, which FabricView draws as a leaf-spine fabric.
 *
 * Every child at a layer has the same planes and the same uplinks, so the
 * numbers come from Derived.layers; only the hash spread between children
 * and links is visual.
 */
import { hash01 } from '../core/rng';
import { fmtCount, K, linkLabel, STAGES, UPPER_LAYERS, type Derived, type GameState, type LayerLoad } from '../core';
import { pct } from './format';
import type { Theme } from './themes';

const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Rows = [string, ...(string | [string, string])[]];

export type ScaleHit =
  | { type: 'child'; i: number }
  | { type: 'plane'; i: number }
  | { type: 'link'; child: number; plane: number }
  | { type: 'crumb'; depth: number }
  | { type: 'inset' }
  | { type: 'north' };

/** Where a view sits in the hierarchy. */
export interface ViewInfo {
  /** Plane level drawn: 1 = inside a pod (leaf-spine), 2 = pods → super-spines, … */
  level: number;
  /** First GPU of the node being viewed, and how many it holds. */
  offset: number;
  nodeGpus: number;
  /** Ports of the node (installed ports at the top). */
  nodePorts: number;
  /** Children drawn and GPU ports per child. */
  children: number;
  childPorts: number;
}

export function topViewLevel(stage: number): number {
  return stage - 1;
}

export function childPortsAt(level: number): number {
  return level <= 1 ? K.fabric[2].portsPerSwitch : K.upper[level - 2].childPorts;
}

/** Resolve a drill path into the node it names. Invalid steps are dropped. */
export function viewInfo(s: GameState, gpus: number, path: number[]): { info: ViewInfo; path: number[] } {
  const top = topViewLevel(s.fabric.stage);
  let offset = 0;
  let nodeGpus = gpus;
  let nodePorts = s.fabric.ports;
  const ok: number[] = [];
  for (const k of path) {
    const lv = top - ok.length;
    if (lv < 2) break;
    const cp = childPortsAt(lv);
    if (k < 0 || k >= Math.ceil(nodePorts / cp)) break;
    offset += k * cp;
    nodeGpus = Math.max(0, Math.min(cp, nodeGpus - k * cp));
    nodePorts = cp;
    ok.push(k);
  }
  const level = top - ok.length;
  const childPorts = childPortsAt(level);
  return { info: { level, offset, nodeGpus, nodePorts, children: Math.max(1, Math.ceil(nodePorts / childPorts)), childPorts }, path: ok };
}

function titleCase(x: string): string {
  return x[0].toUpperCase() + x.slice(1);
}

function plural(x: string, n = 2): string {
  if (n === 1) return x;
  return x.endsWith('s') ? `${x}es` : `${x}s`;
}

/** "Super-spine plane" → "super-spine plane"; "DCI line system" stays. */
function lowerFirst(x: string): string {
  return /^[A-Z]{2}/.test(x) ? x : x[0].toLowerCase() + x.slice(1);
}

/** Breadcrumb labels: the cluster, then each node on the path. */
export function crumbLabels(s: GameState, path: number[]): string[] {
  const top = topViewLevel(s.fabric.stage);
  const out = [titleCase(STAGES[s.fabric.stage].short)];
  path.forEach((k, i) => {
    const lv = top - i;
    out.push(`${titleCase(UPPER_LAYERS[lv - 2].child)} ${k + 1}`);
  });
  return out;
}

/** What sits above a drilled-in node: its uplinks to the planes one level up. */
export interface North {
  /** Plane level the uplinks reach (2 = super-spines, …). */
  level: number;
  planes: number;
  /** Index of the dark plane, or -1. */
  dark: number;
  /** Load on this node's uplinks. */
  u: number;
  /** Other children of the parent with GPUs. */
  others: number;
  child: string;
  module: string;
  abbr: string;
  /** Links from this node to each plane. */
  perPlane: number;
  /** Share of this node's traffic that climbs. */
  cross: number;
}

/**
 * Uplink load of each child of a node: the fullest child carries the layer's
 * hottest load and the others a hashed share of it (as drawn in the parent view).
 */
export function childLoads(s: GameState, d: Derived, info: ViewInfo, layer: LayerLoad | null): number[] {
  const n = info.children;
  const cp = info.childPorts;
  const imb = layer?.imbalance ?? 0;
  const uFull = layer?.u ?? 0;
  const z = Array.from({ length: n }, (_, k) => hash01(s.fabric.hashSeed + info.level * 7919, info.offset / cp + k));
  const gpus = Array.from({ length: n }, (_, k) => Math.max(0, Math.min(cp, info.nodeGpus - k * cp)));
  let hottest = -1;
  gpus.forEach((g, k) => {
    if (g >= cp && (hottest < 0 || z[k] > z[hottest])) hottest = k;
  });
  if (hottest < 0) hottest = 0;
  const fullest = Math.max(1, Math.min(cp, d.gpus));
  return gpus.map((g, k) => {
    if (g <= 0) return 0;
    const spread = k === hottest ? 1 : (1 + imb * z[k]) / (1 + imb);
    return uFull * (g / fullest) * spread;
  });
}

/** The northbound side of the node a drill path names; null at the top. */
export function northOf(s: GameState, d: Derived, path: number[]): North | null {
  if (!path.length) return null;
  const { info: p, path: ok } = viewInfo(s, d.gpus, path.slice(0, -1));
  if (ok.length !== path.length - 1 || p.level < 2) return null;
  const layer = d.layers.find((l) => l.level === p.level) ?? null;
  const k = path[path.length - 1];
  const ly = UPPER_LAYERS[p.level - 2];
  return {
    level: p.level,
    planes: layer?.modules ?? 0,
    dark: s.failure && (s.failure.level ?? 1) === p.level ? s.failure.module : -1,
    u: childLoads(s, d, p, layer)[k] ?? 0,
    others: Math.max(0, Math.ceil(p.nodeGpus / p.childPorts) - 1),
    child: ly.child,
    module: ly.module,
    abbr: ly.abbr,
    perPlane: p.childPorts / 8,
    cross: layer?.cross ?? 0,
  };
}

/** Height the northbound band takes at the top of a view. */
export const NORTH_H = 24;

/**
 * The northbound band: the parent's planes as chips along the top, and this
 * view's top-level switches wired up to them. Returns its hit box.
 */
export function drawNorthBand(
  ctx: CanvasRenderingContext2D,
  n: North,
  anchors: [number, number][],
  w: number,
  time: number,
  theme: Theme,
  hot: boolean,
): Box {
  const y = 38;
  const box: Box = { x: 8, y, w: w - 16, h: 20 };
  ctx.fillStyle = hot ? 'rgba(120,170,220,0.10)' : 'rgba(120,170,220,0.05)';
  roundRect(ctx, box.x, box.y, box.w, box.h, 5);
  ctx.fill();
  ctx.font = `10px ${MONO}`;
  ctx.textAlign = 'left';
  ctx.fillStyle = theme.accent;
  const head = '▲ NORTH';
  ctx.fillText(head, 14, y + 14);
  let x = 14 + ctx.measureText(head).width;
  ctx.fillStyle = '#7f8d9a';
  let what = n.planes
    ? ` · ${n.planes} ${plural(lowerFirst(n.module), n.planes)} → ${n.others ? `${n.others} other ${plural(n.child, n.others)}` : `no other ${plural(n.child)} yet`}`
    : ` · no ${plural(lowerFirst(n.module))} yet: this ${n.child} is cut off`;
  let load = n.planes ? `uplinks ${pct(n.u)}` : '';
  if (x + ctx.measureText(what).width + 14 + n.planes * 6 > w - 22 - ctx.measureText(load).width) {
    // Narrow: the short form.
    what = n.planes ? ` · ${n.planes} ${n.abbr} → ${n.others} ${plural(n.child, n.others)}` : ' · cut off';
    load = n.planes ? pct(n.u) : '';
  }
  ctx.fillText(what, x, y + 14);
  x += ctx.measureText(what).width + 14;
  // Load, right-aligned.
  ctx.textAlign = 'right';
  ctx.fillStyle = n.planes ? utilColor(Math.max(0.3, n.u), 1) : '#56636f';
  ctx.fillText(load, w - 14, y + 14);
  const x1 = w - 22 - ctx.measureText(load).width;
  // Plane chips between the label and the load, when they fit.
  const chips: number[] = [];
  const room = (x1 - x) / Math.max(1, n.planes) >= 6;
  const cw = n.planes && room ? Math.min(34, (x1 - x) / n.planes) : 0;
  const cx0 = x + Math.max(0, (x1 - x - cw * n.planes) / 2);
  for (let i = 0; i < (room ? n.planes : 0); i++) {
    const bx = cx0 + i * cw;
    const dark = i === n.dark;
    ctx.fillStyle = dark ? 'rgba(255,60,60,0.25)' : theme.panel2;
    roundRect(ctx, bx + 1, y + 4, cw - 2, 12, 2);
    ctx.fill();
    ctx.strokeStyle = dark ? '#ff5d5d' : utilColor(Math.max(0.25, n.u), 0.8);
    ctx.lineWidth = 1;
    ctx.stroke();
    if (cw >= 26) {
      ctx.fillStyle = dark ? '#ffb3b3' : '#8a98a6';
      ctx.font = `8px ${MONO}`;
      ctx.textAlign = 'center';
      ctx.fillText(`${n.abbr}${i + 1}`, bx + cw / 2, y + 13);
    }
    chips.push(bx + cw / 2);
  }
  // Uplinks: each top switch of this view climbs to the chip row.
  const live = n.planes > 0 && n.others > 0;
  anchors.forEach(([ax, ay], i) => {
    const tx = chips.length ? chips[Math.round((i * (chips.length - 1)) / Math.max(1, anchors.length - 1))] : ax;
    if (live) {
      ctx.strokeStyle = utilColor(Math.max(0.05, n.u), hot ? 0.95 : 0.6);
      ctx.lineWidth = 1 + Math.min(1.5, n.u);
      ctx.setLineDash([5, 4]);
      ctx.lineDashOffset = -time * (12 + 30 * Math.min(1.5, n.u));
    } else {
      ctx.strokeStyle = 'rgba(42,55,69,0.6)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 4]);
    }
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(tx, y + 17);
    ctx.stroke();
  });
  ctx.setLineDash([]);
  ctx.lineDashOffset = 0;
  return box;
}

/** A small label on a dark pill, so it reads over links. */
export function pill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: string, align: 'left' | 'right' = 'left'): Box {
  ctx.font = `9px ${MONO}`;
  const tw = ctx.measureText(text).width;
  const bx = align === 'left' ? x : x - tw - 10;
  ctx.fillStyle = 'rgba(10,14,19,0.82)';
  roundRect(ctx, bx, y - 9, tw + 10, 13, 4);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.textAlign = 'left';
  ctx.fillText(text, bx + 5, y);
  return { x: bx, y: y - 9, w: tw + 10, h: 13 };
}

interface Child {
  box: Box;
  /** Anchor for links. */
  ax: number;
  ay: number;
  gpus: number;
  fill: number;
  /** Uplink load of this child's hottest link. */
  u: number;
  visible: boolean;
}

interface Plane {
  box: Box;
  ax: number;
  ay: number;
  dark: boolean;
  /** Route polyline (continent / planet views). */
  route?: [number, number][];
}

interface Layout {
  children: Child[];
  planes: Plane[];
  style: 'columns' | 'hub' | 'routes' | 'globe';
  /** Top of the drawing area (below the header and the northbound band). */
  top: number;
}

export class ScaleOverview {
  private layout: Layout | null = null;
  private crumbs: { box: Box; depth: number }[] = [];
  private inset: Box | null = null;
  private info: ViewInfo | null = null;
  private layer: LayerLoad | null = null;
  private north: North | null = null;
  private northBox: Box | null = null;

  /** Breadcrumb boxes drawn last frame (also used in pod view). */
  crumbHit(x: number, y: number): number | null {
    for (const c of this.crumbs) if (inBox(c.box, x, y, 2)) return c.depth;
    return null;
  }

  insetHit(x: number, y: number): boolean {
    return !!this.inset && inBox(this.inset, x, y, 2);
  }

  /** Draw the breadcrumb trail; returns its right edge. */
  drawCrumbs(ctx: CanvasRenderingContext2D, s: GameState, path: number[], x: number, y: number, theme: Theme, extra?: string): number {
    this.crumbs = [];
    const labels = crumbLabels(s, path);
    if (extra) labels.push(extra);
    ctx.font = `11px ${MONO}`;
    ctx.textAlign = 'left';
    labels.forEach((lab, i) => {
      const last = i === labels.length - 1;
      const text = lab.toUpperCase();
      const tw = ctx.measureText(text).width;
      ctx.fillStyle = last ? theme.accent : '#7f8d9a';
      ctx.fillText(text, x, y);
      if (!last) {
        ctx.fillStyle = '#56636f';
        ctx.fillRect(x, y + 2, tw, 1);
        this.crumbs.push({ box: { x, y: y - 11, w: tw, h: 15 }, depth: i });
        ctx.fillStyle = '#56636f';
        ctx.fillText(' › ', x + tw, y);
        x += tw + ctx.measureText(' › ').width;
      } else x += tw;
    });
    return x;
  }

  /** Small map of the top level, with the branch being viewed highlighted. */
  drawInset(ctx: CanvasRenderingContext2D, s: GameState, d: Derived, path: number[], w: number, h: number, theme: Theme): void {
    this.inset = null;
    if (!path.length) return;
    const top = topViewLevel(s.fabric.stage);
    const cp = childPortsAt(top);
    const n = Math.max(1, Math.ceil(s.fabric.ports / cp));
    const layer = d.layers.find((l) => l.level === top);
    const cols = Math.min(n, 8);
    const rows = Math.ceil(n / cols);
    const cell = 9;
    const bw = cols * cell + 12;
    const bh = rows * cell + 22;
    const b: Box = { x: w - bw - 10, y: h - bh - 24, w: bw, h: bh };
    this.inset = b;
    ctx.fillStyle = 'rgba(10,14,19,0.85)';
    roundRect(ctx, b.x, b.y, b.w, b.h, 5);
    ctx.fill();
    ctx.strokeStyle = theme.line2;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#56636f';
    ctx.font = `8px ${MONO}`;
    ctx.textAlign = 'left';
    ctx.fillText('OVERVIEW', b.x + 6, b.y + 10);
    for (let k = 0; k < n; k++) {
      const g = Math.max(0, Math.min(cp, d.gpus - k * cp));
      const x = b.x + 6 + (k % cols) * cell;
      const y = b.y + 15 + Math.floor(k / cols) * cell;
      ctx.fillStyle = g > 0 ? utilColor((layer?.u ?? 0) * (g / cp), 0.9) : '#1a232d';
      ctx.fillRect(x, y, cell - 2, cell - 2);
      if (k === path[0]) {
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x - 1, y - 1, cell, cell);
      }
    }
  }

  render(
    ctx: CanvasRenderingContext2D,
    s: GameState,
    d: Derived,
    path: number[],
    w: number,
    h: number,
    time: number,
    theme: Theme,
    hover: ScaleHit | null,
  ): void {
    const { info } = viewInfo(s, d.gpus, path);
    this.info = info;
    const layer = d.layers.find((l) => l.level === info.level) ?? null;
    this.layer = layer;
    const north = (this.north = northOf(s, d, path));
    const L = (this.layout = this.buildLayout(s, d, info, layer, w, h, time, north ? 44 + NORTH_H : 44));

    this.drawBackground(ctx, L, info, w, h, time, theme);
    this.northBox = north ? drawNorthBand(ctx, north, this.northAnchors(L), w, time, theme, hover?.type === 'north') : null;
    this.drawLinks(ctx, L, layer, time, hover);
    this.drawPlanes(ctx, L, info, layer, theme, hover);
    this.drawChildren(ctx, L, info, theme, time, hover);
    if (L.style === 'columns' && L.planes.length && L.children.length) {
      // Southbound: what each plane wires down to every child.
      const pb = L.planes[0].box;
      const cy = Math.min(...L.children.map((c) => c.box.y));
      const ly = UPPER_LAYERS[info.level - 2];
      pill(ctx, `▼ SOUTH · ${fmtCount(info.childPorts / 8)} × ${linkLabel(d.linkSpeed)} from each plane to each ${ly.child}`, 14, (pb.y + pb.h + cy) / 2 + 3, '#7f8d9a');
    }

    // Header: breadcrumb, then a summary line.
    const right = this.drawCrumbs(ctx, s, path, 12, 16, theme);
    ctx.fillStyle = '#56636f';
    ctx.font = `10px ${MONO}`;
    ctx.textAlign = 'left';
    // This view colours one layer; when the cluster's bottleneck is another one, say where.
    // During an incident that isn't what is wrong.
    const elsewhere = s.incident ? null : bottleneckElsewhere(d, info.level);
    const tail = elsewhere ? `▲ bottleneck: ${elsewhere}` : !path.length ? 'click a group to look inside' : '';
    const speed = `  · ${linkLabel(d.linkSpeed)} links`;
    if (right + ctx.measureText(speed).width < w - 24 - ctx.measureText(tail).width) ctx.fillText(speed, right, 16);
    ctx.fillText(this.note(s, d, info, layer), 12, 30);
    this.drawInset(ctx, s, d, path, w, h, theme);
    ctx.textAlign = 'right';
    ctx.fillStyle = elsewhere ? '#ffb547' : '#56636f';
    ctx.fillText(tail, w - 12, 16);
    // Legend
    const lx = w - 176;
    const ly = h - 10;
    const grad = ctx.createLinearGradient(lx, 0, lx + 70, 0);
    for (let i = 0; i <= 10; i++) grad.addColorStop(i / 10, utilColor((i / 10) * 1.1));
    ctx.fillStyle = grad;
    ctx.fillRect(lx, ly - 3, 70, 3);
    ctx.textAlign = 'left';
    ctx.font = `9px ${MONO}`;
    ctx.fillStyle = '#56636f';
    ctx.fillText('uplink load 0→100%+', lx + 76, ly);
  }

  private note(s: GameState, d: Derived, info: ViewInfo, layer: LayerLoad | null): string {
    const ly = UPPER_LAYERS[info.level - 2];
    const lit = Math.ceil(info.nodeGpus / info.childPorts);
    const planes = layer ? layer.modules : 0;
    const parts = [
      `${fmtCount(info.nodeGpus)} GPUs`,
      `${lit}/${info.children} ${plural(ly.child)} lit`,
      `${planes} ${plural(lowerFirst(ly.module), planes)}`,
      layer && layer.uplinks > 0 ? `${ratio(layer.oversub)}` : '',
      layer ? `hottest uplink ${pct(layer.u)}` : '',
    ].filter(Boolean);
    void s;
    void d;
    return parts.join(' · ');
  }

  // ------------------------------------------------------------------ layout

  private buildLayout(s: GameState, d: Derived, info: ViewInfo, layer: LayerLoad | null, w: number, h: number, time: number, top: number): Layout {
    const n = info.children;
    const cp = info.childPorts;
    // Visual ECMP spread: the hottest full child carries layer.u, the rest less.
    const us = childLoads(s, d, info, layer);
    const kids: Child[] = [];
    for (let k = 0; k < n; k++) {
      const g = Math.max(0, Math.min(cp, info.nodeGpus - k * cp));
      kids.push({ box: { x: 0, y: 0, w: 0, h: 0 }, ax: 0, ay: 0, gpus: g, fill: g / cp, u: us[k], visible: true });
    }
    const planesN = Math.max(0, layer?.modules ?? 0);
    const darkIdx = s.failure && (s.failure.level ?? 1) === info.level ? s.failure.module : -1;
    const planes: Plane[] = Array.from({ length: planesN }, (_, i) => ({ box: { x: 0, y: 0, w: 0, h: 0 }, ax: 0, ay: 0, dark: i === darkIdx }));

    const bottom = h - 22;
    if (info.level <= 3) {
      // Columns: planes in a row on top, children in a grid below.
      const pw = Math.min(60, (w - 40) / Math.max(1, planesN));
      planes.forEach((p, i) => {
        const x = w / 2 + (i - planesN / 2) * pw;
        p.box = { x: x + pw * 0.1, y: top + 4, w: pw * 0.8, h: 18 };
        p.ax = x + pw / 2;
        p.ay = top + 22;
      });
      const cols = n <= 10 ? Math.min(n, 5) : Math.min(n, 8);
      const rows = Math.ceil(n / cols);
      const gridTop = top + (rows > 2 ? 90 : 120);
      const cw = (w - 40) / cols;
      const ch = Math.min(rows > 2 ? 64 : 100, (bottom - gridTop) / rows);
      kids.forEach((c, k) => {
        const col = k % cols;
        const row = Math.floor(k / cols);
        const bw = Math.min(cw * 0.82, info.level === 3 ? 110 : 120);
        const bh = ch * 0.78;
        const x = 20 + col * cw + (cw - bw) / 2;
        const y = gridTop + row * ch;
        c.box = { x, y, w: bw, h: bh };
        c.ax = x + bw / 2;
        c.ay = y;
      });
      return { children: kids, planes, style: 'columns', top };
    }
    if (info.level === 4) {
      // A metro: campuses around a ring, DCI line systems as hubs in the middle.
      const cx = w / 2;
      const cy = (top + bottom) / 2 + 6;
      const rx = w * 0.4;
      const ry = (bottom - top) * 0.38;
      kids.forEach((c, k) => {
        const a = -Math.PI / 2 + (k / n) * Math.PI * 2;
        const x = cx + Math.cos(a) * rx;
        const y = cy + Math.sin(a) * ry;
        const sz = n > 16 ? 30 : 42;
        c.box = { x: x - sz / 2, y: y - sz / 2, w: sz, h: sz };
        c.ax = x;
        c.ay = y;
      });
      planes.forEach((p, i) => {
        const a = (i / Math.max(1, planesN)) * Math.PI * 2 + time * 0.05;
        const r = Math.min(34, 8 + planesN * 3);
        const x = cx + Math.cos(a) * r;
        const y = cy + Math.sin(a) * r * 0.7;
        p.box = { x: x - 8, y: y - 6, w: 16, h: 12 };
        p.ax = x;
        p.ay = y;
      });
      return { children: kids, planes, style: 'hub', top };
    }
    if (info.level === 5) {
      // A continent: regions scattered over the land, long-haul routes threading them.
      const cx = w / 2;
      const cy = (top + bottom) / 2 + 8;
      const rx = w * 0.42;
      const ry = (bottom - top) * 0.42;
      kids.forEach((c, k) => {
        // Sunflower spiral: evenly spread, with a little jitter so it reads as geography.
        const a = k * 2.39996 + hash01(info.offset + 17, k) * 0.5;
        const r = 0.18 + 0.72 * Math.sqrt((k + 0.5) / n);
        const x = cx + Math.cos(a) * rx * r;
        const y = cy + Math.sin(a) * ry * r;
        c.box = { x: x - 9, y: y - 9, w: 18, h: 18 };
        c.ax = x;
        c.ay = y;
      });
      const lit = kids.filter((c) => c.gpus > 0);
      planes.forEach((p, i) => {
        const order = lit
          .map((c, k) => ({ c, key: Math.atan2(c.ay - cy, c.ax - cx) + hash01(i + 3, k) * 0.6 }))
          .sort((a, b) => a.key - b.key)
          .map((o) => [o.c.ax + (i - planesN / 2) * 1.6, o.c.ay + (i - planesN / 2) * 1.2] as [number, number]);
        if (order.length > 1) order.push(order[0]);
        p.route = order;
        p.box = { x: 20 + i * 44, y: bottom - 4, w: 40, h: 12 };
        p.ax = p.box.x + 20;
        p.ay = p.box.y;
      });
      return { children: kids, planes, style: 'routes', top };
    }
    // The planet: continents on a turning globe, subsea cables between them.
    const R = Math.min(w * 0.3, (bottom - top) * 0.46);
    const cx = w / 2;
    const cy = (top + bottom) / 2 + 6;
    const spin = time * 0.06;
    kids.forEach((c, k) => {
      // Fibonacci sphere: continents spread over the whole globe.
      const lon = k * 2.39996 + spin;
      const lat = Math.asin(Math.max(-1, Math.min(1, 1 - (2 * (k + 0.5)) / n))) * 0.85;
      const x = cx + R * Math.cos(lat) * Math.sin(lon);
      const y = cy - R * Math.sin(lat) * 0.92;
      const front = Math.cos(lon) > -0.1;
      const sz = 16 + 10 * Math.cos(lat);
      c.box = { x: x - sz / 2, y: y - sz / 3, w: sz, h: (sz * 2) / 3 };
      c.ax = x;
      c.ay = y;
      c.visible = front;
    });
    const lit = kids.map((c, k) => ({ c, k })).filter((o) => o.c.gpus > 0);
    planes.forEach((p, i) => {
      const order = lit.slice().sort((a, b) => hash01(i + 11, a.k) - hash01(i + 11, b.k));
      const pts: [number, number][] = [];
      for (let j = 0; j + 1 < order.length; j++) {
        const a = order[j].c;
        const b = order[j + 1].c;
        // Bow the cable outward from the globe's center, like a great circle seen from afar.
        const mx = (a.ax + b.ax) / 2;
        const my = (a.ay + b.ay) / 2;
        const dx = mx - cx;
        const dy = my - cy;
        const len = Math.hypot(dx, dy) || 1;
        const bow = 18 + i * 4;
        const qx = mx + (dx / len) * bow;
        const qy = my + (dy / len) * bow;
        for (let t = 0; t <= 1.0001; t += 0.125) {
          const x = (1 - t) * (1 - t) * a.ax + 2 * (1 - t) * t * qx + t * t * b.ax;
          const y = (1 - t) * (1 - t) * a.ay + 2 * (1 - t) * t * qy + t * t * b.ay;
          pts.push([x, y]);
        }
      }
      p.route = pts;
      p.box = { x: 20 + i * 44, y: bottom - 4, w: 40, h: 12 };
      p.ax = p.box.x + 20;
      p.ay = p.box.y;
    });
    return { children: kids, planes, style: 'globe', top };
  }

  // ------------------------------------------------------------------ drawing

  private drawBackground(ctx: CanvasRenderingContext2D, L: Layout, info: ViewInfo, w: number, h: number, time: number, theme: Theme): void {
    if (L.style === 'hub') {
      ctx.strokeStyle = 'rgba(80,110,140,0.08)';
      ctx.lineWidth = 1;
      for (let x = 10; x < w; x += 26) {
        ctx.beginPath();
        ctx.moveTo(x, L.top - 4);
        ctx.lineTo(x, h - 20);
        ctx.stroke();
      }
      for (let y = L.top - 4; y < h - 20; y += 26) {
        ctx.beginPath();
        ctx.moveTo(10, y);
        ctx.lineTo(w - 10, y);
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(120,150,180,0.18)';
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.ellipse(w / 2, (L.top + h - 22) / 2 + 6, w * 0.4, (h - 22 - L.top) * 0.38, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (L.style === 'routes') {
      // A landmass: a lumpy blob.
      const cx = w / 2;
      const cy = (L.top + h - 22) / 2 + 8;
      const rx = w * 0.47;
      const ry = (h - 22 - L.top) * 0.5;
      ctx.beginPath();
      for (let i = 0; i <= 72; i++) {
        const a = (i / 72) * Math.PI * 2;
        const r = 0.86 + 0.1 * Math.sin(a * 3 + info.offset) + 0.06 * Math.sin(a * 7 + 1.3) + 0.04 * Math.sin(a * 13);
        const x = cx + Math.cos(a) * rx * r;
        const y = cy + Math.sin(a) * ry * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(40,64,52,0.28)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(90,140,110,0.35)';
      ctx.lineWidth = 1;
      ctx.stroke();
    } else if (L.style === 'globe') {
      const R = Math.min(w * 0.3, (h - 22 - L.top) * 0.46);
      const cx = w / 2;
      const cy = (L.top + h - 22) / 2 + 6;
      const g = ctx.createRadialGradient(cx - R * 0.3, cy - R * 0.3, R * 0.1, cx, cy, R);
      g.addColorStop(0, 'rgba(40,80,120,0.55)');
      g.addColorStop(1, 'rgba(10,20,34,0.75)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(120,170,220,0.25)';
      ctx.lineWidth = 1;
      ctx.stroke();
      // Graticule: parallels, and meridians turning with the globe.
      ctx.strokeStyle = 'rgba(120,170,220,0.09)';
      for (let k = -2; k <= 2; k++) {
        const lat = (k / 3) * (Math.PI / 2);
        ctx.beginPath();
        ctx.ellipse(cx, cy - R * Math.sin(lat) * 0.92, R * Math.cos(lat), R * Math.cos(lat) * 0.12, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      for (let k = 0; k < 6; k++) {
        const lon = (k / 6) * Math.PI + time * 0.06;
        ctx.beginPath();
        ctx.ellipse(cx, cy, Math.abs(R * Math.sin(lon)), R * 0.92, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      // Atmosphere
      ctx.strokeStyle = `${theme.accent}33`;
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(cx, cy, R + 4, 0, Math.PI * 2);
      ctx.stroke();
      ctx.lineWidth = 1;
    }
  }

  /** Where this view's traffic climbs north: its planes, or its landing stations. */
  private northAnchors(L: Layout): [number, number][] {
    if (L.style === 'columns') return L.planes.map((p) => [p.ax, p.box.y] as [number, number]);
    if (L.style === 'hub') return L.planes.length ? [[L.planes[0].ax, L.planes[0].ay]] : [];
    // Continents: the regions nearest the coast at the top land the cables.
    return L.children
      .filter((c) => c.gpus > 0)
      .sort((a, b) => a.ay - b.ay)
      .slice(0, 3)
      .sort((a, b) => a.ax - b.ax)
      .map((c) => [c.ax, c.ay - 6] as [number, number]);
  }

  private drawLinks(ctx: CanvasRenderingContext2D, L: Layout, layer: LayerLoad | null, time: number, hover: ScaleHit | null): void {
    const imb = layer?.imbalance ?? 0;
    if (L.style === 'routes' || L.style === 'globe') {
      L.planes.forEach((p, i) => {
        const pts = p.route ?? [];
        if (pts.length < 2) return;
        const avg = avgU(L);
        const u = p.dark ? 0 : avg * (1 + imb * (hash01(i, 5) - 0.5));
        const hot = hover?.type === 'plane' && hover.i === i;
        ctx.strokeStyle = p.dark ? 'rgba(255,93,93,0.5)' : utilColor(u, hot ? 1 : 0.65);
        ctx.lineWidth = hot ? 2.6 : 1.4;
        ctx.setLineDash(p.dark ? [3, 5] : [6, 4]);
        ctx.lineDashOffset = p.dark ? 0 : -time * (10 + 30 * Math.min(1.5, u));
        ctx.beginPath();
        pts.forEach(([x, y], j) => (j === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.stroke();
      });
      ctx.setLineDash([]);
      ctx.lineDashOffset = 0;
      return;
    }
    const dense = L.children.length * L.planes.length > 120;
    L.children.forEach((c, k) => {
      L.planes.forEach((p, i) => {
        const lit = c.gpus > 0 && !p.dark;
        const hot = (hover?.type === 'child' && hover.i === k) || (hover?.type === 'plane' && hover.i === i) || (hover?.type === 'link' && hover.child === k && hover.plane === i);
        if (!lit) {
          ctx.strokeStyle = p.dark && c.gpus > 0 ? 'rgba(255,93,93,0.25)' : 'rgba(42,55,69,0.4)';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 4]);
        } else {
          const u = c.u * (0.85 + 0.15 * hash01(k * 31 + 7, i));
          ctx.strokeStyle = utilColor(u, hot ? 1 : dense ? 0.4 : 0.65);
          ctx.lineWidth = (hot ? 1.6 : 0.8) + Math.min(1.5, u) * (dense ? 0.5 : 1);
          ctx.setLineDash(dense ? [] : [5, 4]);
          ctx.lineDashOffset = -time * (12 + 30 * Math.min(1.5, u));
        }
        ctx.beginPath();
        if (L.style === 'hub') {
          const mx = (c.ax + p.ax) / 2 + (c.ay - p.ay) * 0.12;
          const my = (c.ay + p.ay) / 2 - (c.ax - p.ax) * 0.12;
          ctx.moveTo(c.ax, c.ay);
          ctx.quadraticCurveTo(mx, my, p.ax, p.ay);
        } else {
          ctx.moveTo(c.ax, c.ay);
          ctx.lineTo(p.ax, p.ay);
        }
        ctx.stroke();
      });
    });
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
  }

  private drawPlanes(ctx: CanvasRenderingContext2D, L: Layout, info: ViewInfo, layer: LayerLoad | null, theme: Theme, hover: ScaleHit | null): void {
    const abbr = UPPER_LAYERS[info.level - 2].abbr;
    const avg = avgU(L);
    L.planes.forEach((p, i) => {
      const b = p.box;
      const hot = hover?.type === 'plane' && hover.i === i;
      ctx.fillStyle = p.dark ? 'rgba(255,60,60,0.25)' : theme.panel2;
      roundRect(ctx, b.x, b.y, b.w, b.h, 3);
      ctx.fill();
      ctx.strokeStyle = p.dark ? '#ff5d5d' : hot ? theme.accent : theme.accentDim;
      ctx.lineWidth = p.dark || hot ? 1.8 : 1;
      ctx.stroke();
      if (b.w >= 22) {
        ctx.fillStyle = p.dark ? '#ffb3b3' : '#8a98a6';
        ctx.font = `8px ${MONO}`;
        ctx.textAlign = 'center';
        ctx.fillText(`${abbr}${i + 1}`, b.x + b.w / 2, b.y + b.h / 2 + 3);
      }
      if (L.style === 'columns' && b.w > 14) {
        ctx.fillStyle = theme.well;
        ctx.fillRect(b.x + 3, b.y + b.h - 4, b.w - 6, 2);
        ctx.fillStyle = utilColor(p.dark ? 0 : avg, 0.9);
        ctx.fillRect(b.x + 3, b.y + b.h - 4, (b.w - 6) * Math.min(1, p.dark ? 0 : avg), 2);
      }
    });
    if (L.style === 'routes' || L.style === 'globe') {
      ctx.fillStyle = '#56636f';
      ctx.font = `9px ${MONO}`;
      ctx.textAlign = 'left';
      const y = L.planes[0]?.box.y ?? 0;
      if (L.planes.length) ctx.fillText(L.style === 'globe' ? 'SUBSEA CABLES' : 'LONG-HAUL ROUTES', 20, y - 6);
    }
    void layer;
  }

  private drawChildren(ctx: CanvasRenderingContext2D, L: Layout, info: ViewInfo, theme: Theme, time: number, hover: ScaleHit | null): void {
    const child = UPPER_LAYERS[info.level - 2].child;
    const sub = info.level >= 3 ? 10 : 32; // what each child is made of
    L.children.forEach((c, k) => {
      // Far side of the globe: drawn faint, not hoverable.
      ctx.globalAlpha = c.visible ? 1 : 0.25;
      const b = c.box;
      const hot = hover?.type === 'child' && hover.i === k;
      const lit = c.gpus > 0;
      const litSubs = Math.ceil(c.fill * sub - 1e-9);
      if (L.style === 'columns' && info.level === 2) {
        // A pod: rows of racks (its leaves), lit where GPUs are.
        ctx.fillStyle = lit ? theme.panel2 : theme.panel;
        roundRect(ctx, b.x, b.y, b.w, b.h, 6);
        ctx.fill();
        ctx.strokeStyle = hot ? theme.accent : lit ? theme.line2 : theme.line;
        ctx.lineWidth = hot ? 2 : 1;
        ctx.stroke();
        const cols = 8;
        const rows = 4;
        const gx = b.x + 6;
        const gy = b.y + 16;
        const cw = (b.w - 12) / cols;
        const chh = Math.max(3, (b.h - 30) / rows);
        for (let j = 0; j < sub; j++) {
          const on = j < litSubs;
          ctx.fillStyle = on ? (Math.sin(time * 6 + j * 1.3 + k) > 0.7 ? '#7dffc0' : '#39d98a') : '#17212b';
          ctx.fillRect(gx + (j % cols) * cw + 0.5, gy + Math.floor(j / cols) * chh + 0.5, cw - 1.5, chh - 1.5);
        }
      } else if (L.style === 'columns') {
        // A building: a block with a roof, its pods as lit windows.
        const roof = Math.min(10, b.h * 0.18);
        ctx.fillStyle = lit ? '#1b2633' : '#121a22';
        ctx.beginPath();
        ctx.moveTo(b.x, b.y + roof);
        ctx.lineTo(b.x + roof, b.y);
        ctx.lineTo(b.x + b.w, b.y);
        ctx.lineTo(b.x + b.w - roof, b.y + roof);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = lit ? theme.panel2 : theme.panel;
        ctx.fillRect(b.x, b.y + roof, b.w - roof, b.h - roof);
        ctx.fillStyle = lit ? '#16202a' : '#0f151c';
        ctx.beginPath();
        ctx.moveTo(b.x + b.w - roof, b.y + roof);
        ctx.lineTo(b.x + b.w, b.y);
        ctx.lineTo(b.x + b.w, b.y + b.h - roof);
        ctx.lineTo(b.x + b.w - roof, b.y + b.h);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = hot ? theme.accent : lit ? theme.line2 : theme.line;
        ctx.lineWidth = hot ? 2 : 1;
        ctx.strokeRect(b.x, b.y + roof, b.w - roof, b.h - roof);
        const cols = 5;
        const ww = (b.w - roof - 10) / cols;
        const wh = Math.max(4, (b.h - roof - 24) / 2);
        for (let j = 0; j < sub; j++) {
          const on = j < litSubs;
          ctx.fillStyle = on ? (Math.sin(time * 3 + j * 2.1 + k) > 0.85 ? '#fff1b8' : '#ffd77a') : '#1a232d';
          ctx.fillRect(b.x + 5 + (j % cols) * ww + 1, b.y + roof + 6 + Math.floor(j / cols) * (wh + 3), ww - 3, wh);
        }
      } else if (L.style === 'hub') {
        // A campus: buildings in a cluster, haloed when busy.
        if (lit) {
          const g = ctx.createRadialGradient(c.ax, c.ay, 2, c.ax, c.ay, b.w);
          g.addColorStop(0, utilColor(c.u, 0.35));
          g.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(c.ax, c.ay, b.w, 0, Math.PI * 2);
          ctx.fill();
        }
        for (let j = 0; j < sub; j++) {
          const a = (j / sub) * Math.PI * 2;
          const r = b.w * 0.32;
          const x = c.ax + Math.cos(a) * r;
          const y = c.ay + Math.sin(a) * r;
          ctx.fillStyle = j < litSubs ? '#ffd77a' : '#1f2a36';
          ctx.fillRect(x - 3, y - 3, 6, 6);
        }
        ctx.strokeStyle = hot ? theme.accent : lit ? theme.line2 : theme.line;
        ctx.lineWidth = hot ? 2 : 1;
        ctx.beginPath();
        ctx.arc(c.ax, c.ay, b.w * 0.5, 0, Math.PI * 2);
        ctx.stroke();
      } else if (L.style === 'routes') {
        // A region: a city of lights.
        const r = 4 + 5 * Math.sqrt(c.fill);
        if (lit) {
          const g = ctx.createRadialGradient(c.ax, c.ay, 1, c.ax, c.ay, r * 3);
          g.addColorStop(0, 'rgba(255,230,160,0.9)');
          g.addColorStop(0.4, 'rgba(255,200,87,0.35)');
          g.addColorStop(1, 'rgba(255,200,87,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(c.ax, c.ay, r * 3, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = lit ? '#fff1b8' : '#2a3745';
        ctx.beginPath();
        ctx.arc(c.ax, c.ay, lit ? r * 0.6 : 3, 0, Math.PI * 2);
        ctx.fill();
        if (hot) {
          ctx.strokeStyle = theme.accent;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(c.ax, c.ay, r * 1.6, 0, Math.PI * 2);
          ctx.stroke();
        }
      } else {
        // A continent: a landmass on the globe, glowing with its GPUs.
        ctx.beginPath();
        for (let i = 0; i <= 24; i++) {
          const a = (i / 24) * Math.PI * 2;
          const rr = 0.8 + 0.2 * Math.sin(a * 3 + k * 1.7) + 0.1 * Math.sin(a * 5 + k);
          const x = c.ax + Math.cos(a) * (b.w / 2) * rr;
          const y = c.ay + Math.sin(a) * (b.h / 2) * rr;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fillStyle = lit ? 'rgba(70,120,80,0.75)' : 'rgba(50,70,60,0.5)';
        ctx.fill();
        ctx.strokeStyle = hot ? theme.accent : lit ? 'rgba(255,215,122,0.6)' : 'rgba(90,120,100,0.5)';
        ctx.lineWidth = hot ? 2 : 1;
        ctx.stroke();
        if (lit) {
          for (let j = 0; j < Math.min(litSubs, 10); j++) {
            const x = c.ax + (hash01(k, j) - 0.5) * b.w * 0.6;
            const y = c.ay + (hash01(j, k + 3) - 0.5) * b.h * 0.6;
            ctx.fillStyle = '#ffe9a8';
            ctx.fillRect(x - 1, y - 1, 2, 2);
          }
        }
      }
      // Label and uplink load.
      ctx.font = `9px ${MONO}`;
      ctx.textAlign = 'center';
      ctx.fillStyle = lit ? '#a8b5c2' : '#45515d';
      const label = `${titleCase(child)} ${k + 1}`;
      const ly = L.style === 'columns' ? b.y + 11 : b.y + b.h + 12;
      if (L.style === 'columns') {
        ctx.textAlign = 'left';
        ctx.fillText(L.children.length > 16 && b.w < 60 ? `${k + 1}` : label, b.x + 6, ly);
        if (lit && b.h > 40) {
          ctx.textAlign = 'right';
          ctx.fillStyle = '#6f7d8a';
          ctx.fillText(fmtCount(c.gpus), b.x + b.w - 6 - (info.level === 3 ? 10 : 0), b.y + b.h - 5);
        }
        if (lit) {
          ctx.fillStyle = utilColor(c.u, 0.95);
          ctx.fillRect(b.x + 6, b.y + b.h - 3, Math.max(2, (b.w - 12 - (info.level === 3 ? 10 : 0)) * Math.min(1, c.u)), 2);
        }
      } else if (c.visible && (L.children.length <= 16 || hot)) {
        ctx.fillText(label, c.ax, ly);
        if (lit) {
          ctx.fillStyle = '#6f7d8a';
          ctx.fillText(`${fmtCount(c.gpus)} · ${pct(c.u)}`, c.ax, ly + 10);
        }
      }
    });
    ctx.globalAlpha = 1;
  }

  // ------------------------------------------------------------------ inspector

  hitTest(x: number, y: number): ScaleHit | null {
    const c = this.crumbHit(x, y);
    if (c !== null) return { type: 'crumb', depth: c };
    if (this.insetHit(x, y)) return { type: 'inset' };
    if (this.northBox && inBox(this.northBox, x, y)) return { type: 'north' };
    const L = this.layout;
    if (!L) return null;
    for (let i = L.children.length - 1; i >= 0; i--) {
      const ch = L.children[i];
      if (!ch.visible) continue;
      const pad = L.style === 'routes' ? 8 : 2;
      if (inBox(ch.box, x, y, pad)) return { type: 'child', i };
    }
    for (let i = 0; i < L.planes.length; i++) if (inBox(L.planes[i].box, x, y, 2)) return { type: 'plane', i };
    if (L.style === 'routes' || L.style === 'globe') {
      let best = -1;
      let bestD = 5;
      L.planes.forEach((p, i) => {
        const pts = p.route ?? [];
        for (let j = 1; j < pts.length; j++) {
          const dd = segDist(x, y, pts[j - 1][0], pts[j - 1][1], pts[j][0], pts[j][1]);
          if (dd < bestD) {
            bestD = dd;
            best = i;
          }
        }
      });
      return best >= 0 ? { type: 'plane', i: best } : null;
    }
    let best: ScaleHit | null = null;
    let bestD = 4;
    L.children.forEach((c, k) =>
      L.planes.forEach((p, i) => {
        const dd = segDist(x, y, c.ax, c.ay, p.ax, p.ay);
        if (dd < bestD) {
          bestD = dd;
          best = { type: 'link', child: k, plane: i };
        }
      }),
    );
    return best;
  }

  describe(s: GameState, d: Derived, hit: ScaleHit): Rows | null {
    const info = this.info;
    const L = this.layout;
    const layer = this.layer;
    if (!info || !L) return null;
    const ly = UPPER_LAYERS[info.level - 2];
    const childName = titleCase(ly.child);
    const speed = linkLabel(d.linkSpeed);
    const perPlane = info.childPorts / 8;
    // A hit from the previous view (just drilled in or out) may point past this one.
    const child = (i: number) => L.children[i];
    if ((hit.type === 'child' && !child(hit.i)) || (hit.type === 'plane' && !L.planes[hit.i])) return null;
    if (hit.type === 'link' && (!child(hit.child) || !L.planes[hit.plane])) return null;
    switch (hit.type) {
      case 'crumb':
        return ['Go back up', 'Click to return to this level.'];
      case 'inset':
        return ['Overview', 'The whole cluster: click to go back to the top.'];
      case 'north': {
        const n = this.north;
        if (!n) return null;
        return northRows(n, speed, info.nodeGpus);
      }
      case 'child': {
        const c = L.children[hit.i];
        if (c.gpus <= 0)
          return [
            `${childName} ${hit.i + 1}`,
            ['GPUs', `0 of ${fmtCount(info.childPorts)} ports`],
            `Installed but empty: its uplinks are dark until GPUs plug in.`,
          ];
        const rows: Rows = [
          `${childName} ${hit.i + 1}`,
          ['GPUs', `${fmtCount(c.gpus)} of ${fmtCount(info.childPorts)} ports`],
          ['Uplinks', `${fmtCount(layer?.uplinks ?? 0)} × ${speed} (${fmtCount(perPlane)} to each ${lowerFirst(ly.module)})`],
          ['Oversubscription', ratio(layer?.oversub ?? 0)],
          ['Leaves it', `${pct(layer?.cross ?? 0)} of its traffic`],
          ['Uplink load', pct(c.u)],
        ];
        rows.push(info.level === 2 ? 'Click to open this pod: its leaves, spines and GPUs.' : `Click to look inside: its ${plural(UPPER_LAYERS[info.level - 3].child)}.`);
        return rows;
      }
      case 'plane': {
        const p = L.planes[hit.i];
        const lit = L.children.filter((c) => c.gpus > 0).length;
        const rows: Rows = [
          `${ly.module} ${hit.i + 1} of ${L.planes.length}`,
          ['Wiring', `${fmtCount(perPlane)} × ${speed} to each of ${info.children} ${plural(ly.child, info.children)}`],
          ['Lit', `${lit} ${plural(ly.child, lit)} with GPUs`],
          ['Average load', p.dark ? 'dark' : pct(avgU(L))],
        ];
        if (p.dark) rows.push(info.level >= 5 ? 'Cut: no traffic until the crew splices it.' : 'Dark: no traffic until it is replaced.');
        else rows.push(planeBlurb(info.level));
        return rows;
      }
      case 'link': {
        const c = L.children[hit.child];
        const p = L.planes[hit.plane];
        return [
          `${childName} ${hit.child + 1} ↔ ${ly.abbr}${hit.plane + 1}`,
          ['Links', `${fmtCount(perPlane)} × ${speed}`],
          ['Load', p.dark ? 'dark' : c.gpus > 0 ? pct(c.u) : 'dark (no GPUs)'],
          c.u > (d.knee ?? 0.8) ? 'Past the knee: queues build in the switch buffers.' : 'Flows are ECMP-hashed across every plane.',
        ];
      }
    }
    void s;
    return null;
  }
}

/** The cluster's bottleneck, when it is not the layer this view draws. */
function bottleneckElsewhere(d: Derived, viewLevel: number): string | null {
  if (d.bottleneck === 'compute') return null;
  if (d.bottleneck === 'ports') return `GPU links ${pct(d.uPort)}, inside every pod`;
  const L = d.hotLevel;
  if (L === viewLevel) return null;
  const hot = d.layers.find((l) => l.level === L);
  if (!hot) return null;
  if (L <= 1) return `leaf uplinks ${pct(hot.u)}, inside every pod`;
  return `${UPPER_LAYERS[L - 2].child} uplinks ${pct(hot.u)}`;
}

/** Tooltip for a northbound band. */
export function northRows(n: North, speed: string, gpus: number): Rows {
  const rows: Rows = [
    `Northbound: this ${n.child}'s uplinks`,
    ['To', n.others ? `${n.others} other ${plural(n.child, n.others)} with GPUs` : `no other ${plural(n.child)} yet`],
    ['Via', n.planes ? `${n.planes} ${plural(lowerFirst(n.module), n.planes)} · ${fmtCount(n.perPlane)} × ${speed} to each` : 'nothing: no planes bought'],
    ['GPUs here', fmtCount(gpus)],
  ];
  if (n.planes && n.others) {
    rows.push(['Climbs', `${pct(n.cross)} of its traffic`], ['Load', n.dark >= 0 ? `${pct(n.u)} · plane ${n.dark + 1} dark` : pct(n.u)]);
    rows.push(`Only traffic for GPUs in other ${plural(n.child)} climbs; the rest turns around below. Click to go up a level.`);
  } else rows.push(`Nothing to send north yet: all traffic stays inside. Click to go up a level.`);
  return rows;
}

function planeBlurb(level: number): string {
  switch (level) {
    case 2:
      return 'A super-spine plane: one switch per pod spine, every pod wired to every plane.';
    case 3:
      return 'A campus core plane: fiber between buildings, every building on every plane.';
    case 4:
      return 'A DCI line system: coherent optics over metro dark fiber. Round trips cost bandwidth here.';
    case 5:
      return 'A long-haul route: amplified fiber between regions. Backhoes cut fiber.';
    default:
      return 'A subsea cable: a few fiber pairs across an ocean, landing on every continent.';
  }
}

function avgU(L: Layout): number {
  const lit = L.children.filter((c) => c.gpus > 0);
  return lit.length ? lit.reduce((a, c) => a + c.u, 0) / lit.length : 0;
}

function ratio(r: number): string {
  if (!Number.isFinite(r) || r <= 0) return '—';
  return r >= 1 ? `${+r.toFixed(r < 10 ? 2 : 1)}:1` : `1:${+(1 / r).toFixed(2)}`;
}

function inBox(b: Box, x: number, y: number, pad = 0): boolean {
  return x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

const COLORS = {
  idle: [40, 58, 72],
  green: [57, 217, 138],
  yellow: [255, 200, 87],
  red: [255, 93, 93],
};

function mix(a: number[], b: number[], t: number): number[] {
  return a.map((v, i) => v + (b[i] - v) * t);
}

export function utilColor(u: number, alpha = 1): string {
  let c: number[];
  if (u <= 0.02) c = COLORS.idle;
  else if (u < 0.6) c = mix(COLORS.idle, COLORS.green, Math.min(1, u / 0.45));
  else if (u < 0.85) c = mix(COLORS.green, COLORS.yellow, (u - 0.6) / 0.25);
  else if (u < 1.05) c = mix(COLORS.yellow, COLORS.red, (u - 0.85) / 0.2);
  else c = COLORS.red;
  return `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${alpha})`;
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
