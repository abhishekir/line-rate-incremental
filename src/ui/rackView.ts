/**
 * One rack: a scale-up domain, opened from the leaf-spine (or pod) view.
 *
 *   top     the leaves its GPUs plug into: scale-out, north, load-coloured
 *   middle  compute trays, four GPUs each, pulsing with the training step
 *   bottom  scale-up switch trays wired to every GPU (blue)
 *   side    front-end NIC (serving traffic) and out-of-band management
 *
 * Purely visual. The sim scores the scale-out side (GPU ports, leaf uplinks);
 * the scale-up fabric is drawn to show where tensor-parallel traffic goes
 * instead, and its domain grows with the accelerator.
 */
import { faultNumbers, fmtCount, K, level, linkLabel, type Derived, type GameState, type IncidentKind } from '../core';
import { fmt, pct } from './format';
import { pill, roundRect, utilColor, type Box, type Rows } from './scaleView';
import type { Theme } from './themes';

export type Role = 'train' | 'serve' | 'prefill' | 'idle';

export const SCALE_UP = '#4da3ff';
const SERVE = '#8b7cff';
const REQ = '#e3ddff';
const KV = '#c9a7ff';
const MGMT = '#7f8d9a';
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';
const PER_TRAY = 4;

/**
 * GPUs in one scale-up domain, by accelerator level: 8-GPU servers at first,
 * doubling every third generation, until one domain spans a whole pod.
 */
export function scaleUpSize(accel: number): number {
  return Math.min(1024, 8 * 2 ** Math.floor(Math.max(0, accel) / 3));
}

/** Scale-up switches in a domain of `size` GPUs. */
export function scaleUpSwitches(size: number): number {
  return Math.max(2, Math.min(18, size / 8));
}

/** Roles for the GPUs on one switch: training first, then serving (prefill, decode), idle last. */
export function roles(n: number, nServe: number, idle: number, disagg: boolean): Role[] {
  const out: Role[] = [];
  const nPre = disagg ? Math.ceil((nServe - idle) / 3) : 0;
  for (let i = 0; i < n; i++) {
    const k = i - (n - nServe); // index among serving GPUs
    if (k < 0) out.push('train');
    else if (k >= nServe - idle) out.push('idle');
    else out.push(k < nPre ? 'prefill' : 'serve');
  }
  return out;
}

/** Where the training step is, for painting GPUs. */
export interface Pulse {
  running: boolean;
  /** In the forward/backward pass (else waiting on the all-reduce). */
  computing: boolean;
  /** How far the compute bar has filled, 0..1. */
  fillT: number;
  /** Flash at the start of a step, 0..1. */
  flash: number;
  util: number;
  time: number;
  /** Gradient send rate multiplier: bursts at the end of a step without overlap. */
  burst: number;
}

/** Paint one GPU (or a tile standing for several). */
export function paintTile(ctx: CanvasRenderingContext2D, b: Box, role: Role, slot: number, p: Pulse, theme: Theme): void {
  const big = b.w >= 18 && b.h >= 12;
  const r = big ? 4 : 1;
  ctx.fillStyle = theme.panel2;
  roundRect(ctx, b.x, b.y, b.w, b.h, r);
  ctx.fill();
  if (role === 'train') {
    if (!p.running) {
      ctx.fillStyle = 'rgba(57,217,138,0.22)';
      ctx.fillRect(b.x, b.y, b.w, b.h);
    } else if (p.computing) {
      // Forward and backward pass: compute fills the tile.
      ctx.fillStyle = 'rgba(57,217,138,0.85)';
      ctx.fillRect(b.x, b.y + b.h * (1 - p.fillT), b.w, b.h * p.fillT);
    } else {
      // Compute done, waiting for the all-reduce to finish: network-bound.
      const a = 0.55 + 0.35 * Math.sin(p.time * 10);
      ctx.fillStyle = p.util < 0.6 ? `rgba(255,93,93,${a})` : `rgba(255,200,87,${a})`;
      ctx.fillRect(b.x, b.y, b.w, b.h);
    }
    if (p.flash > 0) {
      ctx.fillStyle = `rgba(220,255,240,${0.6 * p.flash})`;
      ctx.fillRect(b.x, b.y, b.w, b.h);
    }
  } else if (role === 'idle') {
    ctx.strokeStyle = 'rgba(139,124,255,0.45)';
    ctx.lineWidth = 1;
    roundRect(ctx, b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1, r);
    ctx.stroke();
  } else {
    const busy = 0.65 + 0.25 * Math.sin(p.time * 7 + slot);
    ctx.fillStyle = role === 'prefill' ? `rgba(232,160,255,${busy})` : `rgba(139,124,255,${busy})`;
    roundRect(ctx, b.x, b.y, b.w, b.h, r);
    ctx.fill();
  }
  if (big) {
    ctx.strokeStyle = role === 'train' ? theme.line2 : SERVE;
    ctx.lineWidth = 1;
    roundRect(ctx, b.x, b.y, b.w, b.h, r);
    ctx.stroke();
    if (b.w >= 24) {
      ctx.fillStyle = role === 'train' ? (p.running && !p.computing ? '#1a0f00' : '#0a0e13') : '#efeaff';
      ctx.font = `8px ${MONO}`;
      ctx.textAlign = 'center';
      const label =
        role === 'train' ? (p.running && !p.computing ? 'WAIT' : 'GPU') : role === 'idle' ? 'idle' : role === 'prefill' ? 'PRE' : 'SERVE';
      ctx.fillText(label, b.x + b.w / 2, b.y + b.h / 2 + 3);
    }
  }
}

/** Where the active incident sits in the part of the cluster on screen, and what its counters read. */
export interface Fault {
  kind: IncidentKind;
  gpu: number;
  plane: number;
  n: ReturnType<typeof faultNumbers>;
}

export function faultAt(f: Fault | null, gpu: number, count: number): Fault | null {
  return f && f.gpu >= gpu && f.gpu < gpu + count ? f : null;
}

