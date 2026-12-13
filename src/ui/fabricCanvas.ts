/**
 * Fabric animation and inspector. Purely visual: reads GameState + Derived,
 * never mutates them.
 *
 * Backend (training) network on top:
 *   stage 0: a top-of-rack switch, GPUs on its ports;
 *   stage 1: a chassis — line cards wired to every fabric module;
 *   stage 2: leaf-spine — every leaf wired to every spine.
 * Line cards / leaves without GPUs keep their uplinks dark.
 * Frontend network along the bottom once serving exists: users → load
 * balancer → serving GPUs.
 *
 * Hovering any element shows its live numbers.
 */
import { hash01 } from '../core/rng';
import { K, level, N, type Derived, type GameState } from '../core';
import { h, setupCanvas } from './dom';
import { fmt, pct } from './format';
import { linkLabel, tierLabel } from '../core';
import { THEMES, type Theme } from './themes';
import { ScaleOverview, viewInfo, type ScaleHit } from './scaleView';

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

type NodeKind = 'tor' | 'port' | 'chassis' | 'fm' | 'lc' | 'slot' | 'spine' | 'leaf' | 'lb' | 'users';

interface SNode {
  kind: NodeKind;
  box: Box;
  label: string;
  /** Index among its kind (line card 0..7, spine 0..n). */
  idx: number;
  /** Real switches this drawn node stands for (leaf grouping). */
  count: number;
  gpus: number;
  nServe: number;
  lit: boolean;
}

interface SLink {
  kind: 'up' | 'port';
  ax: number;
  ay: number;
  bx: number;
  by: number;
  /** Node index of the line card / leaf / ToR end. */
  sw: number;
  /** Node index of the fabric module / spine end (uplinks), or tile index (ports). */
  other: number;
  lit: boolean;
  /** Port links: drawn for a whole GPU group under a switch. */
  serving: boolean;
  shown: number;
  target: number;
  spawn: number;
  /** ECMP weight relative to the mean (uplinks). */
  weight: number;
  elephant: boolean;
}

type Role = 'train' | 'serve' | 'prefill' | 'idle';

interface STile {
  box: Box;
  sw: number;
  /** First real GPU this tile stands for, and how many. */
  gpu: number;
  count: number;
  slot: number;
  role: Role;
}

interface FrontPath {
  pts: [number, number][];
  seg: number[];
  len: number;
  sw: number;
}

interface Scene {
  key: string;
  nodes: SNode[];
  links: SLink[];
  tiles: STile[];
  /** Indices of uplinks to switches with GPUs. */
  lit: number[];
  front: { bus: Box; lb: number; users: number; paths: FrontPath[] } | null;
  note: string;
  group: number;
}

interface Particle {
  link: number;
  t: number;
  up: boolean;
  kind: 'grad' | 'kv';
  ecn: boolean;
}

interface FrontParticle {
  path: number;
  t: number;
  inbound: boolean;
  rejected: boolean;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
}

type Hit = { type: 'node'; i: number } | { type: 'link'; i: number } | { type: 'tile'; i: number } | { type: 'bus' };

const COLORS = {
  idle: [40, 58, 72],
  green: [57, 217, 138],
  yellow: [255, 200, 87],
  red: [255, 93, 93],
};
const SERVE = '#8b7cff';
const KV = '#c9a7ff';
const REQ = '#e3ddff';
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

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

function ratio(r: number): string {
  if (!Number.isFinite(r) || r <= 0) return '—';
  return r >= 1 ? `${+r.toFixed(r < 10 ? 2 : 1)}:1` : `1:${+(1 / r).toFixed(2)}`;
}

export class FabricView {
  readonly root: HTMLElement;
  private tip: HTMLElement;
  private scene: Scene | null = null;
  private particles: Particle[] = [];
  private front: FrontParticle[] = [];
  private sparks: Spark[] = [];
  private time = 0;
  /** Training step cycle, 0..1. */
  private phase = 0;
  private manual = 0;
  private rehashFlash = 0;
  private lastHashSeed = -1;
  private elephantT = 0;
  private mouse: { x: number; y: number } | null = null;
  private pinned = false;
  private hovered = false;
  private hit: Hit | null = null;
  private lastTip = 0;
  private w = 0;
  private h = 0;
  /** 0..1 activity from recent manual steps (set by the UI on click). */
  clickPulse = 0;
  private theme: Theme = THEMES[0];
  /** Past leaf-spine: which child is open at each level (empty = the whole cluster). */
  private nav: number[] = [];
  private navStage = -1;
  private overview = new ScaleOverview();
  private scaleHit: ScaleHit | null = null;
  /** Drawing one pod of a bigger cluster as a leaf-spine fabric. */
  private podView = false;
  /** The whole cluster while podView draws one pod of it. */
  private real: { s: GameState; d: Derived } | null = null;

  setTheme(t: Theme): void {
    this.theme = t;
  }

  constructor(private canvas: HTMLCanvasElement) {
    this.tip = h('div.fabric-tip.hidden');
    this.root = h('div.fabric-wrap', {}, canvas, this.tip);
    const pos = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    canvas.addEventListener('pointermove', (e) => {
      if (this.pinned && e.pointerType === 'mouse') return;
      this.mouse = pos(e);
      this.hovered = true;
    });
    canvas.addEventListener('pointerdown', (e) => {
      this.mouse = pos(e);
      this.hovered = true;
      if (this.navStage >= 3) {
        // Breadcrumbs and the overview inset navigate; a group drills in.
        const crumb = this.overview.crumbHit(this.mouse.x, this.mouse.y);
        if (crumb !== null) return this.navigate(this.nav.slice(0, crumb));
        if (this.overview.insetHit(this.mouse.x, this.mouse.y)) return this.navigate([]);
        if (!this.podView) {
          const hit = this.overview.hitTest(this.mouse.x, this.mouse.y);
          if (hit?.type === 'child') return this.navigate([...this.nav, hit.i]);
          this.scaleHit = hit;
          this.pinned = !!hit;
          this.lastTip = 0;
          return;
        }
      }
      // Click pins the inspector on a target; clicking empty space unpins.
      this.hit = this.hitTest(this.mouse.x, this.mouse.y);
      this.pinned = !!this.hit;
      this.lastTip = 0;
    });
    canvas.addEventListener('pointerleave', () => {
      if (!this.pinned) {
        this.mouse = null;
        this.hit = null;
        this.scaleHit = null;
      }
    });
  }

  private navigate(path: number[]): void {
    this.nav = path;
    this.pinned = false;
    this.hit = null;
    this.scaleHit = null;
    this.lastTip = 0;
    this.particles = [];
  }

  flashRehash(): void {
    this.rehashFlash = 1;
  }

  /** A manual training step: one step cycle and a burst of gradient packets. */
  burst(): void {
    const sc = this.scene;
    this.manual = 1;
    this.phase = 0;
    if (!sc) return;
    sc.links.forEach((link, i) => {
      if (!link.lit || link.serving) return;
      const n = sc.links.length > 80 ? 1 : 3;
      for (let k = 0; k < n; k++) this.particles.push({ link: i, t: -k * 0.12, up: k % 2 === 0, kind: 'grad', ecn: false });
    });
  }

