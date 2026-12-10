/**
 * Fabric animation. Purely visual: reads GameState + Derived, never mutates them.
 *
 * Stage 0: a top-of-rack switch with GPUs hanging off its ports.
 * Stage 1: a chassis — line cards (bottom) meshed to fabric modules (top) over ECMP-hashed links.
 * Stage 2: leaf-spine — the same picture exploded into separate boxes.
 */
import { hash01 } from '../core/rng';
import { K, level, type Derived, type GameState } from '../core';
import { setupCanvas } from './dom';

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Link {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  /** Displayed utilization (eased toward target). */
  shown: number;
  target: number;
  ecmp: boolean;
  serving: boolean;
  spawnAcc: number;
}

interface Particle {
  link: number;
  t: number;
  up: boolean;
}

interface GpuTile extends Box {
  serving: boolean;
}

interface Layout {
  key: string;
  boxes: { box: Box; label: string; kind: 'switch' | 'chassis' | 'fm' | 'lc' | 'spine' | 'leaf' | 'port' | 'portOff' }[];
  links: Link[];
  gpus: GpuTile[];
  /** Indices of ECMP links (the ones hashing applies to). */
  ecmp: number[];
  note: string;
  /** Each drawn leaf stands for this many real leaves. */
  leafGroup: number;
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

export class FabricView {
  private layout: Layout | null = null;
  private particles: Particle[] = [];
  private rehashFlash = 0;
  private lastHashSeed = -1;
  private elephantPhase = 0;
  private time = 0;

  constructor(private canvas: HTMLCanvasElement) {}

  flashRehash(): void {
    this.rehashFlash = 1;
  }

  /** A manual training step: send a burst of gradient packets over every training link. */
  burst(): void {
    const l = this.layout;
    if (!l) return;
    l.links.forEach((link, i) => {
      if (link.serving) return;
      const n = l.links.length > 60 ? 1 : 4;
      for (let k = 0; k < n; k++) this.particles.push({ link: i, t: -k * 0.12, up: k % 2 === 0 });
    });
  }

  render(s: GameState, d: Derived, dt: number): void {
    const { ctx, w, h } = setupCanvas(this.canvas);
    this.time += dt;
    const layout = this.ensureLayout(s, d, w, h);
    this.updateLinkTargets(s, d, layout);
    if (s.fabric.hashSeed !== this.lastHashSeed) {
      if (this.lastHashSeed !== -1) this.rehashFlash = 1;
      this.lastHashSeed = s.fabric.hashSeed;
    }
    this.rehashFlash = Math.max(0, this.rehashFlash - dt * 1.6);

    ctx.clearRect(0, 0, w, h);
    this.drawBoxes(ctx, layout);
    this.drawLinks(ctx, layout, d, dt);
    this.drawParticles(ctx, layout, d, dt, s);
    this.drawGpus(ctx, layout, d);
    this.drawElephant(ctx, layout, s, dt);
    this.drawOverlay(ctx, s, d, layout, w, h);
  }

  // ---------------------------------------------------------------- layout

  private ensureLayout(s: GameState, d: Derived, w: number, h: number): Layout {
    const gpus = d.gpus;
    const nServe = Math.round(d.nServe);
    const key = [s.fabric.stage, s.fabric.ports, s.fabric.uplinks, gpus, nServe, w, h].join('|');
    if (this.layout?.key === key) return this.layout;
    const old = this.layout;
    const l =
      s.fabric.stage === 0
        ? layoutTor(s, gpus, nServe, w, h)
        : s.fabric.stage === 1
          ? layoutChassis(s, gpus, nServe, w, h)
          : layoutLeafSpine(s, gpus, nServe, w, h);
    l.key = key;
    // Carry displayed utilization over so colors don't snap on relayout.
    if (old) {
      for (let i = 0; i < l.links.length && i < old.links.length; i++) l.links[i].shown = old.links[i].shown;
    }
    if (!old || old.links.length !== l.links.length) this.particles = [];
    this.layout = l;
    return l;
  }