/** Tooltip rows for a GPU (or a tile of several). `fault`: the active incident, if it is at this GPU. */
export function gpuRows(s: GameState, d: Derived, role: Role, title: string, where: string, extra: Rows[number][] = [], fault: Fault | null = null): Rows {
  // During an incident: the counters the checks read, for this GPU alone.
  if (role === 'train' && s.incident)
    return [
      `${title} · training`,
      ['Where', where],
      ...extra,
      ['Compute time', fault?.kind === 'straggler' ? `${fault.n.slower} the others` : 'same as the others'],
      ['Pause frames sent', fault?.kind === 'pfc' ? `${fault.n.pauses}/s` : '0/s'],
      ['Dropped at its port', fault?.kind === 'incast' ? fault.n.dropped : 'none'],
    ];
  if (role === 'train') {
    const running = level(s, 'scheduler') > 0;
    return [
      `${title} · training`,
      ['Where', where],
      ...extra,
      ['Compute', `${fmt(d.gpuRate)} tok/s peak`],
      ['Busy', running ? pct(d.util) : 'only when you click'],
      ['Waiting on network', running ? pct(1 - d.util) : '—'],
      d.util < 0.95 ? 'Finished its backward pass and waits for the all-reduce: the network is the bottleneck.' : 'Network keeps up: compute-bound.',
    ];
  }
  if (role === 'idle')
    return [`${title} · serving, idle`, ['Where', where], ...extra, 'No requests to serve: demand is below capacity. These GPUs could be training.'];
  return [
    `${title} · ${role === 'prefill' ? 'serving (prefill)' : 'serving (decode)'}`,
    ['Where', where],
    ...extra,
    ['Decode batch', `${Math.round(d.batch)} sequences (KV cache in HBM)`],
    ['Compute used', pct(d.servingEff)],
    ['Output', `${fmt(d.servePerGpu)} tok/s`],
    role === 'prefill'
      ? 'Prefill reads the whole prompt at once (compute-bound), then ships the KV cache to a decode GPU over the backend fabric.'
      : "Decode is memory-bound: each step reads the weights and every sequence's KV cache. Bigger batches amortize it.",
  ];
}

/** Which rack, and what is in it. GPU indices are relative to the pod (or the leaf-spine cluster). */
export interface RackInfo {
  rack: number;
  size: number;
  first: number;
  /** GPUs installed in this rack (≤ size). */
  gpus: number;
  /** GPUs in the whole pod, for the leaves' other ports. */
  podGpus: number;
  share: number;
  idleFrac: number;
  disagg: boolean;
}

/** Live loads the rack is drawn with (same formulas as the leaf-spine view). */
export interface RackLoads {
  /** GPU port load of a training GPU. */
  train: number;
  /** GPU port load of a serving GPU (KV cache on the backend). */
  serve: number;
  /** Hottest leaf uplink load in the cluster. */
  leafUp: number;
  spines: number;
  uplinksPerLeaf: number;
  /** Super-spine planes above the pod (0 at leaf-spine stage). */
  above: number;
}

export type RackHit =
  | { type: 'north' }
  | { type: 'leaf'; i: number }
  | { type: 'out'; i: number }
  | { type: 'tray'; i: number }
  | { type: 'tile'; i: number; k: number }
  | { type: 'switch'; i: number }
  | { type: 'up' }
  | { type: 'fe' }
  | { type: 'oob' };

interface RLeaf {
  box: Box;
  /** First real leaf, and how many this drawn one stands for. */
  idx: number;
  count: number;
  /** Pod GPUs on it, and how many of them are in this rack. */
  gpus: number;
  mine: number;
}

interface RTile {
  box: Box;
  role: Role | null;
  /** First GPU (rack-relative) and how many the tile stands for. */
  gpu: number;
  count: number;
}

interface RTray {
  box: Box;
  /** First real tray it stands for, and how many. */
  idx: number;
  count: number;
  tiles: RTile[];
  leaf: number;
  train: boolean;
  serve: boolean;
  /** Scale-out cable: tray top → its leaf. */
  out: [number, number, number, number];
}

interface RSwitch {
  box: Box;
  idx: number;
  count: number;
}

interface RLayout {
  key: string;
  leaves: RLeaf[];
  trays: RTray[];
  switches: RSwitch[];
  nSwitches: number;
  trayGroup: number;
  /** Full mesh (every tray to every switch) or a backplane bus at backY. */
  mesh: boolean;
  backY: number;
  fe: Box | null;
  oob: Box | null;
  north: Box;
  gridRight: number;
  rows: number[];
  trayTop: number;
  swY: number;
  leafBottom: number;
}

interface OutParticle {
  tray: number;
  t: number;
  up: boolean;
  kv: boolean;
}

interface UpParticle {
  a: number;
  sw: number;
  b: number;
  t: number;
}

interface FeParticle {
  tray: number;
  t: number;
  inbound: boolean;
}

export class RackView {
  private L: RLayout | null = null;
  private out: OutParticle[] = [];
  private up: UpParticle[] = [];
  private fe: FeParticle[] = [];
  private outAcc: number[] = [];
  private upAcc: number[] = [];
  private feAcc = 0;
  private info: RackInfo | null = null;
  private loads: RackLoads | null = null;

  /** Header note for the view. */
  note(d: Derived, r: RackInfo): string {
    const L = this.L;
    const speed = linkLabel(d.linkSpeed);
    const trays = Math.ceil(r.size / PER_TRAY);
    const leaves = L ? L.leaves.reduce((a, l) => a + l.count, 0) : 1;
    return [
      `${fmtCount(r.gpus)}/${fmtCount(r.size)} GPUs`,
      `${trays} compute ${trays === 1 ? 'tray' : 'trays'}`,
      `${scaleUpSwitches(r.size)} scale-up switches`,
      `scale-out ${fmtCount(r.gpus)} × ${speed} to ${leaves} ${leaves === 1 ? 'leaf' : 'leaves'}`,
    ].join(' · ');
  }