  render(s: GameState, d: Derived, dt: number): void {
    const { ctx, w, h } = setupCanvas(this.canvas);
    this.w = w;
    this.h = h;
    this.time += dt;
    if (s.fabric.stage !== this.navStage) {
      this.navStage = s.fabric.stage;
      this.navigate([]);
    }
    this.podView = false;
    if (s.fabric.stage >= 3) {
      const v = viewInfo(s, d.gpus, this.nav);
      this.nav = v.path;
      if (v.info.level >= 2) {
        ctx.clearRect(0, 0, w, h);
        if (this.mouse && !this.pinned) this.scaleHit = this.overview.hitTest(this.mouse.x, this.mouse.y);
        this.overview.render(ctx, s, d, this.nav, w, h, this.time, this.theme, this.scaleHit);
        // Hit-test again against the layout just drawn: after a drill the old one is stale.
        if (this.mouse && !this.pinned) this.scaleHit = this.overview.hitTest(this.mouse.x, this.mouse.y);
        this.updateScaleTip(s, d);
        return;
      }
      // One pod: draw it as the leaf-spine fabric it is.
      this.podView = true;
      this.real = { s, d };
      const share = d.gpus > 0 ? d.nServe / d.gpus : 0;
      const g = v.info.nodeGpus;
      s = { ...s, fabric: { ...s.fabric, stage: 2, ports: v.info.nodePorts } };
      d = { ...d, gpus: g, nServe: g * share, litSwitches: Math.ceil(g / K.fabric[2].portsPerSwitch) };
    }
    const sc = this.ensureScene(s, d, w, h);
    const sched = level(s, 'scheduler') > 0;
    if (sched) this.phase = (this.phase + dt * 0.55) % 1;
    else if (this.manual > 0) {
      this.phase = Math.min(1, this.phase + dt * 1.6);
      this.manual = Math.max(0, this.manual - dt * 1.6);
    }
    this.updateTargets(s, d, sc);
    if (s.fabric.hashSeed !== this.lastHashSeed) {
      if (this.lastHashSeed !== -1) this.rehashFlash = 1;
      this.lastHashSeed = s.fabric.hashSeed;
    }
    this.rehashFlash = Math.max(0, this.rehashFlash - dt * 1.6);
    if (this.mouse && !this.pinned) this.hit = this.hitTest(this.mouse.x, this.mouse.y);

    ctx.clearRect(0, 0, w, h);
    this.drawFrontStrip(ctx, sc, d);
    this.drawNodes(ctx, s, d, sc);
    this.drawLinks(ctx, sc, d, dt);
    this.drawParticles(ctx, s, d, sc, dt);
    this.drawFront(ctx, s, d, sc, dt);
    this.drawTiles(ctx, s, d, sc);
    this.drawElephant(ctx, s, sc, dt);
    this.drawSparks(ctx, dt);
    this.drawHighlight(ctx, sc);
    this.drawOverlay(ctx, s, d, sc, w, h);
    this.updateTip(s, d, sc);
  }

  private updateScaleTip(s: GameState, d: Derived): void {
    const hit = this.scaleHit;
    if (!hit || !this.mouse) {
      this.tip.classList.add('hidden');
      return;
    }
    if (this.time - this.lastTip > 0.15) {
      this.lastTip = this.time;
      const rows = this.overview.describe(s, d, hit);
      if (!rows) {
        this.tip.classList.add('hidden');
        return;
      }
      this.fillTip(rows);
    }
    this.placeTip();
  }

  private fillTip(rows: [string, ...(string | [string, string])[]]): void {
    const [title, ...lines] = rows;
    this.tip.replaceChildren(
      h('div.tt', {}, title),
      ...lines.map((ln) => (Array.isArray(ln) ? h('div.tr', {}, h('span.k', {}, ln[0]), h('span.v', {}, ln[1])) : h('div.tn', {}, ln))),
    );
  }

  private placeTip(): void {
    if (!this.mouse) return;
    this.tip.classList.remove('hidden');
    const tw = this.tip.offsetWidth;
    const th = this.tip.offsetHeight;
    let x = this.mouse.x + 14;
    let y = this.mouse.y + 14;
    if (x + tw > this.w - 4) x = this.mouse.x - tw - 14;
    if (y + th > this.h - 4) y = Math.max(4, this.mouse.y - th - 14);
    this.tip.style.left = `${Math.max(4, x)}px`;
    this.tip.style.top = `${y}px`;
  }

  // ---------------------------------------------------------------- scene

  private ensureScene(s: GameState, d: Derived, w: number, h: number): Scene {
    const nServe = Math.round(d.nServe);
    const idle = Math.round(d.nServe * d.servingIdle);
    const key = [s.fabric.stage, s.fabric.ports, s.fabric.modules, d.gpus, nServe, idle, d.disagg, d.kvOnFabric, d.servingUnlocked, w, h, this.nav.join('.')].join('|');
    if (this.scene?.key === key) return this.scene;
    const old = this.scene;
    // Inside one pod of a big cluster the frontend network isn't drawn.
    const front = d.servingUnlocked && !this.podView;
    const sc =
      s.fabric.stage === 0
        ? sceneTor(s, d, w, h, front)
        : s.fabric.stage === 1
          ? sceneChassis(s, d, w, h, front)
          : sceneLeafSpine(s, d, w, h, front);
    sc.key = key;
    if (old && old.links.length === sc.links.length) {
      sc.links.forEach((l, i) => (l.shown = old.links[i].shown));
    } else {
      this.particles = [];
    }
    if (!old || old.front?.paths.length !== sc.front?.paths.length) this.front = [];
    this.scene = sc;
    if (this.hit && this.pinned) this.pinned = false;
    return sc;
  }

  private updateTargets(s: GameState, d: Derived, sc: Scene): void {
    const sched = level(s, 'scheduler') > 0;
    const activity = sched ? 1 : Math.max(this.clickPulse, this.manual);
    const throttle = d.u > 0 ? d.uRun / d.u : 1;
    const e = s.elephant;
    const hBase = Math.max(0, d.imbalance - (e ? e.strength : 0));
    const n = sc.lit.length;
    const z = sc.lit.map((li) => hash01(s.fabric.hashSeed, li));
    const zMean = z.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const zMax = Math.max(...z, zMean + 1e-6);
    // The hottest link carries (1 + imbalance) × the mean, as in the sim: the
    // elephant's link if there is one, else the unluckiest hash. The others
    // share what is left, so the mean stays 1.
    const per = (k: number) => {
      const nd = sc.nodes[sc.links[sc.lit[k]].sw];
      return nd.gpus / Math.max(1, nd.count);
    };
    const fullest = Math.max(0, ...sc.lit.map((_, k) => per(k)));
    const cand = sc.lit.map((_, k) => k).filter((k) => per(k) >= fullest - 1e-9);
    const hotK = !cand.length ? -1 : e ? cand[e.link % cand.length] : cand.reduce((b, k) => (z[k] > z[b] ? k : b), cand[0]);
    const hot = 1 + d.imbalance;
    const raw = z.map((v, k) => (k === hotK ? 0 : Math.max(0.05, 1 + (hBase * (v - zMean)) / (zMax - zMean))));
    const rawSum = raw.reduce((a, b) => a + b, 0);
    const scale = rawSum > 0 ? Math.max(0, n - hot) / rawSum : 0;
    for (const l of sc.links) {
      l.elephant = false;
      l.target = 0;
    }
    sc.lit.forEach((li, k) => {
      const l = sc.links[li];
      const node = sc.nodes[l.sw];
      const wgt = k === hotK ? hot : Math.min(hot, raw[k] * scale);
      if (k === hotK && e) l.elephant = true;
      l.weight = wgt;
      const perSwitchGpus = node.gpus / Math.max(1, node.count);
      const load = perSwitchGpus * (sched ? d.fabricLoadPerGpu : d.fabricLoadPerGpu * activity);
      l.target = d.switchUplinkCap > 0 ? Math.max(0.02, (load / d.switchUplinkCap) * Math.max(0.03, wgt) * throttle) : 0;
    });
    for (const l of sc.links) {
      if (l.kind !== 'port') continue;
      const kvPort = d.kvOnFabric && d.nServe > 0 ? (d.fabricLoadPerGpu - (1 - s.servingShare) * d.gpuRate) / Math.max(1e-9, s.servingShare) : 0;
      l.target = l.serving ? kvPort / d.linkCap : d.nTrain > 0 ? (d.gpuRate / d.linkCap) * throttle * activity : 0;
    }
  }

  // ---------------------------------------------------------------- drawing