  private updateLinkTargets(s: GameState, d: Derived, l: Layout): void {
    const elephant = s.elephant;
    const hBase = d.imbalance - (elephant ? elephant.strength : 0);
    const n = l.ecmp.length;
    // Deterministic per-link weights from the hash seed: mean 1, hottest 1 + h.
    const z = l.ecmp.map((_, i) => hash01(s.fabric.hashSeed, i));
    const zMean = z.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const zMax = Math.max(...z, zMean + 1e-6);
    const rho = d.uRun / (1 + d.imbalance);
    l.ecmp.forEach((li, i) => {
      let wgt = 1 + (hBase * (z[i] - zMean)) / (zMax - zMean);
      if (elephant && i === elephant.link % n) wgt = 1 + d.imbalance;
      l.links[li].target = Math.max(0.02, rho * Math.max(0.05, wgt));
    });
    for (const link of l.links) {
      if (link.ecmp) continue;
      // Host ports: in stage 0 they're the bottleneck; later they run at g / linkCap.
      link.target = link.serving ? 0.25 : s.fabric.stage === 0 ? d.uRun : Math.min(1.2, d.gpuRate / d.linkCap);
      if (d.nTrain <= 0 && !link.serving) link.target = 0;
    }
    if (level(s, 'scheduler') === 0) {
      // Without the scheduler, training only happens on clicks: links idle between steps.
      for (const link of l.links) if (!link.serving) link.target *= this.clickPulse;
    }
  }

  /** 0..1 activity from recent manual steps (set by UI on click). */
  clickPulse = 0;

  // ---------------------------------------------------------------- drawing