  render(
    ctx: CanvasRenderingContext2D,
    s: GameState,
    d: Derived,
    r: RackInfo,
    ld: RackLoads,
    p: Pulse,
    w: number,
    h: number,
    dt: number,
    theme: Theme,
    hover: RackHit | null,
    reserve = 0,
  ): void {
    this.info = r;
    this.loads = ld;
    const L = this.layout(r, d, w, h, reserve);
    this.drawNorth(ctx, L, ld, linkLabel(d.linkSpeed), w, p.time, theme, hover);
    this.drawLeaves(ctx, L, r, theme, hover);
    this.drawOutLinks(ctx, L, ld, hover);
    this.drawUpLinks(ctx, L, p, hover);
    this.drawSide(ctx, L, d, theme, hover);
    this.drawTrays(ctx, L, p, theme, hover);
    this.drawSwitches(ctx, L, p, theme, hover);
    this.stepParticles(ctx, L, d, ld, p, dt);
    // Labels on the two fabrics.
    const speed = linkLabel(d.linkSpeed);
    pill(ctx, `▲ SCALE-OUT · 1 × ${speed} NIC per GPU → its leaf`, 14, (L.leafBottom + L.trayTop) / 2 + 3, '#9fb0bf');
    const tb = L.trays.length ? Math.max(...L.trays.map((t) => t.box.y + t.box.h)) : L.swY - 30;
    pill(ctx, `▼ SCALE-UP · every GPU → every switch, one hop`, 14, (tb + L.swY) / 2 + 3, SCALE_UP);
    this.drawLegend(ctx, d, w, h);
    void s;
  }

  // ------------------------------------------------------------------ layout

  private layout(r: RackInfo, d: Derived, w: number, h: number, reserve: number): RLayout {
    const key = [w, h, reserve, r.rack, r.size, r.first, r.gpus, r.podGpus, r.share.toFixed(3), r.idleFrac.toFixed(2), r.disagg, d.servingUnlocked].join('|');
    if (this.L?.key === key) return this.L;
    this.out = [];
    this.up = [];
    this.fe = [];
    const per = K.fabric[2].portsPerSwitch;
    const side = w >= 620 ? 132 : 0;
    const x0 = 20;
    const mainW = w - 40 - side;

    // Leaves this rack's GPUs plug into.
    const leafY = 62;
    const leafH = 24;
    const lFirst = Math.floor(r.first / per);
    const lLast = Math.floor((r.first + Math.max(1, r.gpus) - 1) / per);
    const nReal = lLast - lFirst + 1;
    const lGroup = Math.ceil(nReal / 12);
    const nLeaf = Math.ceil(nReal / lGroup);
    const lSlot = mainW / nLeaf;
    const lw = Math.min(150, lSlot * 0.84);
    const leaves: RLeaf[] = [];
    for (let i = 0; i < nLeaf; i++) {
      const idx = lFirst + i * lGroup;
      const count = Math.min(lGroup, lLast + 1 - idx);
      const a = idx * per;
      const b = (idx + count) * per;
      const gpus = Math.max(0, Math.min(b, r.podGpus) - a);
      const mine = Math.max(0, Math.min(b, r.first + r.gpus) - Math.max(a, r.first));
      leaves.push({ box: { x: x0 + lSlot * (i + 0.5) - lw / 2, y: leafY, w: lw, h: leafH }, idx, count, gpus, mine });
    }

    // Compute trays.
    const roleOf = rackRoles(r);
    const traysReal = Math.ceil(r.size / PER_TRAY);
    const colsMax = Math.max(2, Math.min(16, Math.floor(mainW / 44)));
    const trayGroup = 2 ** Math.max(0, Math.ceil(Math.log2(traysReal / (colsMax * 4)) - 1e-9));
    const nTray = Math.ceil(traysReal / trayGroup);
    const cols = Math.min(nTray, colsMax);
    const rows = Math.ceil(nTray / cols);
    const swY = h - 74;
    const trayTop = leafY + leafH + 44;
    const trayBottom = swY - 34;
    const slotW = Math.min(mainW / cols, 180);
    const gap = 6;
    const trayH = Math.max(8, Math.min(44, (trayBottom - trayTop) / rows - gap));
    const gridX = x0 + (mainW - cols * slotW) / 2;
    const trays: RTray[] = [];
    const rowYs: number[] = [];
    for (let t = 0; t < nTray; t++) {
      const col = t % cols;
      const row = Math.floor(t / cols);
      const box = { x: gridX + col * slotW + 3, y: trayTop + row * (trayH + gap), w: slotW - 6, h: trayH };
      if (col === 0) rowYs.push(box.y + box.h / 2);
      const g0 = t * trayGroup * PER_TRAY;
      const span = trayGroup * PER_TRAY;
      const label = box.h >= 26 && box.w >= 44 ? 9 : 0;
      const tw = (box.w - 6 - 2 * (PER_TRAY - 1)) / PER_TRAY;
      const tiles: RTile[] = [];
      for (let k = 0; k < PER_TRAY; k++) {
        const gpu = g0 + (k * span) / PER_TRAY;
        tiles.push({
          box: { x: box.x + 3 + k * (tw + 2), y: box.y + 3 + label, w: tw, h: box.h - 6 - label },
          role: gpu < r.gpus ? roleOf[gpu] : null,
          gpu,
          count: span / PER_TRAY,
        });
      }
      const real = tiles.filter((k) => k.role);
      const gAbs = r.first + Math.min(g0, Math.max(0, r.gpus - 1));
      const leaf = Math.max(0, Math.min(nLeaf - 1, Math.floor((Math.floor(gAbs / per) - lFirst) / lGroup)));
      trays.push({
        box,
        idx: t * trayGroup,
        count: Math.min(trayGroup, traysReal - t * trayGroup),
        tiles,
        leaf,
        train: real.some((k) => k.role === 'train'),
        serve: real.some((k) => k.role !== 'train'),
        out: [0, 0, 0, 0],
      });
    }
    // Scale-out cables: spread each leaf's trays along its bottom edge.
    leaves.forEach((lf, i) => {
      const mine = trays.filter((t) => t.leaf === i);
      mine.forEach((t, j) => {
        const bx = lf.box.x + 6 + ((lf.box.w - 12) * (j + 0.5)) / mine.length;
        t.out = [t.box.x + t.box.w / 2, t.box.y, bx, lf.box.y + lf.box.h];
      });
    });

    // Scale-up switch trays.
    const nSwitches = scaleUpSwitches(r.size);
    const sGroup = Math.ceil(nSwitches / 12);
    const nSw = Math.ceil(nSwitches / sGroup);
    // Keep clear of the overview map in the corner when there is no side column.
    const sSlot = (mainW - (side ? 0 : reserve)) / nSw;
    const sw = Math.min(80, sSlot * 0.8);
    const switches: RSwitch[] = [];
    for (let i = 0; i < nSw; i++)
      switches.push({ box: { x: x0 + sSlot * (i + 0.5) - sw / 2, y: swY, w: sw, h: 20 }, idx: i * sGroup, count: Math.min(sGroup, nSwitches - i * sGroup) });

    const gridRight = gridX + cols * slotW;
    const fe = side && d.servingUnlocked ? { x: w - side, y: trayTop - 4, w: side - 16, h: 40 } : null;
    const oob = side ? { x: w - side, y: trayTop + (fe ? 54 : 0), w: side - 16, h: 32 } : null;
    this.L = {
      key,
      leaves,
      trays,
      switches,
      nSwitches,
      trayGroup,
      mesh: trays.length * switches.length <= 192,
      backY: swY - 14,
      fe,
      oob,
      north: { x: 8, y: 38, w: w - 16, h: 16 },
      gridRight,
      rows: rowYs,
      trayTop,
      swY,
      leafBottom: leafY + leafH,
    };
    return this.L;
  }