  private drawFrontStrip(ctx: CanvasRenderingContext2D, sc: Scene, d: Derived): void {
    const f = sc.front;
    if (!f) return;
    const b = f.bus;
    ctx.fillStyle = 'rgba(139,124,255,0.05)';
    roundRect(ctx, b.x - 6, b.y - 14, b.w + 12, b.h + 18, 8);
    ctx.fill();
    ctx.fillStyle = '#5b5590';
    ctx.font = `9px ${MONO}`;
    ctx.textAlign = 'left';
    ctx.fillText('FRONTEND NETWORK · requests & replies', b.x, b.y - 4);
    ctx.strokeStyle = 'rgba(139,124,255,0.45)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(b.x, b.y + b.h / 2);
    ctx.lineTo(b.x + b.w, b.y + b.h / 2);
    ctx.stroke();
    for (const p of f.paths) {
      const [x0, y0] = p.pts[p.pts.length - 2];
      const [x1, y1] = p.pts[p.pts.length - 1];
      ctx.strokeStyle = 'rgba(139,124,255,0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    void d;
  }

  private drawNodes(ctx: CanvasRenderingContext2D, s: GameState, d: Derived, sc: Scene): void {
    for (const nd of sc.nodes) {
      const b = nd.box;
      switch (nd.kind) {
        case 'chassis': {
          ctx.strokeStyle = this.theme.line2;
          ctx.lineWidth = 1.5;
          roundRect(ctx, b.x, b.y, b.w, b.h, 12);
          ctx.fillStyle = this.theme.panel;
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#4d5a67';
          ctx.font = `9px ${MONO}`;
          ctx.textAlign = 'left';
          ctx.fillText('CHASSIS · midplane', b.x + 10, b.y + 13);
          break;
        }
        case 'slot': {
          ctx.strokeStyle = this.theme.line;
          ctx.setLineDash([3, 3]);
          roundRect(ctx, b.x, b.y, b.w, b.h, 4);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = '#2a3542';
          ctx.font = `8px ${MONO}`;
          ctx.textAlign = 'center';
          if (b.w > 34) ctx.fillText('empty slot', b.x + b.w / 2, b.y + b.h / 2 + 3);
          break;
        }
        case 'port': {
          // A socket on the ToR faceplate: green with a GPU, dim when licensed but empty.
          ctx.fillStyle = nd.gpus ? '#0b1510' : nd.lit ? '#0d1319' : '#0a0d11';
          ctx.fillRect(b.x, b.y, b.w, b.h);
          ctx.strokeStyle = nd.gpus ? '#39d98a' : nd.lit ? '#3a4b5c' : '#1c242d';
          ctx.lineWidth = 1;
          ctx.strokeRect(b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1);
          if (nd.gpus) {
            ctx.fillStyle = Math.sin(this.time * 14 + nd.idx * 1.7) > -0.2 ? '#7dffc0' : '#1f6b47';
            ctx.fillRect(b.x + 2, b.y + 2, 2, 2);
          }
          break;
        }
        case 'lb': {
          ctx.fillStyle = '#1b1838';
          roundRect(ctx, b.x, b.y, b.w, b.h, 5);
          ctx.fill();
          ctx.strokeStyle = '#5b51b8';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = '#c8c0ff';
          ctx.font = `9px ${MONO}`;
          ctx.textAlign = 'center';
          ctx.fillText('LB', b.x + b.w / 2, b.y + b.h / 2 + 3);
          // Waiting requests queue up left of the load balancer when demand outruns capacity.
          const q = Math.min(14, Math.round(d.servingUnmet * 18));
          for (let i = 0; i < q; i++) {
            ctx.fillStyle = `rgba(255,93,93,${0.35 + 0.5 * ((i + 1) / q)})`;
            ctx.fillRect(b.x - 6 - (i % 7) * 5, b.y + 2 + Math.floor(i / 7) * 6, 3, 3);
          }
          break;
        }
        case 'users': {
          drawCloud(ctx, b, s.hype);
          break;
        }
        default: {
          const sw = nd.kind === 'lc' || nd.kind === 'leaf' || nd.kind === 'tor';
          const grad = ctx.createLinearGradient(0, b.y, 0, b.y + b.h);
          const th = this.theme;
          grad.addColorStop(0, nd.lit || !sw ? th.line : th.panel);
          grad.addColorStop(1, nd.lit || !sw ? th.panel2 : th.bg);
          ctx.fillStyle = grad;
          roundRect(ctx, b.x, b.y, b.w, b.h, nd.kind === 'tor' ? 8 : 4);
          ctx.fill();
          const dark = (nd.kind === 'spine' || nd.kind === 'fm') && !!s.failure && (s.failure.level ?? 1) === 1 && s.failure.module === nd.idx;
          ctx.strokeStyle = dark ? '#ff5d5d' : nd.kind === 'spine' || nd.kind === 'fm' ? th.accentDim : nd.lit ? th.line2 : th.line;
          ctx.lineWidth = dark ? 2 : 1;
          ctx.stroke();
          if (dark) {
            ctx.fillStyle = 'rgba(255,60,60,0.25)';
            roundRect(ctx, b.x, b.y, b.w, b.h, 4);
            ctx.fill();
          }
          if (sw) this.drawLeds(ctx, nd, d, s);
          if (nd.label && b.w > 22) {
            ctx.fillStyle = nd.lit || !sw ? '#8a98a6' : '#45515d';
            ctx.font = `${nd.kind === 'tor' ? 11 : 8}px ${MONO}`;
            ctx.textAlign = 'center';
            const ly = nd.kind === 'tor' ? b.y + 18 : nd.kind === 'lc' || nd.kind === 'leaf' ? b.y + 9 : b.y + b.h / 2 + 3;
            ctx.fillText(nd.label, b.x + b.w / 2, ly);
          }
          if ((nd.kind === 'fm' || nd.kind === 'spine') && b.w > 14) {
            // Activity bar: average load on this module's lit links.
            const mine = sc.lit.map((i) => sc.links[i]).filter((l) => l.other === sc.nodes.indexOf(nd));
            const avg = mine.length ? mine.reduce((a, l) => a + l.shown, 0) / mine.length : 0;
            ctx.fillStyle = this.theme.well;
            ctx.fillRect(b.x + 3, b.y + b.h - 4, b.w - 6, 2);
            ctx.fillStyle = utilColor(avg, 0.9);
            ctx.fillRect(b.x + 3, b.y + b.h - 4, (b.w - 6) * Math.min(1, avg), 2);
          }
        }
      }
    }
  }

  /** Port LEDs on a line card / leaf / ToR faceplate. */
  private drawLeds(ctx: CanvasRenderingContext2D, nd: SNode, d: Derived, s: GameState): void {
    const b = nd.box;
    if (nd.kind === 'tor') return; // the ToR draws real port sockets via tiles
    const ports = d.portsPerSwitch;
    const per = nd.count > 1 ? ports : ports;
    const gpusPer = nd.gpus / Math.max(1, nd.count);
    const servePer = nd.nServe / Math.max(1, nd.count);
    const cols = Math.min(per, Math.max(4, Math.floor((b.w - 6) / 4)));
    const rows = Math.ceil(per / cols);
    const cw = (b.w - 6) / cols;
    const ledH = Math.min(2.5, (b.h - 12) / rows - 1);
    if (ledH < 1) return;
    const blink = Math.sin(this.time * 18) > 0;
    for (let i = 0; i < per; i++) {
      const x = b.x + 3 + (i % cols) * cw;
      const y = b.y + 12 + Math.floor(i / cols) * (ledH + 1);
      let c = '#0d1319';
      if (i < gpusPer) {
        const serving = i >= gpusPer - servePer;
        c = serving ? SERVE : level(s, 'scheduler') > 0 || this.manual > 0 ? (blink && i % 3 === 0 ? '#7dffc0' : '#39d98a') : '#1f6b47';
      }
      ctx.fillStyle = c;
      ctx.fillRect(x, y, Math.max(1, cw - 1), ledH);
    }
  }

  private drawLinks(ctx: CanvasRenderingContext2D, sc: Scene, d: Derived, dt: number): void {
    const ease = 1 - Math.exp(-dt * 5);
    const dense = sc.links.length > 160;
    for (const l of sc.links) {
      l.shown += (l.target - l.shown) * ease;
      if (!l.lit) {
        ctx.strokeStyle = 'rgba(42,55,69,0.55)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 4]);
      } else if (l.kind === 'port' && l.serving) {
        ctx.strokeStyle = l.shown > 0.02 ? utilColor(l.shown, 0.7) : 'rgba(139,124,255,0.3)';
        ctx.lineWidth = 1.2;
        ctx.setLineDash(l.shown > 0.02 ? [] : [3, 4]);
      } else {
        const u = l.shown;
        ctx.strokeStyle = utilColor(u, dense ? 0.5 : 0.8);
        ctx.lineWidth = l.kind === 'up' ? (dense ? 0.8 : 1.4) + Math.min(1.5, u) * (dense ? 0.6 : 1.3) : 1.6;
        ctx.setLineDash([]);
      }
      ctx.beginPath();
      ctx.moveTo(l.ax, l.ay);
      ctx.lineTo(l.bx, l.by);
      ctx.stroke();
      // Queue building in the switch buffer at the lower end when the link runs past the knee.
      if (l.lit && l.kind === 'up' && l.shown > d.knee && !dense) {
        const q = Math.min(8, Math.ceil((l.shown - d.knee) * 16));
        ctx.fillStyle = utilColor(l.shown, 0.9);
        const dx = l.ax - l.bx;
        const dy = l.ay - l.by;
        const len = Math.hypot(dx, dy) || 1;
        for (let i = 0; i < q; i++) {
          const t = 6 + i * 3;
          ctx.fillRect(l.bx + (dx / len) * t - 1.5, l.by + (dy / len) * t - 1, 3, 2);
        }
      }
    }
    ctx.setLineDash([]);
    if (this.rehashFlash > 0 && sc.lit.length) {
      ctx.strokeStyle = `rgba(200,240,255,${0.55 * this.rehashFlash})`;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      for (const li of sc.lit) {
        const k = sc.links[li];
        ctx.moveTo(k.ax, k.ay);
        ctx.lineTo(k.bx, k.by);
      }
      ctx.stroke();
    }
  }

  private drawParticles(ctx: CanvasRenderingContext2D, s: GameState, d: Derived, sc: Scene, dt: number): void {
    const sched = level(s, 'scheduler') > 0;
    const maxParticles = 700;
    const base = Math.min(6, 2.2 + Math.log10(1 + N.toNumber(d.throughput)) * 0.25);
    // Without gradient bucketing the all-reduce waits for the backward pass:
    // gradients go out in a burst at the end of each step. With it, they overlap.
    const overlap = level(s, 'comm') > 0;
    const window = Math.max(0.2, 1 - Math.min(1, d.util));
    const inWindow = this.phase > 1 - window;
    const burstMul = !sched ? 1 : overlap ? 1 : inWindow ? 1 / window : 0;
    const kvShare =
      d.kvOnFabric && d.fabricLoadPerGpu > 0
        ? Math.max(0, 1 - ((1 - s.servingShare) * d.gpuRate) / d.fabricLoadPerGpu)
        : 0;
    const ecn = level(s, 'ecn') > 0;
    const thin = sc.links.length > 200 ? 0.3 : sc.links.length > 100 ? 0.6 : 1;
    sc.links.forEach((l, i) => {
      if (!l.lit) return;
      if (l.kind === 'port' && l.serving && l.shown < 0.02) return;
      // Too short to show packets moving: the link colour carries the load.
      if (Math.hypot(l.bx - l.ax, l.by - l.ay) < 24) return;
      const u = Math.min(1.3, l.shown);
      const rate = l.kind === 'port' && l.serving ? base * u : base * u * burstMul;
      l.spawn += dt * rate * thin;
      while (l.spawn >= 1) {
        l.spawn -= 1;
        if (this.particles.length >= maxParticles) continue;
        const kv = l.serving || (l.kind === 'up' && Math.random() < kvShare);
        this.particles.push({
          link: i,
          t: 0,
          up: Math.random() < 0.5,
          kind: kv ? 'kv' : 'grad',
          ecn: ecn && l.shown > d.knee && Math.random() < Math.min(0.3, (l.shown - d.knee) * 1.5),
        });
      }
    });
    const alive: Particle[] = [];
    const small = sc.links.length > 200;
    for (const p of this.particles) {
      const l = sc.links[p.link];
      if (!l || !l.lit) continue;
      const u = l.shown;
      const slow = u > d.knee ? 1 / (1 + (u - d.knee) * 6) : 1;
      const prevT = p.t;
      p.t += dt * 0.9 * slow;
      if (p.t >= 1) continue;
      // Congestion drops: a packet falls out of an overflowing queue now and then.
      if (u > 1 && p.t > 0.75 && prevT <= 0.75 && Math.random() < Math.min(0.5, (1 - d.phi) * 1.2)) {
        const end = p.up ? { x: l.ax, y: l.ay } : { x: l.bx, y: l.by };
        if (this.sparks.length < 60) this.sparks.push({ x: end.x, y: end.y, vx: (Math.random() - 0.5) * 30, vy: -10 - Math.random() * 20, life: 0.8 });
        continue;
      }
      alive.push(p);
      if (p.t < 0) continue;
      const a = p.up ? 1 - p.t : p.t;
      const b = p.up ? 1 - Math.max(0, p.t - 0.06) : Math.max(0, p.t - 0.06);
      const x = l.ax + (l.bx - l.ax) * a;
      const y = l.ay + (l.by - l.ay) * a;
      const x0 = l.ax + (l.bx - l.ax) * b;
      const y0 = l.ay + (l.by - l.ay) * b;
      const col = p.kind === 'kv' ? KV : utilColor(Math.max(0.5, u), 0.95);
      ctx.strokeStyle = p.kind === 'kv' ? 'rgba(201,167,255,0.35)' : utilColor(Math.max(0.5, u), 0.3);
      ctx.lineWidth = small ? 1 : 1.6;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(x, y, small ? 1.1 : 1.8, 0, Math.PI * 2);
      ctx.fill();
      if (p.ecn) {
        ctx.strokeStyle = '#ff9f43';
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.arc(x, y, small ? 2 : 2.8, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    this.particles = alive;
  }

  private drawFront(ctx: CanvasRenderingContext2D, s: GameState, d: Derived, sc: Scene, dt: number): void {
    const f = sc.front;
    if (!f || !f.paths.length) return;
    const served = N.toNumber(d.servingRate);
    const rate = served > 0 ? Math.min(10, 1.5 + Math.log10(1 + served) * 0.9) : 0;
    const reject = d.servingUnmet;
    const acc = (this as unknown as { frontAcc?: number }).frontAcc ?? 0;
    let a = acc + dt * rate;
    while (a >= 1 && this.front.length < 160) {
      a -= 1;
      const rejected = Math.random() < reject;
      this.front.push({ path: Math.floor(Math.random() * f.paths.length), t: 0, inbound: true, rejected });
    }
    (this as unknown as { frontAcc?: number }).frontAcc = a % 1;
    const alive: FrontParticle[] = [];
    for (const p of this.front) {
      const path = f.paths[p.path];
      if (!path) continue;
      p.t += (dt * 160) / path.len;
      if (p.rejected && p.inbound && p.t >= path.seg[1] / path.len) {
        // Turned away at the load balancer (HTTP 429): bounce back to the users.
        p.inbound = false;
        p.t = 1 - p.t;
      }
      if (p.t >= 1) {
        if (p.inbound && !p.rejected) {
          p.inbound = false;
          p.t = 0;
        } else continue;
      }
      alive.push(p);
      const at = p.inbound ? p.t : 1 - p.t;
      const [x, y] = pointAt(path, at * path.len);
      ctx.fillStyle = p.rejected ? '#ff6b6b' : p.inbound ? REQ : SERVE;
      ctx.beginPath();
      ctx.arc(x, y, p.inbound ? 1.6 : 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
    this.front = alive;
    void s;
  }

  private drawTiles(ctx: CanvasRenderingContext2D, s: GameState, d: Derived, sc: Scene): void {
    const sched = level(s, 'scheduler') > 0;
    const running = sched || this.manual > 0;
    const util = Math.max(0.05, Math.min(1, d.util));
    const computing = this.phase < util;
    const fillT = computing ? this.phase / util : 1;
    const flash = running && sched && this.phase < 0.06 ? 1 - this.phase / 0.06 : 0;
    for (const t of sc.tiles) {
      const b = t.box;
      const big = b.w >= 18;
      const r = big ? 4 : 1;
      ctx.fillStyle = this.theme.panel2;
      roundRect(ctx, b.x, b.y, b.w, b.h, r);
      ctx.fill();
      if (t.role === 'train') {
        if (!running) {
          ctx.fillStyle = 'rgba(57,217,138,0.22)';
          ctx.fillRect(b.x, b.y, b.w, b.h);
        } else if (computing) {
          // Forward and backward pass: compute fills the tile.
          ctx.fillStyle = 'rgba(57,217,138,0.85)';
          ctx.fillRect(b.x, b.y + b.h * (1 - fillT), b.w, b.h * fillT);
        } else {
          // Compute done, waiting for the all-reduce to finish: network-bound.
          const p = 0.55 + 0.35 * Math.sin(this.time * 10);
          ctx.fillStyle = d.util < 0.6 ? `rgba(255,93,93,${p})` : `rgba(255,200,87,${p})`;
          ctx.fillRect(b.x, b.y, b.w, b.h);
        }
        if (flash > 0) {
          ctx.fillStyle = `rgba(220,255,240,${0.6 * flash})`;
          ctx.fillRect(b.x, b.y, b.w, b.h);
        }
      } else if (t.role === 'idle') {
        ctx.strokeStyle = 'rgba(139,124,255,0.45)';
        ctx.lineWidth = 1;
        roundRect(ctx, b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1, r);
        ctx.stroke();
      } else {
        const busy = 0.65 + 0.25 * Math.sin(this.time * 7 + t.slot);
        ctx.fillStyle = t.role === 'prefill' ? `rgba(232,160,255,${busy})` : `rgba(139,124,255,${busy})`;
        roundRect(ctx, b.x, b.y, b.w, b.h, r);
        ctx.fill();
      }
      if (big) {
        ctx.strokeStyle = t.role === 'train' ? this.theme.line2 : SERVE;
        ctx.lineWidth = 1;
        roundRect(ctx, b.x, b.y, b.w, b.h, r);
        ctx.stroke();
        ctx.fillStyle = t.role === 'train' ? (running && !computing ? '#1a0f00' : '#0a0e13') : '#efeaff';
        ctx.font = `8px ${MONO}`;
        ctx.textAlign = 'center';
        const label =
          t.role === 'train'
            ? running
              ? computing
                ? 'GPU'
                : 'WAIT'
              : 'GPU'
            : t.role === 'idle'
              ? 'idle'
              : t.role === 'prefill'
                ? 'PRE'
                : 'SERVE';
        ctx.fillText(label, b.x + b.w / 2, b.y + b.h / 2 + 3);
      }
    }
  }

  private drawElephant(ctx: CanvasRenderingContext2D, s: GameState, sc: Scene, dt: number): void {
    const e = s.elephant;
    if (!e) return;
    const l = sc.links.find((k) => k.elephant);
    if (!l) return;
    this.elephantT = (this.elephantT + dt * 0.25) % 1;
    const pulse = 0.5 + 0.5 * Math.sin(this.time * 6);
    ctx.strokeStyle = `rgba(255,138,61,${0.3 + 0.35 * pulse})`;
    ctx.lineWidth = 6 + 4 * e.strength;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(l.ax, l.ay);
    ctx.lineTo(l.bx, l.by);
    ctx.stroke();
    const t = this.elephantT;
    const t0 = Math.max(0, t - 0.22);
    ctx.strokeStyle = '#ff8a3d';
    ctx.lineWidth = 5 + 5 * Math.min(1.2, e.strength);
    ctx.beginPath();
    ctx.moveTo(l.ax + (l.bx - l.ax) * t0, l.ay + (l.by - l.ay) * t0);
    ctx.lineTo(l.ax + (l.bx - l.ax) * t, l.ay + (l.by - l.ay) * t);
    ctx.stroke();
    ctx.lineCap = 'butt';
    ctx.font = `bold 10px ${MONO}`;
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffb27a';
    ctx.fillText(`ELEPHANT FLOW ${Math.round(e.remaining)}s`, (l.ax + l.bx) / 2, (l.ay + l.by) / 2 - 10);
  }

  private drawSparks(ctx: CanvasRenderingContext2D, dt: number): void {
    const alive: Spark[] = [];
    for (const p of this.sparks) {
      p.life -= dt;
      if (p.life <= 0) continue;
      p.vy += 60 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      ctx.fillStyle = `rgba(255,93,93,${Math.min(1, p.life * 1.5)})`;
      ctx.fillRect(p.x - 1, p.y - 1, 2, 2);
      alive.push(p);
    }
    this.sparks = alive;
  }

  private drawHighlight(ctx: CanvasRenderingContext2D, sc: Scene): void {
    const hit = this.hit;
    if (!hit) return;
    ctx.save();
    ctx.strokeStyle = 'rgba(230,245,255,0.9)';
    ctx.lineWidth = 1.5;
    const links = this.relatedLinks(sc, hit);
    ctx.globalAlpha = 0.75;
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = '#e6f5ff';
    ctx.beginPath();
    for (const i of links) {
      const l = sc.links[i];
      ctx.moveTo(l.ax, l.ay);
      ctx.lineTo(l.bx, l.by);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.5;
    const box =
      hit.type === 'node' ? sc.nodes[hit.i].box : hit.type === 'tile' ? sc.tiles[hit.i].box : hit.type === 'bus' ? sc.front?.bus : null;
    if (box) {
      roundRect(ctx, box.x - 2, box.y - 2, box.w + 4, box.h + 4, 5);
      ctx.stroke();
    }
    if (hit.type === 'node') {
      const nd = sc.nodes[hit.i];
      if (nd.kind === 'lc' || nd.kind === 'leaf' || nd.kind === 'tor') {
        for (const t of sc.tiles) if (t.sw === hit.i) ctx.strokeRect(t.box.x - 0.5, t.box.y - 0.5, t.box.w + 1, t.box.h + 1);
      }
    }
    ctx.restore();
  }

  private relatedLinks(sc: Scene, hit: Hit): number[] {
    const out: number[] = [];
    sc.links.forEach((l, i) => {
      if (hit.type === 'link' && i === hit.i) out.push(i);
      else if (hit.type === 'node' && (l.sw === hit.i || (l.kind === 'up' && l.other === hit.i))) out.push(i);
      else if (hit.type === 'tile') {
        const t = sc.tiles[hit.i];
        if (l.sw === t.sw && (l.kind === 'up' ? l.lit : l.other === hit.i || l.other === -1)) out.push(i);
      }
    });
    return out;
  }

  private drawOverlay(ctx: CanvasRenderingContext2D, s: GameState, d: Derived, sc: Scene, w: number, h: number): void {
    ctx.font = `11px ${MONO}`;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#8a98a6';
    if (this.podView) {
      // Breadcrumb back up through the cluster, and the overview inset.
      const real = this.real!;
      const right = this.overview.drawCrumbs(ctx, real.s, this.nav, 12, 16, this.theme);
      ctx.fillStyle = '#56636f';
      ctx.font = `10px ${MONO}`;
      ctx.fillText(`  · leaf-spine · ${tierLabel(level(s, 'optics'))} links`, right, 16);
      this.overview.drawInset(ctx, real.s, real.d, this.nav, w, sc.front ? sc.front.bus.y - 30 : h, this.theme);
    } else {
      const stageName = ['TOP-OF-RACK SWITCH', 'CHASSIS SWITCH', 'LEAF-SPINE FABRIC'][s.fabric.stage];
      ctx.fillStyle = this.theme.accent;
      ctx.fillText(`${stageName} · ${tierLabel(level(s, 'optics'))} links`, 12, 16);
    }
    ctx.fillStyle = '#56636f';
    ctx.font = `10px ${MONO}`;
    ctx.fillText(sc.note, 12, 30);
    if (!this.hovered && !this.podView) {
      ctx.textAlign = 'right';
      ctx.fillStyle = '#56636f';
      ctx.fillText('hover or tap anything to inspect', w - 12, 16);
    }
    // Legend
    const ly = sc.front ? sc.front.bus.y - 26 : h - 14;
    const lx = w - 176;
    const grad = ctx.createLinearGradient(lx, 0, lx + 70, 0);
    for (let i = 0; i <= 10; i++) grad.addColorStop(i / 10, utilColor((i / 10) * 1.1));
    ctx.fillStyle = grad;
    ctx.fillRect(lx, ly - 3, 70, 3);
    ctx.textAlign = 'left';
    ctx.font = `9px ${MONO}`;
    ctx.fillStyle = '#56636f';
    ctx.fillText('link load 0→100%+', lx + 76, ly);
    let x = 12;
    const dot = (c: string, label: string, ring = false) => {
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.arc(x + 3, ly - 2, 2.5, 0, Math.PI * 2);
      ctx.fill();
      if (ring) {
        ctx.strokeStyle = '#ff9f43';
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.arc(x + 3, ly - 2, 4, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.fillStyle = '#56636f';
      ctx.fillText(label, x + 10, ly);
      x += 14 + ctx.measureText(label).width + 10;
    };
    if (d.nTrain > 0) dot('#39d98a', 'gradients');
    if (d.kvOnFabric) dot(KV, 'KV cache');
    if (level(s, 'ecn') > 0) dot('#39d98a', 'ECN-marked', true);
    if (d.servingUnlocked) dot(REQ, 'requests');
  }

  // ---------------------------------------------------------------- inspector

  private hitTest(x: number, y: number): Hit | null {
    const sc = this.scene;
    if (!sc) return null;
    const inBox = (b: Box, pad = 2) => x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;
    for (let i = sc.tiles.length - 1; i >= 0; i--) if (inBox(sc.tiles[i].box, 1)) return { type: 'tile', i };
    for (let i = sc.nodes.length - 1; i >= 0; i--) {
      const nd = sc.nodes[i];
      if (nd.kind === 'chassis') continue;
      if (inBox(nd.box)) return { type: 'node', i };
    }
    let best = -1;
    let bestD = 5;
    sc.links.forEach((l, i) => {
      const dd = segDist(x, y, l.ax, l.ay, l.bx, l.by);
      if (dd < bestD) {
        bestD = dd;
        best = i;
      }
    });
    if (best >= 0) return { type: 'link', i: best };
    if (sc.front && inBox(sc.front.bus, 6)) return { type: 'bus' };
    return null;
  }

  private updateTip(s: GameState, d: Derived, sc: Scene): void {
    const hit = this.hit;
    if (!hit || !this.mouse) {
      this.tip.classList.add('hidden');
      return;
    }
    const now = this.time;
    if (now - this.lastTip > 0.15) {
      this.lastTip = now;
      const rows = this.describe(s, d, sc, hit);
      if (!rows) {
        this.tip.classList.add('hidden');
        return;
      }
      this.fillTip(rows);
    }
    this.placeTip();
  }

  /** Title, then [key, value] rows or plain note lines. */
  private describe(s: GameState, d: Derived, sc: Scene, hit: Hit): [string, ...(string | [string, string])[]] | null {
    const speed = linkLabel(d.linkSpeed);
    const swName = s.fabric.stage === 1 ? 'Line card' : 'Leaf';
    const modName = s.fabric.stage === 1 ? 'fabric module' : 'spine';
    const perLink = K.fabric[Math.min(2, s.fabric.stage)].linksPerSwitch;
    if (hit.type === 'bus') {
      return [
        'Frontend network',
        ['Carries', 'prompts in, tokens out'],
        ['Served', `${fmt(d.servingRate)} tok/s`],
        'Requests and replies are a few KB each: the frontend is never the bottleneck. Serving is limited by GPU memory (KV cache) and by demand.',
      ];
    }
    if (hit.type === 'node') {
      const nd = sc.nodes[hit.i];
      switch (nd.kind) {
        case 'tor':
          return [
            'Top-of-rack switch',
            ['Ports', `${d.gpus} GPUs / ${s.fabric.ports} licensed / ${K.ports[0].max}`],
            ['Port speed', speed],
            ['Busiest port', pct(d.uPort)],
            'One non-blocking ASIC: every port can run at line rate at once, so only the GPU links can be the bottleneck.',
          ];
        case 'slot':
          return ['Empty line-card slot', `Buy a line card to add ${K.fabric[1].portsPerSwitch} GPU ports here.`];
        case 'port':
          return [
            `Port ${nd.idx + 1}`,
            ['State', nd.gpus ? `GPU ${nd.idx + 1} attached` : nd.lit ? 'licensed, empty' : 'not licensed'],
            ['Speed', speed],
            nd.lit ? (nd.gpus ? 'Carries this GPU\'s gradient traffic.' : 'Buy a GPU to fill it.') : 'Buy a port license to use it.',
          ];
        case 'lc':
        case 'leaf': {
          const name = nd.count > 1 ? `${swName}s ${nd.idx + 1}–${nd.idx + nd.count}` : `${swName} ${nd.idx + 1}`;
          if (!nd.lit)
            return [
              name,
              ['GPUs', '0'],
              `No GPUs yet: its ${d.uplinksPerSwitch} uplinks are installed but dark. They carry traffic once GPUs plug in here.`,
            ];
          const ups = sc.lit.map((i) => sc.links[i]).filter((l) => l.sw === hit.i);
          const avg = ups.length ? ups.reduce((a, l) => a + l.shown, 0) / ups.length : 0;
          const hot = ups.length ? Math.max(...ups.map((l) => l.shown)) : 0;
          const per = nd.gpus / nd.count;
          return [
            name + (nd.count > 1 ? ' (drawn as one)' : ''),
            ['GPUs', `${fmt(per, 3)} of ${d.portsPerSwitch} ports${nd.count > 1 ? ' each' : ''} · ${fmt(nd.nServe / nd.count, 2)} serving`],
            ['Uplinks', `${d.uplinksPerSwitch} × ${speed} (${perLink} to each ${modName})`],
            ['Oversubscription', ratio(d.oversub)],
            ['Uplink load', `avg ${pct(avg)} · hottest ${pct(hot)}`],
            ['Queues', hot > d.knee ? (hot > 1 ? 'overflowing: drops' : 'building') : 'short'],
          ];
        }
        case 'fm':
        case 'spine': {
          const mine = sc.links.filter((l) => l.kind === 'up' && l.other === hit.i);
          const lit = mine.filter((l) => l.lit);
          const avg = lit.length ? lit.reduce((a, l) => a + l.shown, 0) / lit.length : 0;
          const sws = s.fabric.stage === 1 ? Math.round(s.fabric.ports / K.fabric[1].portsPerSwitch) : Math.ceil(s.fabric.ports / K.fabric[2].portsPerSwitch);
          return [
            `${modName === 'spine' ? 'Spine' : 'Fabric module'} ${nd.idx + 1} of ${s.fabric.modules}`,
            ['Wiring', `${perLink} × ${speed} to each of ${sws} ${swName.toLowerCase()}s`],
            ['Lit', `${d.litSwitches} with GPUs`],
            ['Average load', pct(avg)],
            'Flows are ECMP-hashed across every module, so one unlucky hash can overload a single link while others idle.',
          ];
        }
        case 'lb':
          return [
            'Frontend load balancer',
            ['Demand', `${fmt(d.servingDemand)} tok/s`],
            ['Served', `${fmt(d.servingRate)} tok/s`],
            ['Turned away', d.servingUnmet > 0.005 ? `${pct(d.servingUnmet)} (HTTP 429)` : 'none'],
            ['Idle capacity', d.servingIdle > 0.005 ? pct(d.servingIdle) : 'none'],
          ];
        case 'users':
          return [
            'Users',
            ['Want', `${fmt(d.servingDemand)} tok/s`],
            ['Launch spike', s.hype > 0.02 ? `×${(1 + s.hype).toFixed(2)}, fading` : 'none'],
            'Demand grows as loss falls and with every capability launch.',
          ];
        default:
          return null;
      }
    }
    if (hit.type === 'link') {
      const l = sc.links[hit.i];
      if (l.kind === 'port') {
        if (l.serving)
          return [
            'GPU ports (serving)',
            ['Speed', speed],
            ['Load', pct(l.shown)],
            d.disagg ? 'Disaggregated serving: KV cache moves from prefill to decode GPUs over these ports.' : 'Serving GPUs barely use the backend: a model replica talks over NVLink inside its server.',
          ];
        return [
          'GPU ports (training)',
          ['Speed', speed],
          ['Load', pct(l.shown)],
          ['Per GPU', `${fmt(d.gpuRate)} tok/s of compute → gradients`],
          'Each training GPU all-reduces its gradients every step. Faster GPUs need faster ports.',
        ];
      }
      const sw = sc.nodes[l.sw];
      const mod = sc.nodes[l.other];
      const ends = `${s.fabric.stage === 1 ? 'LC' : 'Leaf '}${sw.idx + 1}${sw.count > 1 ? '…' : ''} ↔ ${s.fabric.stage === 1 ? 'FM' : 'Spine '}${mod.idx + 1}`;
      if (!l.lit) return [ends, ['State', 'dark'], 'No GPUs behind this line card / leaf yet, so nothing is hashed onto this link.'];
      const kvShare = d.kvOnFabric && d.fabricLoadPerGpu > 0 ? 1 - ((1 - s.servingShare) * d.gpuRate) / d.fabricLoadPerGpu : 0;
      const rows: [string, ...(string | [string, string])[]] = [
        ends,
        ['Links', `${perLink} × ${speed}`],
        ['Offered load', pct(l.shown)],
        ['ECMP share', `${l.weight.toFixed(2)}× the mean`],
      ];
      if (kvShare > 0.005) rows.push(['Traffic', `gradients ${pct(1 - kvShare)} · KV cache ${pct(kvShare)}`]);
      if (l.elephant) rows.push('An elephant flow is pinned to this link. Rebalance to split it.');
      else if (l.shown > d.knee) rows.push(`Past the ${pct(d.knee)} knee: queues build, latency climbs${l.shown > 1 ? ', packets drop' : ''}.`);
      return rows;
    }
    const t = sc.tiles[hit.i];
    const where = s.fabric.stage === 0 ? `port ${t.slot + 1}` : `${s.fabric.stage === 1 ? 'line card' : 'leaf'} ${sc.nodes[t.sw].idx + 1}, port ${t.slot + 1}`;
    const title = t.count > 1 ? `GPUs ${t.gpu + 1}–${t.gpu + t.count}` : `GPU ${t.gpu + 1}`;
    if (t.role === 'train') {
      const running = level(s, 'scheduler') > 0;
      return [
        `${title} · training`,
        ['Where', where],
        ['Compute', `${fmt(d.gpuRate)} tok/s peak`],
        ['Busy', running ? pct(d.util) : 'only when you click'],
        ['Waiting on network', running ? pct(1 - d.util) : '—'],
        d.util < 0.95 ? 'Finished its backward pass and waits for the all-reduce: the network is the bottleneck.' : 'Network keeps up: compute-bound.',
      ];
    }
    if (t.role === 'idle')
      return [`${title} · serving, idle`, ['Where', where], 'No requests to serve: demand is below capacity. These GPUs could be training.'];
    return [
      `${title} · ${t.role === 'prefill' ? 'serving (prefill)' : 'serving (decode)'}`,
      ['Where', where],
      ['Decode batch', `${Math.round(d.batch)} sequences (KV cache in HBM)`],
      ['Compute used', pct(d.servingEff)],
      ['Output', `${fmt(d.servePerGpu)} tok/s`],
      t.role === 'prefill'
        ? 'Prefill reads the whole prompt at once (compute-bound), then ships the KV cache to a decode GPU over the backend fabric.'
        : 'Decode is memory-bound: each step reads the weights and every sequence\'s KV cache. Bigger batches amortize it.',
    ];
  }
}

// -------------------------------------------------------------------- scenes

function emptyScene(): Scene {
  return { key: '', nodes: [], links: [], tiles: [], lit: [], front: null, note: '', group: 1 };
}

function node(kind: NodeKind, box: Box, label: string, idx: number, extra: Partial<SNode> = {}): SNode {
  return { kind, box, label, idx, count: 1, gpus: 0, nServe: 0, lit: true, ...extra };
}

function link(kind: SLink['kind'], ax: number, ay: number, bx: number, by: number, sw: number, other: number, lit: boolean, serving = false): SLink {
  return { kind, ax, ay, bx, by, sw, other, lit, serving, shown: 0, target: 0, spawn: Math.random(), weight: 1, elephant: false };
}

/** Roles for the GPUs on one switch: training first, then serving (prefill, decode), idle last. */
function roles(n: number, nServe: number, idle: number, disagg: boolean): Role[] {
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

function frontArea(sc: Scene, w: number, h: number): Box {
  const bus: Box = { x: 14, y: h - 24, w: w - 120, h: 10 };
  const lb = node('lb', { x: w - 98, y: h - 30, w: 30, h: 22 }, 'LB', 0);
  const users = node('users', { x: w - 58, y: h - 38, w: 48, h: 34 }, 'users', 0);
  sc.nodes.push(lb, users);
  sc.front = { bus, lb: sc.nodes.length - 2, users: sc.nodes.length - 1, paths: [] };
  return bus;
}

function addFrontPath(sc: Scene, x: number, yTop: number, sw: number): void {
  const f = sc.front!;
  const users = sc.nodes[f.users].box;
  const lb = sc.nodes[f.lb].box;
  const busY = f.bus.y + f.bus.h / 2;
  const pts: [number, number][] = [
    [users.x + 6, users.y + users.h / 2],
    [lb.x + lb.w, lb.y + lb.h / 2],
    [lb.x, busY],
    [x, busY],
    [x, yTop],
  ];
  const seg: number[] = [0];
  for (let i = 1; i < pts.length; i++) seg.push(seg[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  f.paths.push({ pts, seg, len: seg[seg.length - 1], sw });
}

function sceneTor(s: GameState, d: Derived, w: number, h: number, front: boolean): Scene {
  const sc = emptyScene();
  const maxPorts = K.ports[0].max;
  const tor = node('tor', { x: w * 0.12, y: h * 0.17, w: w * 0.76, h: 48 }, 'ToR switch', 0, { gpus: d.gpus, nServe: Math.round(d.nServe) });
  sc.nodes.push(tor);
  if (front) frontArea(sc, w, h);
  const slotW = tor.box.w / maxPorts;
  const gw = Math.min(54, slotW * 0.8);
  const gh = 42;
  const gy = front ? h * 0.52 : h * 0.6;
  const nServe = Math.round(d.nServe);
  const idle = Math.round(d.nServe * d.servingIdle);
  const rl = roles(d.gpus, nServe, idle, d.disagg);
  for (let i = 0; i < maxPorts; i++) {
    const px = tor.box.x + slotW * (i + 0.5);
    const licensed = i < s.fabric.ports;
    sc.nodes.push(node('port', { x: px - 7, y: tor.box.y + tor.box.h - 12, w: 14, h: 8 }, '', i, { lit: licensed, gpus: i < d.gpus ? 1 : 0 }));
    if (i < d.gpus) {
      const serving = rl[i] !== 'train';
      sc.links.push(link('port', px, tor.box.y + tor.box.h - 4, px, gy, 0, sc.tiles.length, true, serving));
      sc.tiles.push({ box: { x: px - gw / 2, y: gy, w: gw, h: gh }, sw: 0, gpu: i, count: 1, slot: i, role: rl[i] });
      if (front && serving) addFrontPath(sc, px, gy + gh, 0);
    }
  }
  sc.note = `${d.gpus}/${s.fabric.ports} ports licensed · non-blocking ASIC`;
  return sc;
}

function sceneChassis(s: GameState, d: Derived, w: number, h: number, front: boolean): Scene {
  const sc = emptyScene();
  const per = K.fabric[1].portsPerSwitch;
  const nLc = Math.max(1, Math.round(s.fabric.ports / per));
  const slots = Math.round(K.ports[1].max / per);
  const nFm = Math.max(1, s.fabric.modules);
  const bottom = front ? h - 46 : h - 8;
  const ch: Box = { x: w * 0.04, y: 40, w: w * 0.92, h: Math.min(230, (bottom - 40) * 0.68) };
  sc.nodes.push(node('chassis', ch, 'chassis', 0));
  if (front) frontArea(sc, w, h);
  const fmY = ch.y + 22;
  const lcH = 30;
  const lcY = ch.y + ch.h - lcH - 8;
  const fmSlot = (ch.w - 20) / nFm;
  const lcSlot = (ch.w - 20) / slots;
  const fms: number[] = [];
  for (let i = 0; i < nFm; i++) {
    fms.push(sc.nodes.length);
    sc.nodes.push(node('fm', { x: ch.x + 10 + fmSlot * i + 2, y: fmY, w: fmSlot - 4, h: 16 }, fmSlot > 34 ? `FM${i + 1}` : '', i));
  }
  const nServeAll = d.nServe;
  const share = d.gpus > 0 ? nServeAll / d.gpus : 0;
  const lcs: number[] = [];
  for (let i = 0; i < slots; i++) {
    const box = { x: ch.x + 10 + lcSlot * i + 3, y: lcY, w: lcSlot - 6, h: lcH };
    if (i >= nLc) {
      sc.nodes.push(node('slot', box, '', i));
      continue;
    }
    const g = Math.max(0, Math.min(per, d.gpus - i * per));
    lcs.push(sc.nodes.length);
    sc.nodes.push(node('lc', box, `LC${i + 1}`, i, { gpus: g, nServe: Math.round(g * share), lit: g > 0 }));
  }
  for (const li of lcs) {
    const lc = sc.nodes[li];
    for (const fi of fms) {
      const fm = sc.nodes[fi];
      if (lc.lit) sc.lit.push(sc.links.length);
      sc.links.push(link('up', fm.box.x + fm.box.w / 2, fm.box.y + fm.box.h, lc.box.x + lc.box.w / 2, lc.box.y, li, fi, lc.lit));
    }
  }
  // GPUs: 16 per line card in an 8×2 grid below the chassis.
  const gy = ch.y + ch.h + 16;
  const idleAll = d.nServe * d.servingIdle;
  for (const li of lcs) {
    const lc = sc.nodes[li];
    if (!lc.lit) continue;
    const cols = 4;
    const cell = Math.max(4, Math.min(16, (lc.box.w - 2) / cols));
    const x0 = lc.box.x + (lc.box.w - cols * cell) / 2;
    const idle = Math.round(lc.nServe * (nServeAll > 0 ? idleAll / nServeAll : 0));
    const rl = roles(lc.gpus, lc.nServe, idle, d.disagg);
    const hasTrain = rl.some((r) => r === 'train');
    const hasServe = rl.some((r) => r !== 'train');
    sc.links.push(link('port', lc.box.x + lc.box.w / 2, lc.box.y + lc.box.h, lc.box.x + lc.box.w / 2, gy - 2, li, -1, hasTrain));
    if (hasServe && d.disagg) sc.links.push(link('port', lc.box.x + lc.box.w / 2 + 6, lc.box.y + lc.box.h, lc.box.x + lc.box.w / 2 + 6, gy - 2, li, -1, true, true));
    for (let k = 0; k < lc.gpus; k++) {
      const col = k % cols;
      const row = Math.floor(k / cols);
      sc.tiles.push({
        box: { x: x0 + col * cell + 1, y: gy + row * cell, w: cell - 2, h: cell - 2 },
        sw: li,
        gpu: lc.idx * per + k,
        count: 1,
        slot: k,
        role: rl[k],
      });
    }
    if (front && hasServe) addFrontPath(sc, x0 + cols * cell - cell / 2, gy + Math.ceil(lc.gpus / cols) * cell, li);
  }
  sc.note =
    `${d.gpus}/${s.fabric.ports} ports · ${nLc} line cards (${d.litSwitches} with GPUs) · ` +
    `${nFm} fabric modules × ${K.fabric[1].linksPerSwitch} links/card · ${ratio(d.oversub)}`;
  return sc;
}

function sceneLeafSpine(s: GameState, d: Derived, w: number, h: number, front: boolean): Scene {
  const sc = emptyScene();
  const per = K.fabric[2].portsPerSwitch;
  const realLeaves = Math.max(1, Math.ceil(s.fabric.ports / per));
  const realSpines = Math.max(1, s.fabric.modules);
  const maxDrawn = Math.max(4, Math.floor((w - 40) / 26));
  const group = Math.ceil(realLeaves / maxDrawn);
  const nLeaves = Math.ceil(realLeaves / group);
  const nSpines = Math.min(realSpines, Math.max(2, Math.floor((w - 40) / 28)));
  const bottom = front ? h - 46 : h - 8;
  const spineY = 44;
  const leafH = 26;
  const leafY = Math.min(bottom - 96, spineY + (bottom - spineY) * 0.5);
  if (front) frontArea(sc, w, h);
  const spineSlot = (w - 40) / nSpines;
  const leafSlot = (w - 40) / nLeaves;
  const spines: number[] = [];
  for (let i = 0; i < nSpines; i++) {
    spines.push(sc.nodes.length);
    sc.nodes.push(
      node('spine', { x: 20 + spineSlot * i + spineSlot * 0.12, y: spineY, w: spineSlot * 0.76, h: 18 }, spineSlot > 40 ? `S${i + 1}` : '', i),
    );
  }
  const share = d.gpus > 0 ? d.nServe / d.gpus : 0;
  const leaves: number[] = [];
  for (let i = 0; i < nLeaves; i++) {
    const first = i * group;
    const count = Math.min(group, realLeaves - first);
    const g = Math.max(0, Math.min(per * count, d.gpus - first * per));
    leaves.push(sc.nodes.length);
    sc.nodes.push(
      node('leaf', { x: 20 + leafSlot * i + leafSlot * 0.08, y: leafY, w: leafSlot * 0.84, h: leafH }, leafSlot > 34 ? `L${first + 1}` : '', first, {
        count,
        gpus: g,
        nServe: Math.round(g * share),
        lit: g > 0,
      }),
    );
  }
  for (const li of leaves) {
    const lf = sc.nodes[li];
    for (const si of spines) {
      const sp = sc.nodes[si];
      if (lf.lit) sc.lit.push(sc.links.length);
      sc.links.push(link('up', sp.box.x + sp.box.w / 2, sp.box.y + sp.box.h, lf.box.x + lf.box.w / 2, lf.box.y, li, si, lf.lit));
    }
  }
  // GPUs under each drawn leaf: a 4×8 grid; each cell stands for `group` GPUs.
  const gy = leafY + leafH + 14;
  const avail = (front ? h - 50 : h - 6) - gy;
  const idleFrac = d.nServe > 0 ? d.servingIdle : 0;
  for (const li of leaves) {
    const lf = sc.nodes[li];
    if (!lf.lit) continue;
    const cols = 4;
    const cell = Math.max(2.5, Math.min(8, lf.box.w / cols, avail / 8));
    const cells = Math.ceil(lf.gpus / group);
    const servingCells = Math.round(cells * share);
    const rl = roles(cells, servingCells, Math.round(servingCells * idleFrac), d.disagg);
    const hasTrain = rl.some((r) => r === 'train');
    const hasServe = rl.some((r) => r !== 'train');
    const x0 = lf.box.x + (lf.box.w - cols * cell) / 2;
    sc.links.push(link('port', lf.box.x + lf.box.w / 2, lf.box.y + lf.box.h, lf.box.x + lf.box.w / 2, gy - 2, li, -1, hasTrain));
    if (hasServe && d.disagg) sc.links.push(link('port', lf.box.x + lf.box.w / 2 + 4, lf.box.y + lf.box.h, lf.box.x + lf.box.w / 2 + 4, gy - 2, li, -1, true, true));
    for (let k = 0; k < cells; k++) {
      sc.tiles.push({
        box: { x: x0 + (k % cols) * cell, y: gy + Math.floor(k / cols) * cell, w: cell - 1, h: cell - 1 },
        sw: li,
        gpu: lf.idx * per + k * group,
        count: group,
        slot: k * group,
        role: rl[k],
      });
    }
    if (front && hasServe) addFrontPath(sc, x0 + cols * cell - cell / 2, gy + Math.ceil(cells / cols) * cell, li);
  }
  sc.group = group;
  sc.note =
    `${d.gpus}/${s.fabric.ports} ports · ${realLeaves} leaves · ${realSpines} spines × ${K.fabric[2].linksPerSwitch} links/leaf · ${ratio(d.oversub)}` +
    (group > 1 ? ` · 1 drawn leaf = ${group}` : '') +
    (nSpines < realSpines ? ` · ${nSpines} of ${realSpines} spines drawn` : '');
  return sc;
}

// -------------------------------------------------------------------- helpers

function pointAt(p: FrontPath, dist: number): [number, number] {
  for (let i = 1; i < p.pts.length; i++) {
    if (dist <= p.seg[i] || i === p.pts.length - 1) {
      const a = p.pts[i - 1];
      const b = p.pts[i];
      const t = Math.min(1, Math.max(0, (dist - p.seg[i - 1]) / Math.max(1e-6, p.seg[i] - p.seg[i - 1])));
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
  }
  return p.pts[p.pts.length - 1];
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function drawCloud(ctx: CanvasRenderingContext2D, b: Box, hype: number): void {
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2 + 2;
  ctx.fillStyle = hype > 0.05 ? 'rgba(139,124,255,0.28)' : 'rgba(139,124,255,0.16)';
  ctx.strokeStyle = '#5b51b8';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx - 11, cy + 2, 8, Math.PI * 0.5, Math.PI * 1.5);
  ctx.arc(cx - 3, cy - 6, 9, Math.PI, Math.PI * 1.85);
  ctx.arc(cx + 9, cy - 1, 8, Math.PI * 1.3, Math.PI * 0.5);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#c8c0ff';
  ctx.font = `8px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.fillText('users', cx, cy + 4);
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