  private drawBoxes(ctx: CanvasRenderingContext2D, l: Layout): void {
    for (const { box, label, kind } of l.boxes) {
      if (kind === 'port' || kind === 'portOff') {
        ctx.fillStyle = kind === 'port' ? '#2f6f52' : '#0d1218';
        ctx.strokeStyle = kind === 'port' ? '#39d98a' : '#243140';
        roundRect(ctx, box.x, box.y, box.w, box.h, 2);
        ctx.fill();
        ctx.stroke();
        continue;
      }
      if (kind === 'chassis') {
        ctx.strokeStyle = '#2a3745';
        ctx.lineWidth = 1.5;
        roundRect(ctx, box.x, box.y, box.w, box.h, 12);
        ctx.stroke();
        ctx.fillStyle = 'rgba(20,28,37,0.35)';
        ctx.fill();
        ctx.fillStyle = '#4d5a67';
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'left';
        ctx.fillText(label, box.x + 10, box.y + 14);
        continue;
      }
      const grad = ctx.createLinearGradient(0, box.y, 0, box.y + box.h);
      grad.addColorStop(0, '#1b2733');
      grad.addColorStop(1, '#131c26');
      ctx.fillStyle = grad;
      roundRect(ctx, box.x, box.y, box.w, box.h, kind === 'switch' ? 8 : 4);
      ctx.fill();
      ctx.strokeStyle = kind === 'spine' || kind === 'fm' ? '#33506a' : '#2c3e50';
      ctx.lineWidth = 1;
      ctx.stroke();
      if (label && box.w > 26) {
        ctx.fillStyle = '#7d8b99';
        ctx.font = `${kind === 'switch' ? 12 : 9}px ui-monospace, monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, box.x + box.w / 2, box.y + box.h / 2);
        ctx.textBaseline = 'alphabetic';
      }
    }
  }

  private drawLinks(ctx: CanvasRenderingContext2D, l: Layout, d: Derived, dt: number): void {
    const ease = 1 - Math.exp(-dt * 5);
    const dense = l.ecmp.length > 120;
    for (const link of l.links) {
      link.shown += (link.target - link.shown) * ease;
      const u = link.shown;
      ctx.lineWidth = link.ecmp ? (dense ? 1 : 1.6) + Math.min(1.5, u) * (dense ? 0.5 : 1.2) : 1.4;
      if (link.serving) {
        ctx.strokeStyle = 'rgba(139,124,255,0.35)';
        ctx.setLineDash([3, 4]);
      } else {
        ctx.strokeStyle = utilColor(u, dense ? 0.55 : 0.8);
        ctx.setLineDash([]);
      }
      ctx.beginPath();
      ctx.moveTo(link.ax, link.ay);
      ctx.lineTo(link.bx, link.by);
      ctx.stroke();
      // Buffer queue at the upper end when the link runs past the congestion knee.
      if (!link.serving && u > d.knee && !dense) {
        const q = Math.min(6, Math.ceil((u - d.knee) * 14));
        ctx.fillStyle = utilColor(u, 0.9);
        for (let i = 0; i < q; i++) ctx.fillRect(link.ax - 4 + (i % 2) * 5, link.ay + 3 + Math.floor(i / 2) * 4, 3, 2);
      }
    }
    ctx.setLineDash([]);
    if (this.rehashFlash > 0 && l.ecmp.length) {
      ctx.strokeStyle = `rgba(200,240,255,${0.5 * this.rehashFlash})`;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      for (const li of l.ecmp) {
        const k = l.links[li];
        ctx.moveTo(k.ax, k.ay);
        ctx.lineTo(k.bx, k.by);
      }
      ctx.stroke();
    }
  }

  private drawParticles(ctx: CanvasRenderingContext2D, l: Layout, d: Derived, dt: number, s: GameState): void {
    const maxParticles = 600;
    const perLinkRate = Math.min(6, 2.2 + Math.log10(1 + Number(d.throughput)) * 0.25);
    l.links.forEach((link, i) => {
      if (link.serving) return;
      const u = Math.min(1.3, link.shown);
      link.spawnAcc += dt * perLinkRate * u * (l.links.length > 200 ? 0.25 : 1);
      while (link.spawnAcc >= 1) {
        link.spawnAcc -= 1;
        if (this.particles.length < maxParticles) this.particles.push({ link: i, t: 0, up: Math.random() < 0.5 });
      }
    });
    const alive: Particle[] = [];
    for (const p of this.particles) {
      const link = l.links[p.link];
      if (!link) continue;
      const u = link.shown;
      const slow = u > d.knee ? 1 / (1 + (u - d.knee) * 6) : 1;
      p.t += dt * 0.9 * slow;
      if (p.t >= 1) continue;
      alive.push(p);
      if (p.t < 0) continue;
      const t = p.up ? 1 - p.t : p.t;
      const x = link.ax + (link.bx - link.ax) * t;
      const y = link.ay + (link.by - link.ay) * t;
      ctx.fillStyle = utilColor(Math.max(0.5, u), 0.95);
      ctx.beginPath();
      ctx.arc(x, y, l.links.length > 200 ? 1.2 : 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
    this.particles = alive;
    void s;
  }

  private drawGpus(ctx: CanvasRenderingContext2D, l: Layout, d: Derived): void {
    const util = d.util;
    for (const g of l.gpus) {
      const big = g.w >= 20;
      ctx.fillStyle = '#121a22';
      roundRect(ctx, g.x, g.y, g.w, g.h, big ? 4 : 1);
      ctx.fill();
      if (g.serving) {
        ctx.fillStyle = 'rgba(139,124,255,0.85)';
        roundRect(ctx, g.x, g.y, g.w, g.h, big ? 4 : 1);
        ctx.fill();
      } else {
        // Fill level = utilization: idle (network-starved) GPUs look hollow.
        const fh = g.h * util;
        ctx.fillStyle = util > 0.95 ? 'rgba(57,217,138,0.9)' : util > 0.6 ? 'rgba(255,200,87,0.9)' : 'rgba(255,93,93,0.9)';
        if (this.clickPulse <= 0.02 && d.trainingRate === 0) ctx.fillStyle = 'rgba(57,217,138,0.25)';
        ctx.fillRect(g.x, g.y + g.h - fh, g.w, fh);
      }
      if (big) {
        ctx.strokeStyle = g.serving ? '#8b7cff' : '#2c3e50';
        ctx.lineWidth = 1;
        roundRect(ctx, g.x, g.y, g.w, g.h, 4);
        ctx.stroke();
        ctx.fillStyle = g.serving ? '#e8e4ff' : '#0a0e13';
        ctx.font = '9px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(g.serving ? 'SERVE' : 'GPU', g.x + g.w / 2, g.y + g.h / 2 + 3);
      }
    }
  }

  private drawElephant(ctx: CanvasRenderingContext2D, l: Layout, s: GameState, dt: number): void {
    const e = s.elephant;
    if (!e || !l.ecmp.length) return;
    const link = l.links[l.ecmp[e.link % l.ecmp.length]];
    this.elephantPhase = (this.elephantPhase + dt * 0.25) % 1;
    const pulse = 0.5 + 0.5 * Math.sin(this.time * 6);
    ctx.strokeStyle = `rgba(255,138,61,${0.35 + 0.35 * pulse})`;
    ctx.lineWidth = 6 + 4 * e.strength;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(link.ax, link.ay);
    ctx.lineTo(link.bx, link.by);
    ctx.stroke();
    // The elephant itself: a fat slow capsule crawling along the link.
    const t = this.elephantPhase;
    const len = 0.22;
    const t0 = Math.max(0, t - len);
    ctx.strokeStyle = '#ff8a3d';
    ctx.lineWidth = 5 + 5 * Math.min(1.2, e.strength);
    ctx.beginPath();
    ctx.moveTo(link.ax + (link.bx - link.ax) * t0, link.ay + (link.by - link.ay) * t0);
    ctx.lineTo(link.ax + (link.bx - link.ax) * t, link.ay + (link.by - link.ay) * t);
    ctx.stroke();
    ctx.lineCap = 'butt';
    const mx = (link.ax + link.bx) / 2;
    const my = (link.ay + link.by) / 2;
    ctx.font = 'bold 11px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffb27a';
    ctx.fillText(`ELEPHANT FLOW ${Math.round(e.remaining)}s`, mx, my - 12);
  }

  private drawOverlay(ctx: CanvasRenderingContext2D, s: GameState, d: Derived, l: Layout, w: number, h: number): void {
    ctx.font = '11px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#7d8b99';
    const stageName = ['TOP-OF-RACK SWITCH', 'CHASSIS SWITCH', 'LEAF-SPINE FABRIC'][s.fabric.stage];
    ctx.fillText(`${stageName} · ${K.linkSpeeds[level(s, 'optics')]}G links`, 12, 18);
    ctx.fillStyle = '#4d5a67';
    ctx.fillText(l.note, 12, 33);
    // Legend
    const lx = w - 190;
    const ly = h - 16;
    const grad = ctx.createLinearGradient(lx, 0, lx + 100, 0);
    for (let i = 0; i <= 10; i++) grad.addColorStop(i / 10, utilColor(i / 10 * 1.1));
    ctx.fillStyle = grad;
    ctx.fillRect(lx, ly, 100, 4);
    ctx.fillStyle = '#4d5a67';
    ctx.font = '9px ui-monospace, monospace';
    ctx.fillText('0%', lx - 16, ly + 5);
    ctx.fillText('100%+  link utilization', lx + 104, ly + 5);
    if (d.nServe > 0) {
      ctx.fillStyle = '#8b7cff';
      ctx.fillRect(12, h - 18, 8, 8);
      ctx.fillStyle = '#7d8b99';
      ctx.fillText('serving (frontend network)', 26, h - 10);
    }
  }
}

// -------------------------------------------------------------------- layouts

function emptyLayout(): Layout {
  return { key: '', boxes: [], links: [], gpus: [], ecmp: [], note: '', leafGroup: 1 };
}

function mkLink(ax: number, ay: number, bx: number, by: number, ecmp: boolean, serving = false): Link {
  return { ax, ay, bx, by, shown: 0, target: 0, ecmp, serving, spawnAcc: Math.random() };
}

function layoutTor(s: GameState, gpus: number, nServe: number, w: number, h: number): Layout {
  const l = emptyLayout();
  const maxPorts = K.ports[0].max;
  const sw: Box = { x: w * 0.14, y: h * 0.2, w: w * 0.72, h: 50 };
  l.boxes.push({ box: sw, label: 'ToR switch', kind: 'switch' });
  const slotW = sw.w / maxPorts;
  const gw = Math.min(58, slotW * 0.8);
  const gh = 46;
  const gy = h * 0.64;
  for (let i = 0; i < maxPorts; i++) {
    const px = sw.x + slotW * (i + 0.5);
    const licensed = i < s.fabric.ports;
    l.boxes.push({
      box: { x: px - 7, y: sw.y + sw.h - 12, w: 14, h: 8 },
      label: '',
      kind: licensed ? 'port' : 'portOff',
    });
    if (i < gpus) {
      const serving = i >= gpus - nServe;
      l.links.push(mkLink(px, sw.y + sw.h - 3, px, gy, false, serving));
      l.gpus.push({ x: px - gw / 2, y: gy, w: gw, h: gh, serving });
    }
  }
  l.note = `${gpus}/${s.fabric.ports} ports used · non-blocking ASIC`;
  return l;
}

function layoutChassis(s: GameState, gpus: number, nServe: number, w: number, h: number): Layout {
  const l = emptyLayout();
  const nLc = Math.max(1, Math.round(s.fabric.ports / K.ports[1].per));
  const nFm = Math.max(1, Math.round(s.fabric.uplinks / K.uplinks[1].per));
  const ch: Box = { x: w * 0.06, y: h * 0.1, w: w * 0.88, h: h * 0.5 };
  l.boxes.push({ box: ch, label: 'chassis', kind: 'chassis' });
  const fmY = ch.y + 26;
  const lcY = ch.y + ch.h - 30;
  const fmSlot = (ch.w - 20) / nFm;
  const lcSlot = (ch.w - 20) / 8;
  const fms: Box[] = [];
  for (let i = 0; i < nFm; i++) {
    const b = { x: ch.x + 10 + fmSlot * i + 2, y: fmY, w: fmSlot - 4, h: 16 };
    fms.push(b);
    l.boxes.push({ box: b, label: fmSlot > 40 ? 'FM' : '', kind: 'fm' });
  }
  const lcs: Box[] = [];
  for (let i = 0; i < nLc; i++) {
    const b = { x: ch.x + 10 + lcSlot * i + 3, y: lcY, w: lcSlot - 6, h: 18 };
    lcs.push(b);
    l.boxes.push({ box: b, label: `LC${i + 1}`, kind: 'lc' });
  }
  for (const lc of lcs) {
    for (const fm of fms) {
      l.ecmp.push(l.links.length);
      l.links.push(mkLink(fm.x + fm.w / 2, fm.y + fm.h, lc.x + lc.w / 2, lc.y, true));
    }
  }
  // GPUs: 16 per line card in a 8×2 grid below the chassis.
  const gy = ch.y + ch.h + 16;
  let gi = 0;
  for (let c = 0; c < nLc; c++) {
    const lc = lcs[c];
    const cell = Math.min(10, (lc.w - 2) / 8);
    for (let k = 0; k < K.ports[1].per && gi < gpus; k++, gi++) {
      const col = k % 8;
      const row = Math.floor(k / 8);
      const serving = gi >= gpus - nServe;
      l.gpus.push({ x: lc.x + 1 + col * cell, y: gy + row * (cell + 2), w: cell - 2, h: cell - 2, serving });
    }
    if (c * K.ports[1].per < gpus) {
      l.links.push(mkLink(lc.x + lc.w / 2, lc.y + lc.h, lc.x + lc.w / 2, gy - 2, false));
    }
  }
  l.note = `${gpus}/${s.fabric.ports} ports · ${nLc} line cards · ${nFm} fabric modules · ${s.fabric.uplinks} ECMP links`;
  return l;
}

function layoutLeafSpine(s: GameState, gpus: number, nServe: number, w: number, h: number): Layout {
  const l = emptyLayout();
  const perLeaf = K.ports[2].per;
  const realLeaves = Math.max(1, Math.ceil(s.fabric.ports / perLeaf));
  const realSpines = Math.max(2, Math.round(s.fabric.uplinks / K.uplinks[2].per));
  const maxDrawn = Math.max(4, Math.floor((w - 40) / 22));
  const group = Math.ceil(realLeaves / maxDrawn);
  const nLeaves = Math.ceil(realLeaves / group);
  const nSpines = Math.min(realSpines, Math.max(2, Math.floor((w - 40) / 30)));
  const spineY = h * 0.1;
  const leafY = h * 0.56;
  const spineSlot = (w - 40) / nSpines;
  const leafSlot = (w - 40) / nLeaves;
  const spines: Box[] = [];
  for (let i = 0; i < nSpines; i++) {
    const b = { x: 20 + spineSlot * i + spineSlot * 0.15, y: spineY, w: spineSlot * 0.7, h: 18 };
    spines.push(b);
    l.boxes.push({ box: b, label: spineSlot > 44 ? `S${i + 1}` : '', kind: 'spine' });
  }
  const leaves: Box[] = [];
  for (let i = 0; i < nLeaves; i++) {
    const b = { x: 20 + leafSlot * i + leafSlot * 0.1, y: leafY, w: leafSlot * 0.8, h: 16 };
    leaves.push(b);
    l.boxes.push({ box: b, label: leafSlot > 44 ? `L${i + 1}` : '', kind: 'leaf' });
  }
  for (const lf of leaves) {
    for (const sp of spines) {
      l.ecmp.push(l.links.length);
      l.links.push(mkLink(sp.x + sp.w / 2, sp.y + sp.h, lf.x + lf.w / 2, lf.y, true));
    }
  }
  // GPUs under each drawn leaf: a 4×8 grid (×group).
  const gy = leafY + 26;
  const gpusPerDrawn = perLeaf * group;
  let gi = 0;
  for (let i = 0; i < nLeaves; i++) {
    const lf = leaves[i];
    const cols = 4;
    const cell = Math.max(2, Math.min(7, lf.w / cols));
    const shown = Math.min(gpusPerDrawn, gpus - gi);
    const rows = Math.ceil(perLeaf / cols);
    for (let k = 0; k < perLeaf && k * group < shown; k++) {
      const idx = gi + k * group;
      const serving = idx >= gpus - nServe;
      l.gpus.push({
        x: lf.x + (lf.w - cols * cell) / 2 + (k % cols) * cell,
        y: gy + Math.floor(k / cols) * cell,
        w: cell - 1,
        h: cell - 1,
        serving,
      });
    }
    if (shown > 0) l.links.push(mkLink(lf.x + lf.w / 2, lf.y + lf.h, lf.x + lf.w / 2, gy - 2, false));
    gi += gpusPerDrawn;
    void rows;
  }
  l.leafGroup = group;
  l.note =
    `${gpus}/${s.fabric.ports} ports · ${realLeaves} leaves · ${realSpines} spines · ${s.fabric.uplinks} ECMP uplinks` +
    (group > 1 ? ` · each leaf drawn = ${group}` : '');
  return l;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