  /** Path of a scale-up hop from a tray to a switch. */
  private upPath(L: RLayout, t: number, s: number): [number, number][] {
    const a = L.trays[t].box;
    const b = L.switches[s].box;
    const ax = a.x + a.w / 2;
    const ay = a.y + a.h;
    const bx = b.x + b.w / 2;
    if (L.mesh) return [[ax, ay], [bx, b.y]];
    return [[ax, ay], [ax, L.backY], [bx, L.backY], [bx, b.y]];
  }

  // ------------------------------------------------------------------ drawing

  private drawNorth(ctx: CanvasRenderingContext2D, L: RLayout, ld: RackLoads, speed: string, w: number, time: number, theme: Theme, hover: RackHit | null): void {
    const b = L.north;
    const hot = hover?.type === 'north';
    ctx.fillStyle = hot ? 'rgba(120,170,220,0.10)' : 'rgba(120,170,220,0.05)';
    roundRect(ctx, b.x, b.y, b.w, b.h, 5);
    ctx.fill();
    ctx.font = `10px ${MONO}`;
    ctx.textAlign = 'left';
    ctx.fillStyle = theme.accent;
    ctx.fillText('▲ NORTH', 14, b.y + 12);
    ctx.fillStyle = '#7f8d9a';
    const x = 14 + ctx.measureText('▲ NORTH ').width;
    const tail = ld.above ? ` → ${ld.above} super-spine planes` : '';
    let text = `· leaf uplinks: ${ld.uplinksPerLeaf} × ${speed} to ${ld.spines} spines${tail}`;
    let load = `hottest leaf uplink ${pct(ld.leafUp)}`;
    if (x + ctx.measureText(text + load).width + 24 > w) {
      text = `· ${ld.uplinksPerLeaf} × ${speed} → ${ld.spines} spines`;
      load = pct(ld.leafUp);
    }
    ctx.fillText(text, x, b.y + 12);
    ctx.textAlign = 'right';
    ctx.fillStyle = utilColor(Math.max(0.3, ld.leafUp), 1);
    ctx.fillText(load, w - 14, b.y + 12);
    ctx.textAlign = 'left';
    // Each leaf's uplinks climb out of the top.
    for (const lf of L.leaves) {
      const u = ld.leafUp * Math.min(1, lf.gpus / (K.fabric[2].portsPerSwitch * lf.count));
      const n = Math.min(4, Math.max(2, ld.spines));
      for (let k = 0; k < n; k++) {
        const x = lf.box.x + (lf.box.w * (k + 0.5)) / n;
        ctx.strokeStyle = lf.gpus ? utilColor(Math.max(0.05, u), hot ? 1 : 0.7) : 'rgba(42,55,69,0.6)';
        ctx.lineWidth = lf.gpus ? 1 + Math.min(1.2, u) : 1;
        ctx.setLineDash(lf.gpus ? [4, 3] : [2, 4]);
        ctx.lineDashOffset = lf.gpus ? -time * (10 + 26 * Math.min(1.5, u)) : 0;
        ctx.beginPath();
        ctx.moveTo(x, lf.box.y);
        ctx.lineTo(x + (k - (n - 1) / 2) * 6, b.y + b.h);
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
  }

  private drawLeaves(ctx: CanvasRenderingContext2D, L: RLayout, r: RackInfo, theme: Theme, hover: RackHit | null): void {
    const per = K.fabric[2].portsPerSwitch;
    L.leaves.forEach((lf, i) => {
      const b = lf.box;
      const grad = ctx.createLinearGradient(0, b.y, 0, b.y + b.h);
      grad.addColorStop(0, theme.line);
      grad.addColorStop(1, theme.panel2);
      ctx.fillStyle = grad;
      roundRect(ctx, b.x, b.y, b.w, b.h, 4);
      ctx.fill();
      const hot = hover?.type === 'leaf' && hover.i === i;
      ctx.strokeStyle = hot ? theme.accent : theme.line2;
      ctx.lineWidth = hot ? 2 : 1;
      ctx.stroke();
      ctx.fillStyle = '#8a98a6';
      ctx.font = `8px ${MONO}`;
      ctx.textAlign = 'center';
      const name = lf.count > 1 ? `L${lf.idx + 1}–${lf.idx + lf.count}` : `Leaf ${lf.idx + 1}`;
      if (b.w > 30) ctx.fillText(name, b.x + b.w / 2, b.y + 9);
      if (lf.count === 1 && b.w > 40) {
        // Port LEDs: this rack's GPUs bright, other racks' dim.
        const cw = (b.w - 6) / per;
        for (let k = 0; k < per; k++) {
          const g = lf.idx * per + k;
          const mine = g >= r.first && g < r.first + r.gpus;
          ctx.fillStyle = g >= r.podGpus ? '#0d1319' : mine ? '#7dffc0' : '#1f6b47';
          ctx.fillRect(b.x + 3 + k * cw, b.y + 14, Math.max(1, cw - 1), 5);
        }
      }
    });
  }

  private trayLoad(t: RTray, ld: RackLoads): number {
    return Math.max(t.train ? ld.train : 0, t.serve ? ld.serve : 0);
  }

  private drawOutLinks(ctx: CanvasRenderingContext2D, L: RLayout, ld: RackLoads, hover: RackHit | null): void {
    L.trays.forEach((t, i) => {
      const [ax, ay, bx, by] = t.out;
      const lit = t.train || t.serve;
      const u = this.trayLoad(t, ld);
      const hot = (hover?.type === 'out' || hover?.type === 'tray') && hover.i === i;
      if (!lit) {
        ctx.strokeStyle = 'rgba(42,55,69,0.55)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 4]);
      } else {
        ctx.strokeStyle = u > 0.02 ? utilColor(u, hot ? 1 : 0.75) : 'rgba(139,124,255,0.35)';
        ctx.lineWidth = (hot ? 1.8 : 1) + Math.min(1.5, u) * (L.trays.length > 32 ? 0.5 : 1);
        ctx.setLineDash(u > 0.02 ? [] : [3, 4]);
      }
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    });
    ctx.setLineDash([]);
  }

  private drawUpLinks(ctx: CanvasRenderingContext2D, L: RLayout, p: Pulse, hover: RackHit | null): void {
    const hot = hover?.type === 'up' || hover?.type === 'switch';
    const glow = p.running && p.computing ? 0.45 : 0.25;
    ctx.strokeStyle = `rgba(77,163,255,${hot ? 0.8 : L.mesh ? glow * 0.7 : glow})`;
    ctx.lineWidth = L.mesh ? 0.8 : 1;
    ctx.beginPath();
    if (L.mesh) {
      for (let t = 0; t < L.trays.length; t++)
        for (let s = 0; s < L.switches.length; s++) {
          const [[ax, ay], [bx, by]] = this.upPath(L, t, s);
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
        }
    } else {
      // Backplane: each tray drops to a bus, each switch rises from it.
      for (const t of L.trays) {
        ctx.moveTo(t.box.x + t.box.w / 2, t.box.y + t.box.h);
        ctx.lineTo(t.box.x + t.box.w / 2, L.backY);
      }
      for (const s of L.switches) {
        ctx.moveTo(s.box.x + s.box.w / 2, L.backY);
        ctx.lineTo(s.box.x + s.box.w / 2, s.box.y);
      }
    }
    ctx.stroke();
    if (!L.mesh) {
      const xs = [...L.trays.map((t) => t.box.x + t.box.w / 2), ...L.switches.map((s) => s.box.x + s.box.w / 2)];
      ctx.strokeStyle = `rgba(77,163,255,${hot ? 0.95 : 0.6})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(Math.min(...xs), L.backY);
      ctx.lineTo(Math.max(...xs), L.backY);
      ctx.stroke();
    }
  }

  private drawSide(ctx: CanvasRenderingContext2D, L: RLayout, d: Derived, theme: Theme, hover: RackHit | null): void {
    const serving = L.trays.filter((t) => t.serve);
    if (L.fe) {
      const b = L.fe;
      for (const t of serving) {
        ctx.strokeStyle = 'rgba(139,124,255,0.35)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(t.box.x + t.box.w, t.box.y + 3);
        ctx.lineTo(b.x, b.y + b.h / 2);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      const hot = hover?.type === 'fe';
      ctx.fillStyle = '#1b1838';
      roundRect(ctx, b.x, b.y, b.w, b.h, 5);
      ctx.fill();
      ctx.strokeStyle = hot ? theme.accent : '#5b51b8';
      ctx.lineWidth = hot ? 2 : 1;
      ctx.stroke();
      ctx.font = `9px ${MONO}`;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#c8c0ff';
      ctx.fillText('FRONT-END', b.x + 7, b.y + 14);
      ctx.fillStyle = '#8f86d6';
      ctx.fillText(serving.length ? '→ users · requests' : 'no serving GPUs here', b.x + 7, b.y + 28);
      void d;
    }
    if (L.oob) {
      const b = L.oob;
      // Out-of-band management: a dashed copper run down the side of the trays.
      const x = L.gridRight + 6;
      ctx.strokeStyle = 'rgba(127,141,154,0.45)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(b.x, b.y + b.h / 2);
      ctx.lineTo(x, b.y + b.h / 2);
      if (L.rows.length) {
        ctx.moveTo(x, Math.min(b.y + b.h / 2, L.rows[0]));
        ctx.lineTo(x, Math.max(b.y + b.h / 2, L.rows[L.rows.length - 1]));
        for (const y of L.rows) {
          ctx.moveTo(x, y);
          ctx.lineTo(x - 5, y);
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);
      const hot = hover?.type === 'oob';
      ctx.fillStyle = theme.panel;
      roundRect(ctx, b.x, b.y, b.w, b.h, 5);
      ctx.fill();
      ctx.strokeStyle = hot ? theme.accent : '#3a4654';
      ctx.lineWidth = hot ? 2 : 1;
      ctx.setLineDash(hot ? [] : [3, 2]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = `9px ${MONO}`;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#9aa7b3';
      ctx.fillText('MGMT · out-of-band', b.x + 7, b.y + 13);
      ctx.fillStyle = '#5f6c78';
      ctx.fillText('1G copper', b.x + 7, b.y + 25);
    }
  }

  private drawTrays(ctx: CanvasRenderingContext2D, L: RLayout, p: Pulse, theme: Theme, hover: RackHit | null): void {
    L.trays.forEach((t, i) => {
      const b = t.box;
      const lit = t.train || t.serve;
      const hot = (hover?.type === 'tray' || hover?.type === 'tile') && hover.i === i;
      ctx.fillStyle = lit ? theme.panel : theme.bg;
      roundRect(ctx, b.x, b.y, b.w, b.h, 4);
      ctx.fill();
      ctx.strokeStyle = hot ? theme.accent : lit ? theme.line2 : theme.line;
      ctx.lineWidth = hot ? 2 : 1;
      ctx.stroke();
      if (b.h >= 26 && b.w >= 44) {
        ctx.fillStyle = lit ? '#6f7d8a' : '#3a4654';
        ctx.font = `8px ${MONO}`;
        ctx.textAlign = 'left';
        ctx.fillText(t.count > 1 ? `T${t.idx + 1}–${t.idx + t.count}` : `TRAY ${t.idx + 1}`, b.x + 4, b.y + 9);
      }
      t.tiles.forEach((k, j) => {
        if (k.role) paintTile(ctx, k.box, k.role, t.idx * PER_TRAY + j, p, theme);
        else {
          ctx.strokeStyle = theme.line;
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 2]);
          roundRect(ctx, k.box.x + 0.5, k.box.y + 0.5, k.box.w - 1, k.box.h - 1, 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        if (hover?.type === 'tile' && hover.i === i && hover.k === j) {
          ctx.strokeStyle = '#e6f5ff';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(k.box.x - 1, k.box.y - 1, k.box.w + 2, k.box.h + 2);
        }
      });
    });
  }

  private drawSwitches(ctx: CanvasRenderingContext2D, L: RLayout, p: Pulse, theme: Theme, hover: RackHit | null): void {
    const busy = p.running && p.computing;
    L.switches.forEach((s, i) => {
      const b = s.box;
      const hot = hover?.type === 'switch' && hover.i === i;
      ctx.fillStyle = '#0f1d2e';
      roundRect(ctx, b.x, b.y, b.w, b.h, 4);
      ctx.fill();
      ctx.strokeStyle = hot ? theme.accent : SCALE_UP;
      ctx.lineWidth = hot ? 2 : 1;
      ctx.stroke();
      // Activity lights.
      const n = Math.max(2, Math.floor((b.w - 8) / 5));
      for (let k = 0; k < n; k++) {
        const on = busy ? Math.sin(p.time * 16 + k * 1.9 + i) > -0.3 : Math.sin(p.time * 3 + k * 2.3 + i) > 0.8;
        ctx.fillStyle = on ? '#9ccfff' : '#1d3552';
        ctx.fillRect(b.x + 4 + k * 5, b.y + b.h - 6, 3, 2);
      }
      if (b.w >= 30) {
        ctx.fillStyle = '#9ccfff';
        ctx.font = `8px ${MONO}`;
        ctx.textAlign = 'center';
        ctx.fillText(s.count > 1 ? `SU${s.idx + 1}–${s.idx + s.count}` : `SU${s.idx + 1}`, b.x + b.w / 2, b.y + 10);
      }
    });
  }

  private stepParticles(ctx: CanvasRenderingContext2D, L: RLayout, d: Derived, ld: RackLoads, p: Pulse, dt: number): void {
    const n = L.trays.length;
    const thin = n > 32 ? 0.4 : n > 16 ? 0.7 : 1;
    if (this.outAcc.length !== n) this.outAcc = Array.from({ length: n }, () => Math.random());
    if (this.upAcc.length !== n) this.upAcc = Array.from({ length: n }, () => Math.random());
    // Spawn.
    L.trays.forEach((t, i) => {
      const u = this.trayLoad(t, ld);
      if (u > 0.02) {
        const rate = 3 * Math.min(1.3, u) * (t.train ? p.burst : 1) * thin;
        this.outAcc[i] += dt * rate;
        while (this.outAcc[i] >= 1) {
          this.outAcc[i] -= 1;
          if (this.out.length < 400) this.out.push({ tray: i, t: 0, up: Math.random() < 0.6, kv: t.serve && (!t.train || Math.random() < 0.5) });
        }
      }
      // Scale-up: tensor-parallel traffic during compute; serving replicas talk constantly.
      const act = t.train ? (p.running ? (p.computing ? 4 : 0.3) : 0.2) : t.serve ? 3 : 0;
      this.upAcc[i] += dt * act * thin;
      while (this.upAcc[i] >= 1) {
        this.upAcc[i] -= 1;
        if (this.up.length < 400 && L.switches.length)
          this.up.push({ a: i, sw: Math.floor(Math.random() * L.switches.length), b: Math.floor(Math.random() * n), t: 0 });
      }
    });
    if (L.fe) {
      const serving = L.trays.map((t, i) => (t.serve ? i : -1)).filter((i) => i >= 0);
      if (serving.length) {
        this.feAcc += dt * Math.min(8, 1 + serving.length * 0.5);
        while (this.feAcc >= 1) {
          this.feAcc -= 1;
          if (this.fe.length < 120) this.fe.push({ tray: serving[Math.floor(Math.random() * serving.length)], t: 0, inbound: true });
        }
      }
    }
    // Scale-out packets.
    const alive: OutParticle[] = [];
    for (const q of this.out) {
      const t = L.trays[q.tray];
      if (!t) continue;
      const u = this.trayLoad(t, ld);
      q.t += dt * 0.9 * (u > d.knee ? 1 / (1 + (u - d.knee) * 6) : 1);
      if (q.t >= 1) continue;
      alive.push(q);
      const [ax, ay, bx, by] = t.out;
      const a = q.up ? q.t : 1 - q.t;
      const x = ax + (bx - ax) * a;
      const y = ay + (by - ay) * a;
      ctx.fillStyle = q.kv ? KV : utilColor(Math.max(0.5, u), 0.95);
      ctx.beginPath();
      ctx.arc(x, y, 1.7, 0, Math.PI * 2);
      ctx.fill();
    }
    this.out = alive;
    // Scale-up packets: tray → switch → another tray.
    const aliveUp: UpParticle[] = [];
    for (const q of this.up) {
      if (!L.trays[q.a] || !L.trays[q.b] || !L.switches[q.sw]) continue;
      q.t += dt * 1.8;
      if (q.t >= 2) continue;
      aliveUp.push(q);
      const [x, y] = q.t < 1 ? along(this.upPath(L, q.a, q.sw), q.t) : along(this.upPath(L, q.b, q.sw), 2 - q.t);
      ctx.fillStyle = '#9ccfff';
      ctx.beginPath();
      ctx.arc(x, y, 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
    this.up = aliveUp;
    // Front-end requests and replies.
    if (L.fe) {
      const f = L.fe;
      const aliveFe: FeParticle[] = [];
      for (const q of this.fe) {
        const t = L.trays[q.tray];
        if (!t) continue;
        q.t += dt * 1.2;
        if (q.t >= 1) {
          if (!q.inbound) continue;
          q.inbound = false;
          q.t = 0;
        }
        aliveFe.push(q);
        const a = q.inbound ? q.t : 1 - q.t;
        const x = f.x + (t.box.x + t.box.w - f.x) * a;
        const y = f.y + f.h / 2 + (t.box.y + 3 - f.y - f.h / 2) * a;
        ctx.fillStyle = q.inbound ? REQ : SERVE;
        ctx.beginPath();
        ctx.arc(x, y, 1.4, 0, Math.PI * 2);
        ctx.fill();
      }
      this.fe = aliveFe;
    }
  }

  private drawLegend(ctx: CanvasRenderingContext2D, d: Derived, w: number, h: number): void {
    const y = h - 10;
    let x = 12;
    ctx.font = `9px ${MONO}`;
    ctx.textAlign = 'left';
    const item = (draw: () => void, label: string, width = 16) => {
      if (x + width + 5 + ctx.measureText(label).width > w - 8) return;
      draw();
      ctx.fillStyle = '#56636f';
      ctx.fillText(label, x + width + 5, y);
      x += width + 5 + ctx.measureText(label).width + 14;
    };
    item(() => {
      ctx.strokeStyle = SCALE_UP;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, y - 3);
      ctx.lineTo(x + 16, y - 3);
      ctx.stroke();
    }, 'scale-up · inside the rack');
    item(() => {
      const g = ctx.createLinearGradient(x, 0, x + 40, 0);
      for (let i = 0; i <= 10; i++) g.addColorStop(i / 10, utilColor((i / 10) * 1.1));
      ctx.fillStyle = g;
      ctx.fillRect(x, y - 4, 40, 3);
    }, 'scale-out · north to the leaves, by load', 40);
    if (d.servingUnlocked)
      item(() => {
        ctx.fillStyle = SERVE;
        ctx.beginPath();
        ctx.arc(x + 4, y - 3, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }, 'front-end', 8);
    item(() => {
      ctx.strokeStyle = MGMT;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, y - 3);
      ctx.lineTo(x + 16, y - 3);
      ctx.stroke();
      ctx.setLineDash([]);
    }, 'management');
  }

  // ------------------------------------------------------------------ inspector

  hitTest(x: number, y: number): RackHit | null {
    const L = this.L;
    if (!L) return null;
    for (let i = 0; i < L.trays.length; i++) {
      const t = L.trays[i];
      if (!inBox(t.box, x, y, 2)) continue;
      for (let k = 0; k < t.tiles.length; k++) if (inBox(t.tiles[k].box, x, y, 1)) return { type: 'tile', i, k };
      return { type: 'tray', i };
    }
    for (let i = 0; i < L.leaves.length; i++) if (inBox(L.leaves[i].box, x, y, 2)) return { type: 'leaf', i };
    for (let i = 0; i < L.switches.length; i++) if (inBox(L.switches[i].box, x, y, 2)) return { type: 'switch', i };
    if (L.fe && inBox(L.fe, x, y, 2)) return { type: 'fe' };
    if (L.oob && inBox(L.oob, x, y, 2)) return { type: 'oob' };
    if (inBox(L.north, x, y, 2)) return { type: 'north' };
    let best = -1;
    let bestD = 5;
    L.trays.forEach((t, i) => {
      const dd = segDist(x, y, t.out[0], t.out[1], t.out[2], t.out[3]);
      if (dd < bestD) {
        bestD = dd;
        best = i;
      }
    });
    if (best >= 0) return { type: 'out', i: best };
    if (L.mesh) {
      for (let t = 0; t < L.trays.length; t++)
        for (let s = 0; s < L.switches.length; s++) {
          const [[ax, ay], [bx, by]] = this.upPath(L, t, s);
          if (segDist(x, y, ax, ay, bx, by) < 4) return { type: 'up' };
        }
    } else if (Math.abs(y - L.backY) < 5) return { type: 'up' };
    return null;
  }

  describe(s: GameState, d: Derived, hit: RackHit, fault: Fault | null = null): Rows | null {
    const L = this.L;
    const r = this.info;
    const ld = this.loads;
    if (!L || !r || !ld) return null;
    const speed = linkLabel(d.linkSpeed);
    const per = K.fabric[2].portsPerSwitch;
    const rack = `rack ${r.rack + 1}`;
    switch (hit.type) {
      case 'north':
        return [
          'Northbound: leaf uplinks',
          ['Each leaf', `${ld.uplinksPerLeaf} × ${speed} to ${ld.spines} spines`],
          ['Hottest leaf', pct(ld.leafUp)],
          ld.above ? `Spines climb on to ${ld.above} super-spine planes and the other pods.` : 'The spines are the top of this fabric.',
          'Click to go back out to the leaves and spines.',
        ];
      case 'leaf': {
        const lf = L.leaves[hit.i];
        if (!lf) return null;
        const u = ld.leafUp * Math.min(1, lf.gpus / (per * lf.count));
        return [
          lf.count > 1 ? `Leaves ${lf.idx + 1}–${lf.idx + lf.count}` : `Leaf ${lf.idx + 1}`,
          ['This rack', `${fmtCount(lf.mine)} of its ${fmtCount(per * lf.count)} ports`],
          ['Other racks', `${fmtCount(Math.max(0, lf.gpus - lf.mine))} GPUs`],
          ['Uplinks', `${ld.uplinksPerLeaf} × ${speed} to the spines`],
          ['Uplink load', pct(u)],
          'Scale-out starts here: a GPU reaches any GPU outside its rack through its leaf.',
        ];
      }
      case 'out': {
        const t = L.trays[hit.i];
        if (!t) return null;
        const lf = L.leaves[t.leaf];
        const u = this.trayLoad(t, ld);
        return [
          `Scale-out: tray ${t.idx + 1} → leaf ${lf.idx + 1}`,
          ['Links', `${PER_TRAY * t.count} × ${speed}, one NIC per GPU`],
          ['Load', t.train || t.serve ? pct(u) : 'dark (no GPUs)'],
          ['Carries', t.train ? 'data-parallel gradients' : d.kvOnFabric ? 'KV cache between serving GPUs' : 'almost nothing (serving)'],
          'These are the GPU ports the game scores. Faster accelerators push more gradients through them.',
        ];
      }
      case 'tray': {
        const t = L.trays[hit.i];
        if (!t) return null;
        const real = t.tiles.filter((k) => k.role);
        const train = real.filter((k) => k.role === 'train').length;
        return [
          t.count > 1 ? `Compute trays ${t.idx + 1}–${t.idx + t.count} (drawn as one)` : `Compute tray ${t.idx + 1}`,
          ['GPUs', real.length ? `${PER_TRAY * t.count} · ${train ? 'training' : 'serving'}${train && train < real.length ? ' + serving' : ''}` : 'empty slots'],
          ['Scale-up', `every GPU → all ${L.nSwitches} switches`],
          ['Scale-out', `one ${speed} NIC per GPU → leaf ${L.leaves[t.leaf].idx + 1}`],
          real.length ? 'Hover a GPU for its numbers.' : 'Buy GPUs to fill these slots.',
        ];
      }
      case 'tile': {
        const t = L.trays[hit.i];
        const k = t?.tiles[hit.k];
        if (!t || !k) return null;
        const g = r.first + k.gpu;
        const title = k.count > 1 ? `GPUs ${g + 1}–${g + k.count}` : `GPU ${g + 1}`;
        if (!k.role) return [`${title} · empty slot`, ['Where', `${rack}, tray ${t.idx + 1}`], 'No GPU here yet.'];
        return gpuRows(s, d, k.role, title, `${rack}, tray ${t.idx + 1}`, [['Leaf port', `leaf ${Math.floor(g / per) + 1}, port ${(g % per) + 1}`]], faultAt(fault, g, k.count));
      }
      case 'switch': {
        const sw = L.switches[hit.i];
        if (!sw) return null;
        return [
          sw.count > 1 ? `Scale-up switches ${sw.idx + 1}–${sw.idx + sw.count}` : `Scale-up switch ${sw.idx + 1} of ${L.nSwitches}`,
          ['Wiring', `a link to each of the ${fmtCount(r.size)} GPUs`],
          ['Domain', `${fmtCount(r.size)} GPUs, one hop apart`],
          'Tensor-parallel traffic stays down here, at memory speed: it never touches the fabric you build. Domains grow with each accelerator generation.',
        ];
      }
      case 'up':
        return [
          'Scale-up links',
          ['Domain', `${fmtCount(r.size)} GPUs × ${L.nSwitches} switches`],
          ['Carries', 'activations between GPUs that share a layer'],
          ['Busy', 'during the forward and backward pass; quiet while GPUs wait on the all-reduce'],
          'Drawn for reference: the game scores the scale-out side.',
        ];
      case 'fe':
        return [
          'Front-end network',
          ['Serving trays here', `${L.trays.filter((t) => t.serve).length}`],
          ['Carries', 'prompts in, tokens out'],
          ['Cluster serves', `${fmt(d.servingRate)} tok/s`],
          'A separate Ethernet: user requests never touch the backend fabric.',
        ];
      case 'oob':
        return ['Out-of-band management', ['Speed', '1G copper'], 'Power, boot, firmware and telemetry. It carries no user or training traffic, and keeps working when the fabric does not.'];
    }
    return null;
  }
}

/** Roles of the GPUs in a rack, matching the leaf-spine view (serving GPUs sit at the end of each leaf). */
function rackRoles(r: RackInfo): Role[] {
  const per = K.fabric[2].portsPerSwitch;
  const out: Role[] = [];
  const cache = new Map<number, Role[]>();
  for (let j = 0; j < r.gpus; j++) {
    const g = r.first + j;
    const leaf = Math.floor(g / per);
    let rl = cache.get(leaf);
    if (!rl) {
      const lg = Math.max(0, Math.min(per, r.podGpus - leaf * per));
      const ns = Math.round(lg * r.share);
      rl = roles(lg, ns, Math.round(ns * r.idleFrac), r.disagg);
      cache.set(leaf, rl);
    }
    out.push(rl[g - leaf * per] ?? 'train');
  }
  return out;
}

function along(pts: [number, number][], t: number): [number, number] {
  const seg: number[] = [0];
  for (let i = 1; i < pts.length; i++) seg.push(seg[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const dist = Math.max(0, Math.min(1, t)) * seg[seg.length - 1];
  for (let i = 1; i < pts.length; i++) {
    if (dist <= seg[i] || i === pts.length - 1) {
      const a = pts[i - 1];
      const b = pts[i];
      const f = Math.min(1, Math.max(0, (dist - seg[i - 1]) / Math.max(1e-6, seg[i] - seg[i - 1])));
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    }
  }
  return pts[pts.length - 1];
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
