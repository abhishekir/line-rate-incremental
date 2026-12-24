import {
  buy,
  healthy,
  INCIDENT_BY_ID,
  overtrainMarks,
  RESEARCH,
  RESEARCH_BY_ID,
  researchBlocker,
  researchGain,
  type IncidentKind,
  CAPABILITIES,
  canPrestige,
  canRebalance,
  derive,
  deserialize,
  exportString,
  importString,
  initialState,
  K,
  level,
  lossAt,
  N,
  optimalUtilization,
  prestige,
  prestigeGain,
  rebalance,
  accelName,
  gateCaps,
  gateCapability,
  generationMotto,
  generationName,
  linkLabel,
  generationSummary,
  maxAccel,
  maxLinkTier,
  frontierBonus,
  designFx,
  designOf,
  designOffers,
  DESIGN_BY_ID,
  maxOpticsTier,
  rebuild,
  rebuildPlan,
  replaceSwitch,
  type AsicDesign,
  refreshGainFactor,
  refreshHardwareGain,
  startLinkTier,
  tierLabel,
  SAVE_KEY,
  fitServingShare,
  serialize,
  autoscalerActive,
  setServingShare,
  setToggle,
  simulateOffline,
  step,
  tokensForLoss,
  trainStep,
  UPGRADE_BY_ID,
  type Derived,
  type GameEvent,
  type GameState,
  type OfflineSummary,
  fmtCount,
  layerChildName,
  layerItem,
  layerModuleName,
  maxStage,
  stageCaps,
  stageGen,
  STAGES,
  TOPOLOGY,
} from '../core';
import { h, reveal, setHidden, setText } from './dom';
import { IncidentPanel } from './incidentPanel';
import { researchTree } from './researchPanel';
import { FabricView, utilColor } from './fabricCanvas';
import { duration, fmt, money, pct } from './format';
import { drawLossChart, setChartTheme } from './lossChart';
import { Shop } from './shop';
import { type KV, openStorage, TabGuard } from './tabGuard';
import { alpha, applyTheme, themeFor } from './themes';

/** Oversubscription as "2:1". */
function ratio(r: number): string {
  if (!Number.isFinite(r) || r <= 0) return '—';
  return r >= 1 ? `${+r.toFixed(r < 10 ? 2 : 1)}:1` : `1:${+(1 / r).toFixed(2)}`;
}

const params = new URLSearchParams(location.search);
/** Dev/testing aid: ?speed=10 runs the sim 10× faster. */
const SPEED = Math.max(0.1, Math.min(1000, Number(params.get('speed') ?? 1) || 1));

/** Loss with enough digits to tell late capabilities (thresholds near L∞) apart. */
const lossStr = (L: number) => L.toFixed(L < 1.9 ? 4 : 3);

export class App {
  s: GameState;
  private d!: Derived;
  /** The same cluster without its incident. */
  private usual!: Derived;
  private last = performance.now();
  private lastUi = 0;
  private lastSave = Date.now();
  private clickPulse = 0;
  private genPopOpen = false;
  private rebuildAt?: number;
  /** Show every reached capability instead of only the latest few. */
  private capsExpanded = false;
  private genPopAt = 0;
  private themeGen = -1;
  private fabric!: FabricView;
  private shop!: Shop;
  private incidents!: IncidentPanel;
  /** From generation 2 the bottleneck note keeps the fix to itself until asked. */
  private hintUntil = 0;
  private el: Record<string, HTMLElement> = {};
  private logList!: HTMLElement;
  private toasts!: HTMLElement;
  private reported = new Set<string>();
  private sliderDragging = false;
  private guard!: TabGuard;
  /** Another tab owns the save: this one stopped. */
  private paused = false;
  /** localStorage, or an in-memory stand-in where the browser refuses it. */
  private store: KV;
  private persistent: boolean;
  /** The state as last saved (with savedAt 0), to tell whether there is anything to flush. */
  private savedBody = '';

  constructor(private root: HTMLElement) {
    const local = openStorage(() => window.localStorage);
    this.store = local.kv;
    this.persistent = local.persistent;
    const loaded = this.load();
    this.s = loaded.state;
    this.guard = new TabGuard(
      local.kv,
      openStorage(() => window.sessionStorage).kv,
      { save: SAVE_KEY, owner: `${SAVE_KEY}-owner`, token: `${SAVE_KEY}-handoff` },
      {
        flush: (force) => {
          if (force || serialize(this.s, 0) !== this.savedBody) this.save();
        },
        stale: () => this.showElsewhere(),
        adopt: () => location.reload(),
        ready: () => this.resume(),
        waiting: () => this.showWaiting(),
      },
    );
    window.addEventListener('storage', (e) => {
      if (e.storageArea === local.kv) this.guard.event(e.key);
    });
    this.guard.start(loaded.savedAt);
    this.build();
    if (!local.persistent) {
      this.log('warn', "This browser won't let the game store data here, so progress lasts only until you close the tab. Menu → Export keeps a copy.");
    }
    if (loaded.savedAt) {
      const away = (Date.now() - loaded.savedAt) / 1000;
      if (away > 5) {
        const lossBefore = lossAt(this.s.tokens);
        const summary = simulateOffline(this.s, away, lossBefore);
        if (away > 60) this.showAway(summary);
      }
    }
    this.d = derive(this.s);
    this.log('info', this.s.time < 1 ? 'Cluster online. One GPU, one switch. Train something.' : 'Welcome back.');
    setInterval(() => this.save(), K.autosaveSeconds * 1000);
    // Closing or reloading: write what's unsaved and free the save for the next tab.
    window.addEventListener('pagehide', () => this.guard.leave());
    // Back from the back/forward cache: the save may have moved on. Start over.
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) location.reload();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.save();
    });
    window.addEventListener('keydown', (e) => this.onKey(e));
    requestAnimationFrame((t) => this.frame(t));
  }

  // ------------------------------------------------------------ persistence

  private load(): { state: GameState; savedAt: number } {
    try {
      const raw = this.store.getItem(SAVE_KEY);
      if (raw) return deserialize(raw);
    } catch (err) {
      console.error('Save failed to load; starting fresh.', err);
      try {
        this.store.setItem(SAVE_KEY + '-corrupt-' + Date.now(), this.store.getItem(SAVE_KEY) ?? '');
      } catch {
        /* ignore */
      }
    }
    return { state: initialState((Math.random() * 2 ** 32) >>> 0), savedAt: 0 };
  }

  /** Write the save, unless this tab doesn't own it (see tabGuard.ts). */
  save(): void {
    if (!this.guard.canWrite()) return;
    try {
      const at = this.guard.nextSavedAt();
      this.store.setItem(SAVE_KEY, serialize(this.s, at));
      this.guard.wrote(at);
      this.savedBody = serialize(this.s, 0);
      this.lastSave = Date.now();
    } catch (err) {
      console.error('Autosave failed', err);
    }
  }

  /** A full-screen notice about the save's owner; only one at a time. */
  private ownerNotice(title: string, text: string, button: HTMLButtonElement): void {
    for (const m of document.querySelectorAll('.modal-back')) m.remove();
    document.body.append(
      h('div.modal-back.owner-notice', {}, h('div.modal', {}, h('h2', {}, title), h('p', {}, text), h('div.row', {}, button))),
    );
    button.focus();
  }

  /** The game is open in another tab, which now owns the save: stop here. */
  private showElsewhere(): void {
    this.paused = true;
    const play = h('button.btn.primary', {}, 'Play here') as HTMLButtonElement;
    play.onclick = () => {
      play.disabled = true;
      play.textContent = 'Asking the other tab…';
      this.guard.reclaim();
    };
    this.ownerNotice(
      'Open in another tab',
      'Line Rate is running in another tab, and that tab is saving your progress. This one has stopped so it can never overwrite newer progress.',
      play,
    );
  }

  /** The tab that owned the save hasn't handed it over. */
  private showWaiting(): void {
    this.paused = true;
    const go = h('button.btn.primary', { onclick: () => this.guard.continueHere() }, 'Continue here') as HTMLButtonElement;
    this.ownerNotice(
      'Waiting for your other tab',
      "Line Rate is open in another tab that hasn't handed over its progress yet. This tab will carry on as soon as it does. " +
        "If you closed that tab or it stopped responding, continue here: anything it didn't save is lost.",
      go,
    );
  }

  /** This tab owns the save: drop any owner notice and run. */
  private resume(): void {
    this.paused = false;
    document.querySelector('.owner-notice')?.remove();
  }

  // ------------------------------------------------------------ main loop

  private frame(now: number): void {
    let dt = (now - this.last) / 1000;
    this.last = now;
    if (this.paused) {
      requestAnimationFrame((t) => this.frame(t));
      return;
    }
    // Waiting for another tab's hand-off: no time passes here, so nothing is lost when it arrives.
    if (dt < 0 || this.guard.role !== 'owner') dt = 0;
    const events: GameEvent[] = [];
    if (dt > 5) {
      // Tab was suspended: catch up like offline progress.
      const summary = simulateOffline(this.s, dt * SPEED, lossAt(this.s.tokens));
      if (dt > 60) this.showAway(summary);
    } else {
      step(this.s, dt * SPEED, events);
    }
    this.handleEvents(events);
    this.d = derive(this.s);
    this.clickPulse = Math.max(0, this.clickPulse - dt * 1.8);
    this.fabric.clickPulse = this.clickPulse;
    // A drawing bug must never stop the game: report it once and keep ticking.
    try {
      this.fabric.render(this.s, this.d, Math.min(dt, 0.1));
      if (now - this.lastUi > 100) {
        this.lastUi = now;
        this.updateUi(now);
      }
    } catch (err) {
      const msg = String((err as Error)?.stack ?? err);
      if (!this.reported.has(msg)) {
        this.reported.add(msg);
        console.error('UI error (the game keeps running):', err);
      }
    }
    requestAnimationFrame((t) => this.frame(t));
  }

  // ------------------------------------------------------------ actions

  private train(): void {
    const evs: GameEvent[] = [];
    const gained = trainStep(this.s, evs);
    this.clickPulse = 1;
    this.fabric.burst();
    this.handleEvents(evs);
    const btn = this.el.trainBtn;
    btn.animate([{ boxShadow: '0 0 0 0 #3ad1ff88' }, { boxShadow: '0 0 0 10px #3ad1ff00' }], { duration: 350 });
    void gained;
  }

  /** Run a player action and route its events. */
  private act(fn: (evs: GameEvent[]) => unknown): void {
    const evs: GameEvent[] = [];
    fn(evs);
    this.handleEvents(evs);
  }

  private doRebalance(): void {
    const evs: GameEvent[] = [];
    if (rebalance(this.s, evs)) this.fabric.flashRehash();
    this.handleEvents(evs);
  }

  private onKey(e: KeyboardEvent): void {
    const t = e.target;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return;
    if (document.querySelector('.modal-back')) return;
    // Space on a focused button or link presses that control, not "train".
    if (e.key === ' ' && t instanceof HTMLElement && t.closest('button, a[href], summary, [role="button"]')) return;
    if ((e.key === ' ' || e.key === 't') && level(this.s, 'scheduler') === 0) {
      e.preventDefault();
      this.train();
    } else if (e.key === 'r' && canRebalance(this.s)) {
      this.doRebalance();
    }
  }

  private fitToFabric(): void {
    const share = fitServingShare(this.s);
    if (share !== null) setServingShare(this.s, share);
  }

  // ------------------------------------------------------------ events

  private handleEvents(evs: GameEvent[]): void {
    for (const e of evs) {
      switch (e.type) {
        case 'capability': {
          const c = CAPABILITIES[e.index];
          const g = this.s.prestige.generation;
          const gate = e.index + 1 === gateCaps(g) ? ` Next switch ASIC (${generationName(g + 1)}) can tape out.` : '';
          this.toast('cap', `Capability unlocked: ${c.name}`, c.blurb, c.reveals + gate, 7000);
          this.log('good', `Loss ≤ ${c.threshold}: ${c.name}. ${c.reveals}${gate}`);
          break;
        }
        case 'stage': {
          const msg = STAGE_MESSAGES[e.stage] ?? '';
          this.toast('info', TOPOLOGY[e.stage - 1]?.name ?? 'Fabric', msg, e.stage >= 3 ? `GPU price per lot resets: they ship ${fmtCount(K.scale.unit[e.stage])} at a time now.` : '', 7000);
          this.log('info', msg);
          break;
        }
        case 'elephantSpawn': {
          // Once auto-rebalance is splitting them, elephants are routine: the log is enough.
          const s = this.s;
          const handled = level(s, 'autoRebalance') > 0 && s.toggles.autoRebalance && !designFx(s).noTelemetry;
          if (!handled) {
            this.toast(
              'warn',
              'Elephant flow!',
              'One giant flow is pinned to a single link. Rebalance to split it — kill it before it ends for a bounty.',
              '',
              5000,
            );
          }
          this.log('warn', handled ? 'Elephant flow pinned a link; auto-rebalance is splitting it.' : 'Elephant flow pinned a link.');
          break;
        }
        case 'elephantKilled':
          this.log('good', `Elephant flow split up. Postmortem bounty: ${money(e.bounty)}.`);
          break;
        case 'elephantExpired':
          this.log('warn', 'Elephant flow finished on its own (no bounty).');
          break;
        case 'purchase': {
          const def = UPGRADE_BY_ID[e.id];
          if (def.kind === 'tier') this.log('', `Bought ${e.name ?? def.name(this.s)}.`);
          break;
        }
        case 'prestige':
          this.log(
            'good',
            `Generation ${e.generation} · ${generationName(e.generation)} begins on ${e.design ? DESIGN_BY_ID[e.design].name : 'the reference design'}. Algorithmic efficiency ×${fmt(e.multiplier)}.`,
          );
          break;
        case 'switchFailed': {
          if (e.level >= 5) {
            const what = `${e.level === 5 ? 'Long-haul route LH' : 'Subsea cable SUB'}${e.module + 1}`;
            const how = e.level === 5 ? 'A backhoe found the fiber.' : 'An anchor dragged across the cable.';
            this.toast('warn', `${what} cut`, `${how} Its links are dark until a crew splices it.`, '', 5000);
            this.log('warn', `${what} cut. ${how}`);
            break;
          }
          const what = this.s.fabric.stage === 1 ? `Fabric module FM${e.module + 1}` : `Spine S${e.module + 1}`;
          this.toast('warn', `${what} went dark`, 'A co-packaged laser failed. Its links are down until you replace it.', '', 5000);
          this.log('warn', `${what} went dark: laser failure.`);
          break;
        }
        case 'switchReplaced':
          this.log(e.manual ? 'good' : 'warn', e.manual ? 'Failed switch replaced.' : 'The vendor swapped the failed switch.');
          break;
        case 'incident':
          this.toast('warn', 'Training slowed down', 'Something in the cluster is wrong. Read the meters under the fabric and find out what.', '', 6000);
          this.log('warn', 'Incident: training slowed down, cause unknown.');
          break;
        case 'incidentWrong':
          this.log('warn', `${INCIDENT_BY_ID[e.fix as IncidentKind].fix}: that wasn't it.`);
          break;
        case 'incidentOver': {
          const def = INCIDENT_BY_ID[e.kind as IncidentKind];
          this.incidents.postmortem(def.id, e.by, e.bounty, e.research, performance.now());
          const paid = [e.bounty > 0 ? `Bounty: ${money(e.bounty)}.` : '', e.research ? `+${e.research} research point.` : ''].filter(Boolean).join(' ');
          this.log(e.by === 'player' ? 'good' : 'warn', e.by === 'player' ? `Fixed: ${def.name.toLowerCase()}. ${paid}` : `On-call found it: ${def.name.toLowerCase()}.`);
          break;
        }
        case 'research':
          this.log('good', `Research: ${RESEARCH_BY_ID[e.id].name}. ${RESEARCH_BY_ID[e.id].effect}`);
          break;
        case 'rebuild':
          this.log('info', `Rebuilt ${e.count} upgrade${e.count === 1 ? '' : 's'} from last generation.`);
          break;
        default:
          break;
      }
    }
  }

  private toast(kind: string, title: string, body: string, reveals: string, ms: number): void {
    const t = h(
      `div.toast.${kind || 'info'}`,
      {},
      h('div.title', {}, title),
      body ? h('div.body', {}, body) : null,
      reveals ? h('div.reveals', {}, '→ ' + reveals) : null,
    );
    t.addEventListener('click', () => t.remove());
    // The same notice again replaces the one still showing instead of stacking.
    for (const old of [...this.toasts.children]) if ((old as HTMLElement).dataset.title === title) old.remove();
    t.dataset.title = title;
    this.toasts.append(t);
    while (this.toasts.children.length > 3) this.toasts.firstElementChild?.remove();
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 300);
    }, ms);
  }

  private log(kind: string, msg: string): void {
    const li = h(`li${kind ? '.' + kind : ''}` as 'li', {}, h('span.t', {}, clock(this.s.time)), msg);
    this.logList.prepend(li);
    while (this.logList.children.length > 60) this.logList.lastElementChild?.remove();
  }

  // ------------------------------------------------------------ build

  private build(): void {
    const E = this.el;
    const stat = (key: string, label: string) => {
      const v = h('span.v');
      E[key] = v;
      return h('div.stat', {}, h('span.k', {}, label), v);
    };
    E.gen = h('button.gen', { type: 'button', 'aria-haspopup': 'dialog', title: '' });
    E.genPop = h('div.gen-pop.hidden', { role: 'dialog' });
    const openPop = () => {
      this.genPopOpen = true;
      this.renderGenPop();
      E.genPop.classList.remove('hidden');
    };
    const closePop = () => {
      this.genPopOpen = false;
      E.genPop.classList.add('hidden');
    };
    E.gen.addEventListener('mouseenter', openPop);
    E.gen.addEventListener('focus', openPop);
    E.gen.addEventListener('click', () => (this.genPopOpen ? closePop() : openPop()));
    E.gen.addEventListener('blur', closePop);
    const brand = h('div.brand', {}, h('h1', {}, 'LINE RATE'), E.gen, E.genPop);
    brand.addEventListener('mouseleave', closePop);
    E.saveInd = h('span.save-ind');
    const header = h(
      'header.top',
      {},
      brand,
      h(
        'div.stats',
        {},
        stat('tokens', 'Tokens trained'),
        stat('loss', 'Loss'),
        stat('money', 'Money'),
        stat('income', 'Revenue'),
        stat('thr', 'Throughput'),
        stat('util', 'GPU utilization'),
      ),
      (E.prestigeCta = h('button.btn.primary.hidden', { onclick: () => this.confirmPrestige(), title: 'Refresh: tape out the next switch ASIC' })),
      E.saveInd,
      (E.researchBtn = h('button.icon-btn.hidden', { onclick: () => this.showResearch(), title: 'Permanent research' })),
      h('button.icon-btn', { onclick: () => this.showSettings(), title: 'Save, export, import, reset progress' }, '⚙ Menu'),
    );

    // ---- Model column
    E.trainBtn = h(
      'button.train-btn',
      { onclick: () => this.train() },
      'Run training step',
      (E.trainSub = h('span.sub')),
    );
    E.sched = h('div.sched.hidden', {}, h('span.dot'), (E.schedText = h('span')));
    E.lossCanvas = h('canvas.loss-canvas');
    E.caps = h('ul.caps');
    E.capProgress = h('div.cap-progress', {}, (E.capBar = h('div')));
    E.capEta = h('div.cap-eta');
    const modelCard = h(
      'section.card',
      {},
      h('h2', {}, 'Model', (E.lossAside = h('span.aside'))),
      E.trainBtn,
      E.sched,
      E.lossCanvas,
    );
    const capsCard = h('section.card', {}, h('h2', {}, 'Capabilities'), E.caps, E.capProgress, E.capEta);

    E.slider = h('input', { type: 'range', min: 0, max: 100, step: 1, value: 30 }) as HTMLInputElement;
    E.slider.addEventListener('input', () => {
      setServingShare(this.s, Number((E.slider as HTMLInputElement).value) / 100);
    });
    E.slider.addEventListener('pointerdown', () => (this.sliderDragging = true));
    E.slider.addEventListener('pointerup', () => (this.sliderDragging = false));
    E.fitBtn = h('button.btn', { onclick: () => this.fitToFabric(), title: 'Train with just enough GPUs to fill the fabric; serve with the rest' }, 'Fit training to fabric');
    E.autoscaleCb = h('input', { type: 'checkbox' }) as HTMLInputElement;
    E.autoscaleCb.addEventListener('change', () => setToggle(this.s, 'autoscaler', (E.autoscaleCb as HTMLInputElement).checked));
    E.autoscale = h('label.toggle.hidden', { title: 'Serves only as many GPUs as user demand needs, never more than the slider (your serving budget); every other GPU trains. When demand needs more than the budget, it uses the whole budget.' }, E.autoscaleCb, 'Autoscaler');
    E.servingCard = h(
      'section.card.hidden',
      {},
      h('h2', {}, 'Cluster split', h('span.aside', {}, 'train ↔ serve')),
      h(
        'div.split-row',
        {},
        h('span.t', {}, 'Training ', (E.nTrain = h('b'))),
        h('span.s', {}, 'Serving ', (E.nServe = h('b'))),
      ),
      h('div.split-row', {}, (E.trainRate = h('span.t')), (E.serveRate = h('span.s'))),
      h('div.slider-wrap', {}, E.slider, (E.sliderMark = h('div.slider-mark.hidden'))),
      (E.sliderLabel = h('div.slider-label')),
      h(
        'div.day-row',
        { title: 'Users follow the sun: demand peaks mid-afternoon and bottoms out overnight. An in-game day lasts four minutes.' },
        (E.dayClock = h('span.day-clock')),
        (E.dayCurve = dayCurve()),
      ),
      h(
        'div.serve-meters',
        {},
        h(
          'div.serve-meter',
          { title: 'Tokens/s users want vs tokens/s your serving GPUs produce' },
          h('div.k', {}, 'Demand', (E.demandV = h('span.v'))),
          h('div.dbar', {}, (E.demandServed = h('div.served')), (E.demandGap = h('div.gap'))),
          (E.demandSub = h('div.sub')),
        ),
        h(
          'div.serve-meter',
          { title: 'Decode is memory-bound: bigger batches use more of each GPU. The KV cache in HBM caps the batch.' },
          h('div.k', {}, 'Decode batch', (E.batchV = h('span.v'))),
          (E.kvSlots = h('div.kv-slots')),
          (E.batchSub = h('div.sub')),
        ),
      ),
      (E.splitHint = h('div.hint')),
      h('div.split-actions', {}, E.fitBtn, E.autoscale),
    );

    E.prestigeCard = h('section.card.prestige-card.hidden');
    E.overtrain = h('div.overtrain.hidden', {}, (E.pips = h('div.pips')), (E.overtrainText = h('div')));

    const colModel = h('div.col.col-model', {}, modelCard, capsCard, E.servingCard, E.prestigeCard);

    // ---- Fabric column
    const canvas = h('canvas.fabric-canvas');
    this.fabric = new FabricView(canvas);
    const meter = (key: string, label: string) => {
      const v = h('div.v');
      const bar = h('div');
      E[key] = v;
      E[key + 'Bar'] = bar;
      return h('div.meter', {}, h('div.k', {}, label), v, h('div.bar', {}, bar), (E[key + 'Usual'] = h('div.usual.hidden')));
    };
    E.rebalanceBtn = h('button.btn.primary.hidden', { onclick: () => this.doRebalance(), title: 'Re-hash ECMP flows (R)' }, 'Rebalance ECMP');
    E.elephant = h('span.elephant-alert.hidden');
    E.failure = h(
      'button.btn.danger.failure-alert.hidden',
      { onclick: () => this.act((evs) => replaceSwitch(this.s, evs)), title: 'Swap the dark switch now' },
      '',
    );
    E.toggles = h('span', { style: 'display:flex;gap:14px;flex-wrap:wrap' });
    this.incidents = new IncidentPanel(
      () => this.s,
      (fn) => this.act(fn),
    );
    const fabricCard = h(
      'section.card',
      {},
      h('h2', {}, 'Fabric', (E.fabricAside = h('span.aside'))),
      this.fabric.root,
      h(
        'div.fabric-stats',
        {},
        meter('mHot', 'Hottest link'),
        meter('mImb', 'ECMP imbalance'),
        meter('mCong', 'Congestion loss'),
        meter('mUtil', 'GPU utilization'),
      ),
      this.incidents.root,
      (E.bottleneck = h('div.bottleneck-note', {}, (E.note = h('span')), (E.hintBtn = h('button.link-btn.hidden', { type: 'button', onclick: () => (this.hintUntil = performance.now() + 20_000) }, 'What would fix it?')))),
      h('div.fabric-actions', {}, E.rebalanceBtn, E.elephant, E.failure, E.toggles),
    );
    this.logList = h('ul.log');
    const logCard = h('section.card', {}, h('h2', {}, 'Event log'), this.logList);
    const colFabric = h('div.col.col-fabric', {}, fabricCard, logCard);

    // ---- Shop column
    this.shop = new Shop(
      () => this.s,
      (evs) => this.handleEvents(evs),
    );
    E.rebuild = h(
      'button.btn.primary.rebuild.hidden',
      {
        onclick: () => this.act((evs) => rebuild(this.s, evs)),
        title: 'Buy back the one-time upgrades you had last generation, cheapest first, as money allows',
      },
      '',
    );
    const shopCard = h(
      'section.card',
      {},
      h('h2', {}, 'Procurement', (E.shopAside = h('span.aside'))),
      E.rebuild,
      this.shop.root,
    );
    const colShop = h('div.col.col-shop', {}, shopCard);

    this.toasts = h('div.toasts');
    this.root.append(header, h('main.grid', {}, colModel, colFabric, colShop), this.toasts);
  }

  // ------------------------------------------------------------ per-frame UI

  private updateUi(now: number): void {
    const s = this.s;
    const d = this.d;
    this.usual = s.incident ? derive(healthy(s)) : d;
    const E = this.el;
    const sched = level(s, 'scheduler') > 0;

    const gen = s.prestige.generation;
    setText(E.gen, `Gen ${gen} · ${generationName(gen)}`);
    if (this.themeGen !== gen) {
      this.themeGen = gen;
      const th = themeFor(gen);
      applyTheme(th);
      this.fabric.setTheme(th);
      setChartTheme(th);
    }
    if (this.genPopOpen && now - this.genPopAt > 500) this.renderGenPop();
    setText(E.tokens, fmt(s.tokens));
    setText(E.loss, lossStr(d.loss));
    setText(E.money, money(s.money));
    setText(E.income, money(d.income) + '/s');
    const effRate = sched ? d.throughput : N.of(0);
    E.thr.innerHTML = sched ? `${fmt(effRate)}<small> tok/s</small>` : `${fmt(N.mul(d.throughput, K.clickSeconds))}<small> /step</small>`;
    setText(E.util, d.nTrain > 0 ? pct(d.util) : '—');
    E.util.style.color = d.util > 0.95 ? '' : d.util > 0.6 ? 'var(--yellow)' : 'var(--red)';
    const ago = Math.round((Date.now() - this.lastSave) / 1000);
    setText(E.saveInd, !this.persistent ? 'not saved: storage blocked' : ago < 2 ? 'saved' : `saved ${ago}s ago`);

    // Training controls
    setHidden(E.trainBtn, sched);
    reveal(E.sched, sched);
    setText(E.trainSub, `+${fmt(N.mul(d.throughput, K.clickSeconds))} tokens per step · Space`);
    setText(E.schedText, `Scheduler running · ${fmt(d.throughput)} tokens/s${s.boost > 0 ? ` · ×${K.research.postmortem.boost} for ${Math.ceil(s.boost)}s` : ''}`);
    setText(E.lossAside, `L = ${lossStr(d.loss)}`);
    drawLossChart(E.lossCanvas as HTMLCanvasElement, s);

    this.updateCaps(s, d);

    // Serving split
    reveal(E.servingCard, d.servingUnlocked);
    if (d.servingUnlocked) this.updateSplit(s, d, sched);

    this.updateFabricPanel(s, d, now);
    this.updatePrestige(s);
    this.updateResearch(s);
    this.shop.update(now);
    setText(E.shopAside, `${fmt(d.gpus)} GPUs`);
    // Rebuild: refreshed a few times a second; the plan simulates purchases.
    if (now - (this.rebuildAt ?? 0) > 250) {
      this.rebuildAt = now;
      const plan = rebuildPlan(s);
      reveal(E.rebuild, plan.ids.length > 0);
      if (plan.ids.length) setText(E.rebuild, `↻ Rebuild ${plan.ids.length} upgrade${plan.ids.length === 1 ? '' : 's'} from last generation · ${money(plan.cost)}`);
    }
  }

  private updateSplit(s: GameState, d: Derived, sched: boolean): void {
    const E = this.el;
    const auto = autoscalerActive(s);
    const slider = E.slider as HTMLInputElement;
    if (!this.sliderDragging) slider.value = String(Math.round((auto ? s.servingMax : s.servingShare) * 100));
    reveal(E.sliderMark, auto);
    if (auto) E.sliderMark.style.left = `${(s.servingShare * 100).toFixed(1)}%`;
    // The autoscaler serves only what demand needs, never more than the budget: say which limit it is at.
    const { shareNeeded } = this.usual;
    const need = shareNeeded * K.serving.autoscaleHeadroom;
    const atBudget = need >= s.servingMax - 0.005;
    const needText = shareNeeded >= 1 ? 'more than every GPU' : `${pct(need)} of GPUs`;
    setText(
      E.sliderLabel,
      !auto
        ? `Serving ${pct(s.servingShare)} of GPUs`
        : atBudget
          ? `Serving budget ${pct(s.servingMax)} · autoscaler using all of it: demand needs ${needText}`
          : s.incident && d.servingUnmet > 0.005
            ? `Serving budget ${pct(s.servingMax)} · autoscaler holding at ${pct(s.servingShare)} until the incident is over`
            : `Serving budget ${pct(s.servingMax)} · autoscaler using ${pct(s.servingShare)}: all demand met, the rest train`,
    );
    // Time of day: clock, phase and where we are on the demand curve.
    const hr = d.hour;
    const phase = hr >= 11 && hr < 17 ? 'peak' : hr >= 6 && hr < 11 ? 'morning' : hr >= 17 && hr < 22 ? 'evening' : 'night';
    const hh = Math.floor(hr);
    const mm = Math.floor((hr - hh) * 60);
    setText(
      E.dayClock,
      `${phase === 'night' ? '☾' : '☀'} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} · ${phase} · demand ×${d.dayFactor.toFixed(2)}`,
    );
    const dot = E.dayCurve.querySelector('circle');
    if (dot) {
      dot.setAttribute('cx', ((hr / 24) * DAY_W).toFixed(1));
      dot.setAttribute('cy', dayY(d.dayFactor).toFixed(1));
    }

    const nServeShown = Math.round(d.nServe);
    setText(E.nTrain, `${fmt(d.gpus - nServeShown)} GPUs`);
    setText(E.nServe, `${fmt(nServeShown)} GPUs`);
    setText(E.trainRate, sched ? `${fmt(d.throughput)} tok/s` : `${fmt(N.mul(d.throughput, K.clickSeconds))} tok/step`);
    setText(E.serveRate, `${money(N.sub(d.income, N.of(K.grantIncome)))}/s`);

    // Demand meter: served vs turned away (or idle capacity).
    const dem = N.toNumber(d.servingDemand);
    const cap = N.toNumber(d.servingCapacity);
    const served = N.toNumber(d.servingRate);
    const scale = Math.max(dem, cap, 1e-9);
    setText(E.demandV, `${fmt(dem)} tok/s${s.hype > 0.05 ? ` · launch ×${(1 + s.hype).toFixed(1)}` : ''}`);
    E.demandServed.style.width = `${((served / scale) * 100).toFixed(1)}%`;
    const unmet = dem > cap;
    E.demandGap.style.width = `${((Math.abs(dem - cap) / scale) * 100).toFixed(1)}%`;
    E.demandGap.className = 'gap ' + (unmet ? 'unmet' : 'idle');
    setText(
      E.demandSub,
      unmet
        ? `serving ${fmt(served)} · ${pct(d.servingUnmet)} turned away`
        : `serving all of it · ${pct(d.servingIdle)} of serving capacity idle`,
    );

    // KV cache / batch meter
    const slots = Math.max(1, Math.round(d.batch));
    setText(E.batchV, `${Math.round(d.batch)} seqs/GPU`);
    const shown = Math.min(48, slots);
    if (E.kvSlots.dataset.n !== String(shown)) {
      E.kvSlots.dataset.n = String(shown);
      E.kvSlots.replaceChildren(...Array.from({ length: shown }, () => h('i')));
    }
    setText(E.batchSub, `${pct(d.servingEff)} of a GPU's compute while decoding${d.disagg ? ' · disaggregated' : ''}`);

    reveal(E.autoscale, level(s, 'autoscaler') > 0);
    (E.autoscaleCb as HTMLInputElement).checked = s.toggles.autoscaler;

    const idleTrain = d.nTrain * (1 - d.util);
    let hint = 'Serving earns money now; training earns capabilities (and better prices) later.';
    let cls = 'hint';
    if (s.incident && d.nTrain > 0) {
      // Whatever it is, more or fewer serving GPUs won't fix it.
      cls = 'hint bad';
      hint = `Something is holding training back: ~${fmt(idleTrain)} GPUs' worth of compute sits idle. See the incident under the fabric.`;
    } else if (d.util < 0.9 && d.nTrain > 0) {
      cls = 'hint ' + (d.util < 0.6 ? 'bad' : 'warn');
      hint = `Training is network-bound: ~${fmt(idleTrain)} GPUs' worth of compute sits idle. ${
        d.disagg ? 'Serving GPUs ship KV cache over the same fabric.' : 'Serving GPUs barely touch the training fabric.'
      }`;
    } else if (unmet && d.servingUnmet > 0.15) {
      cls = 'hint warn';
      hint = `${pct(d.servingUnmet)} of users are turned away. More serving GPUs, or bigger decode batches (KV-cache upgrades), would earn it.`;
    } else if (!unmet && d.servingIdle > 0.15 && d.nServe >= 1) {
      cls = 'hint warn';
      hint = `~${fmt(d.nServe * d.servingIdle)} serving GPUs have no requests. Train with them${auto ? '' : ', or buy the autoscaler'}.`;
    }
    E.splitHint.className = cls;
    setText(E.splitHint, hint);
    // Fits the cluster as it usually is, so an incident doesn't bring the button up.
    const usual = this.usual;
    setHidden(E.fitBtn, !(usual.bottleneck === 'fabric' && Math.abs(usual.u - usual.uOpt) > 0.08));
  }

  private updateCaps(s: GameState, d: Derived): void {
    const E = this.el;
    const items: HTMLElement[] = [];
    const gate = gateCaps(s.prestige.generation) - 1;
    // Long trees: fold all but the latest few reached capabilities into one row.
    const folded = this.capsExpanded ? 0 : Math.max(0, s.caps - 4);
    if (folded > 0)
      items.push(
        h(
          'li.gap.fold',
          { title: CAPABILITIES.slice(0, folded).map((c) => c.name).join(', '), onclick: () => this.toggleCaps() },
          `✓ ${folded} earlier capabilities · show`,
        ),
      );
    else if (this.capsExpanded && s.caps > 4)
      items.push(h('li.gap.fold', { onclick: () => this.toggleCaps() }, 'hide earlier capabilities'));
    CAPABILITIES.forEach((c, i) => {
      const done = i < s.caps;
      const next = i === s.caps;
      if (i < folded) return;
      // Show what's done, the next one, and the one this generation must reach.
      if (i > s.caps + 1 && i !== gate) return;
      if (i === gate && i > s.caps + 2) items.push(h('li.gap', {}, '⋯'));
      const known = done || next || i === 0 || s.revealed[`cap:${c.id}`];
      const name = known ? c.name : '???';
      items.push(
        h(
          `li${done ? '.done' : next ? '.next' : ''}` as 'li',
          { title: done ? c.reveals : i === gate ? 'Reach this to tape out the next switch ASIC' : '' },
          h('span.mark'),
          h('span', {}, name, i === gate ? h('span.gate', {}, 'refresh') : null),
          h('span.thr', {}, `L ≤ ${c.threshold}`),
        ),
      );
    });
    const sig = `${s.caps}|${s.prestige.generation}|${this.capsExpanded}`;
    if (E.caps.dataset.sig !== sig) {
      E.caps.replaceChildren(...items);
      E.caps.dataset.sig = sig;
    }
    const nextCap = CAPABILITIES[s.caps];
    setHidden(E.capProgress, !nextCap);
    if (!nextCap)
      setText(E.capEta, `End of the capability tree. Every refresh from here needs ${CAPABILITIES[CAPABILITIES.length - 1].name}.`);
    if (nextCap) {
      const prevT = s.caps > 0 ? N.toNumber(tokensForLoss(CAPABILITIES[s.caps - 1].threshold)) : 0;
      const nextT = N.toNumber(tokensForLoss(nextCap.threshold));
      const cur = N.toNumber(s.tokens);
      const a = Math.log10(1 + prevT);
      const b = Math.log10(1 + nextT);
      const frac = Math.min(1, Math.max(0, (Math.log10(1 + cur) - a) / (b - a)));
      E.capBar.style.width = `${(frac * 100).toFixed(1)}%`;
      const rate = N.toNumber(d.trainingRate);
      const left = nextT - cur;
      setText(
        E.capEta,
        rate > 0
          ? `${fmt(left)} tokens to go · ${left / rate < 1 ? "<1s" : "~" + duration(left / rate)} at current rate`
          : `${fmt(left)} tokens to go`,
      );
    }
  }

  private toggleCaps(): void {
    this.capsExpanded = !this.capsExpanded;
    this.updateCaps(this.s, this.d);
  }

  private updateFabricPanel(s: GameState, d: Derived, now: number): void {
    const E = this.el;
    const stage = s.fabric.stage;
    setText(
      E.fabricAside,
      `${designOf(s) ? designOf(s)!.name + ' · ' : ''}${tierLabel(level(s, 'optics'))} · ${STAGES[stage].short}` +
        (stage >= 3 ? ` · ${d.layers.length} switching layers` : stage > 0 ? ` · ${ratio(d.oversub)} oversubscribed` : ''),
    );
    const m = (key: string, text: string, frac: number, color: string) => {
      setText(E[key], text);
      E[key + 'Bar'].style.width = `${Math.min(100, frac * 100).toFixed(1)}%`;
      E[key + 'Bar'].style.background = color;
      E[key].style.color = color;
    };
    m('mHot', d.nTrain > 0 ? pct(d.uRun) : '—', d.uRun, utilColor(d.uRun));
    m('mImb', stage === 0 ? 'n/a' : `+${pct(d.imbalance)}`, d.imbalance / 2, d.imbalance > 0.8 ? '#ff5d5d' : d.imbalance > 0.4 ? '#ffc857' : '#39d98a');
    const cong = 1 - d.phi;
    m('mCong', pct(cong, 1), cong * 2, cong > 0.2 ? '#ff5d5d' : cong > 0.02 ? '#ffc857' : '#39d98a');
    m('mUtil', d.nTrain > 0 ? pct(d.util) : '—', d.util, d.util > 0.95 ? '#39d98a' : d.util > 0.6 ? '#ffc857' : '#ff5d5d');

    // During an incident each meter also shows what it usually reads: which ones moved is the first clue.
    const usual = s.incident ? this.usual : null;
    const was = (key: string, text: string) => {
      setHidden(E[key + 'Usual'], !usual);
      if (usual) setText(E[key + 'Usual'], `usually ${text}`);
    };
    was('mHot', usual ? pct(usual.uRun) : '');
    was('mImb', usual ? `+${pct(usual.imbalance)}` : '');
    was('mCong', usual ? pct(1 - usual.phi, 1) : '');
    was('mUtil', usual ? pct(usual.util) : '');
    this.incidents.update(d, usual, now);
    setHidden(E.bottleneck, !!usual);

    let note = '';
    // Generation 1 names the fix. After that the note gives the symptom, and the fix only if asked.
    const tell = s.prestige.generation === 1 || now < this.hintUntil;
    const priced = (id: string) => {
      const def = UPGRADE_BY_ID[id];
      if (!tell || !def.unlocked(s) || level(s, id) >= def.max(s)) return '';
      return `${def.name(s)} (${money(def.cost(s))})`;
    };
    const sw = stage === 1 ? 'line card' : 'leaf';
    if (d.nTrain <= 0) note = 'No GPUs are training.';
    else if (d.bottleneck === 'compute')
      note = 'Compute-bound: the network has headroom. More GPUs or faster GPUs pay off.';
    else if (d.bottleneck === 'ports') {
      const fix = priced('optics');
      note =
        `Network-bound at the GPU ports: each ${linkLabel(d.linkSpeed)} link is ${pct(d.uPort)} loaded. ` +
        (fix ? `${fix} would fix it; ` : '') +
        (tell ? `${fix ? 'g' : 'G'}radient bucketing and compression help too.` : '');
    } else if (d.hotLevel <= 1) {
      const fix = priced(layerItem(s, 1));
      note =
        `Network-bound in the fabric: the fullest ${sw}'s ${d.uplinksPerSwitch} uplinks are ${pct(d.uFabric)} loaded ` +
        `(${ratio(d.oversub)} oversubscribed, hottest ECMP link +${pct(d.imbalance)}). ` +
        (fix ? `Add a ${fix}, ` : '') +
        (tell ? (fix ? 'rebalance, or move GPUs to serving.' : 'Rebalance, or move GPUs to serving.') : '');
    } else {
      // An upper layer: pods → super-spines, buildings → campus core, …
      const L = d.layers.find((l) => l.level === d.hotLevel)!;
      const child = layerChildName(s, L.level);
      const fix = priced(layerItem(s, L.level));
      const relief = ['hierAllreduce', 'ocs', 'localSgd', 'laserRelay'].map(priced).filter(Boolean)[0];
      note =
        `Network-bound between ${plural(child)}: each ${child}'s ${fmtCount(L.uplinks)} uplinks to the ${plural(layerModuleName(s, L.level))} are ${pct(L.u)} loaded ` +
        `(${ratio(L.oversub)} oversubscribed; ${pct(L.cross)} of its traffic leaves it). ` +
        (tell ? (fix ? `Add a ${fix}` : 'Every plane is installed') + (relief ? `, or cut the traffic: ${relief}.` : '.') : '');
    }
    // What the next fabric stage needs.
    if (stage >= 2 && stage < maxStage(s.prestige.generation)) {
      const next = TOPOLOGY[stage];
      const capNeed = stageCaps(stage + 1);
      if (s.caps < capNeed) note += ` Next fabric stage: ${next.name}, unlocked by ${CAPABILITIES[capNeed - 1].name}.`;
      else if (s.fabric.ports < K.scale.nextAt[stage]) note += ` Next fabric stage: ${next.name}, once you have ${fmtCount(K.scale.nextAt[stage])} ports.`;
    } else if (stage >= 2 && stage < K.scale.maxStage && stage === maxStage(s.prestige.generation)) {
      note += ` Next fabric stage, ${TOPOLOGY[stage].name}, comes with generation ${stageGen(stage + 1)}.`;
    }
    if (level(s, 'admission') > 0 && s.toggles.admission && d.u > d.uOpt) note += ' Admission control is holding offered load at the optimum.';
    setText(E.note, note);
    setHidden(E.hintBtn, tell || d.nTrain <= 0 || d.bottleneck === 'compute');

    reveal(E.rebalanceBtn, stage >= 1);
    const btn = E.rebalanceBtn as HTMLButtonElement;
    btn.disabled = !canRebalance(s);
    setText(btn, s.fabric.rebalanceCooldown > 0 ? `Rebalance (${s.fabric.rebalanceCooldown.toFixed(1)}s)` : s.elephant ? 'Split elephant flow' : 'Rebalance ECMP');

    reveal(E.elephant, !!s.elephant);
    if (s.elephant) setText(E.elephant, `🐘 Elephant flow: +${pct(s.elephant.strength)} imbalance · ${Math.ceil(s.elephant.remaining)}s left`);
    reveal(E.failure, !!s.failure);
    if (s.failure) {
      const lv = s.failure.level ?? 1;
      setText(
        E.failure,
        lv >= 5
          ? `✂ ${lv === 5 ? 'LH' : 'SUB'}${s.failure.module + 1} cut · Splice it now (crew in ${Math.ceil(s.failure.remaining)}s)`
          : `⚠ ${stage === 1 ? 'FM' : 'S'}${s.failure.module + 1} dark · Replace (vendor in ${Math.ceil(s.failure.remaining)}s)`,
      );
    }

    const toggles: [keyof GameState['toggles'], string, string][] = [
      ['autoRebalance', 'autoRebalance', 'Auto-rebalance'],
      ['opsAgent', 'opsAgent', 'Ops agent'],
      ['admission', 'admission', 'Admission control'],
    ];
    const owned = toggles.filter(([, id]) => level(s, id) > 0);
    const blind = !!designFx(s).noTelemetry;
    const sig = owned.map((o) => o[0]).join(',') + (blind ? '|blind' : '');
    if (E.toggles.dataset.sig !== sig) {
      E.toggles.dataset.sig = sig;
      E.toggles.replaceChildren(
        ...owned.map(([key, , label]) => {
          const cb = h('input', { type: 'checkbox' }) as HTMLInputElement;
          cb.checked = s.toggles[key];
          cb.addEventListener('change', () => setToggle(this.s, key, cb.checked));
          cb.dataset.key = key;
          const dead = blind && key !== 'admission';
          cb.disabled = dead;
          return h(
            `label.toggle${dead ? '.dead' : ''}` as 'label',
            { title: dead ? 'Merchant silicon has no link telemetry: this automation can’t see the fabric.' : '' },
            cb,
            label,
            dead ? ' (no telemetry)' : '',
          );
        }),
      );
    }
    for (const cb of E.toggles.querySelectorAll('input')) {
      const key = (cb as HTMLInputElement).dataset.key as keyof GameState['toggles'];
      (cb as HTMLInputElement).checked = s.toggles[key];
    }
  }

  private updatePrestige(s: GameState): void {
    const E = this.el;
    const g = s.prestige.generation;
    const ready = canPrestige(s);
    const nextName = generationName(g + 1);
    reveal(E.prestigeCta, ready);
    if (ready) setText(E.prestigeCta, `Tape out ${nextName} · ×${fmt(prestigeGain(s))} · +${researchGain(s)} pt${researchGain(s) === 1 ? '' : 's'}`);
    this.updateOvertrain(s, ready);
    const gate = gateCapability(g);
    const show = s.caps >= gateCaps(g) - 1 || g > 1;
    reveal(E.prestigeCard, show);
    if (!show) return;
    // An incident is temporary: the case for a refresh is made on the cluster without it.
    const d = this.usual;
    const gain = prestigeGain(s);
    const hw = d.nTrain > 0 ? refreshHardwareGain(s) : 1;
    const waiting = 1 - d.util;
    const accelLeft = level(s, 'accel') < maxAccel(g);
    const sig = `${ready}|${fmt(gain)}|${g}|${Math.round(waiting * 20)}|${hw.toFixed(1)}|${accelLeft}`;
    if (E.prestigeCard.dataset.sig === sig) return;
    E.prestigeCard.dataset.sig = sig;
    // The case for the refresh: is the network what holds this build back?
    let why: HTMLElement;
    if (d.nTrain <= 0) why = h('div.why', {}, 'No GPUs training right now.');
    else if (d.bottleneck !== 'compute' && waiting > 0.05 && level(s, 'optics') < maxOpticsTier(s))
      why = h(
        'div.why.net',
        {},
        `Network-bound: training GPUs wait ${pct(waiting)} of each step. ${tierLabel(level(s, 'optics') + 1)} optics are still available on this switch.`,
      );
    else if (d.bottleneck !== 'compute' && waiting > 0.05)
      why = h(
        'div.why.net',
        {},
        `Network-bound: training GPUs wait ${pct(waiting)} of each step. Re-cabled at ${tierLabel(maxLinkTier(g + 1))}, this build would train ×${hw.toFixed(2)} faster.`,
      );
    else if (accelLeft)
      why = h('div.why', {}, `The network has headroom. Buy the ${accelName(maxAccel(g))}s first: they will fill it.`);
    else why = h('div.why', {}, `The network keeps up with these GPUs (${pct(d.u)} on the hottest link).`);
    E.prestigeCard.replaceChildren(
      h('h2', {}, 'Next switch ASIC', h('span.aside', {}, `Gen ${g} → ${g + 1}`)),
      h('div', {}, h('span.next-name', {}, `${nextName}`), ` · ${generationSummary(g + 1)}`),
      why,
      E.overtrain,
      ready
        ? h('div.big', {}, `×${fmt(s.prestige.multiplier)} → ×${fmt(gain)}`)
        : h('div.hint', {}, `Reach ${gate.name} (L ≤ ${gate.threshold}) to tape out ${nextName}.`),
      h(
        'ul',
        {},
        h(
          'li',
          {},
          `Algorithmic efficiency ×${fmt(refreshGainFactor(s))} this refresh (×${K.prestige.algoGain}, ×${K.prestige.pastGate} per capability past ${gate.name}` +
            `${frontierBonus(s) > 1 ? `, ×${fmt(frontierBonus(s))} from frontier capabilities` : ''}). It speeds training only.`,
        ),
        h('li', {}, `Designs on offer: ${designOffers(s).map((o) => o.name).join(', ')}. You pick one when you tape out.`),
        h('li', {}, `Builds start at ${tierLabel(startLinkTier(g + 1))} with ${accelName(maxAccel(g))}s; the next refresh needs ${gateCapability(g + 1).name}${gateCaps(g + 1) === gateCaps(g) ? ' again (the end of the tree)' : ''}.`),
        h('li', {}, 'Keeps: algorithmic efficiency, research, scheduler firmware, everything you discovered'),
        h('li', {}, 'Resets: GPUs, fabric, money, tokens, upgrades, capabilities'),
      ),
      h('button.btn.primary', { disabled: !ready, onclick: () => this.confirmPrestige() }, ready ? `Tape out ${nextName}` : 'Locked'),
    );
  }

  /** What a refresh pays in research now, and what staying longer would add. */
  private updateOvertrain(s: GameState, ready: boolean): void {
    const E = this.el;
    setHidden(E.overtrain, !ready);
    if (!ready) return;
    const now = researchGain(s);
    const marks = overtrainMarks(s);
    const most = K.research.perRefresh + marks.length;
    if (E.pips.childElementCount !== most) E.pips.replaceChildren(...Array.from({ length: most }, () => h('i')));
    [...E.pips.children].forEach((p, i) => p.classList.toggle('on', i < now));
    setText(E.overtrainText, `Refreshing now pays ${points(now)}. ${this.nextMark(s) || 'That is the most one generation pays.'}`);
  }

  /** "Keep training for one more: 210M tokens to go, about 5m 10s." Empty at the last mark. */
  private nextMark(s: GameState): string {
    const have = N.toNumber(s.tokens);
    const next = overtrainMarks(s).find((m) => m > have);
    if (next === undefined) return '';
    const rate = N.toNumber(this.usual.trainingRate);
    return `Keep training for one more: ${fmt(next - have)} tokens to go${rate > 0 ? `, about ${duration((next - have) / rate)}` : ''}.`;
  }

  private updateResearch(s: GameState): void {
    const E = this.el;
    const { points: have, owned } = s.prestige.research;
    const ownedN = Object.keys(owned).length;
    reveal(E.researchBtn, have > 0 || ownedN > 0 || s.prestige.generation > 1);
    setText(E.researchBtn, have > 0 ? `Research · ${have}` : 'Research');
    E.researchBtn.classList.toggle('attn', RESEARCH.some((r) => researchBlocker(s, r.id) === null));
  }

  private showResearch(): void {
    const m = this.modal(
      'Research',
      researchTree(
        () => this.s,
        (fn) => this.act(fn),
      ),
      h('div.row', {}, h('button.btn', { onclick: () => m.close() }, 'Close')),
    );
    m.box.classList.add('wide');
  }

  /** The generation popover: this generation in detail, then the ones before it. */
  private renderGenPop(): void {
    const s = this.s;
    const E = this.el;
    this.genPopAt = performance.now();
    const g = s.prestige.generation;
    const gate = gateCapability(g);
    const th = themeFor(g);
    const row = (k: string, v: string) => [h('span.k', {}, k), h('span.v', {}, v)];
    const past = s.prestige.history.map((r) => {
      const t = themeFor(r.gen);
      const stats =
        r.time === null
          ? 'Played before generation records were kept.'
          : `${duration(r.time)} · reached ${r.caps ? CAPABILITIES[r.caps - 1].name : 'nothing'} · loss ${r.loss == null ? '?' : lossStr(r.loss)} · left with ×${fmt(r.gainedMult ?? 1)} efficiency`;
      return h(
        'li',
        {},
        h('span.sw', { style: `background:${t.accent};box-shadow:0 0 0 2px ${alpha(t.accent, 0.25)}` }),
        h('span.nm', {}, `Gen ${r.gen} · ${generationName(r.gen)}${r.design ? ` · ${DESIGN_BY_ID[r.design]?.name ?? r.design}` : ''}`),
        h('span.d', {}, generationSummary(r.gen)),
        h('span.st', {}, stats),
      );
    });
    E.genPop.replaceChildren(
      h('h3', { style: `color:${th.accent}` }, `Generation ${g} · ${generationName(g)}`),
      h('div.motto', {}, generationMotto(g)),
      h(
        'div.rows',
        {},
        ...row('Switch ASIC', `${designOf(s)?.name ?? 'Reference design'} · ports up to ${tierLabel(maxOpticsTier(s))}`),
        ...(designOf(s) ? row('Twist', `${designOf(s)!.upside} ${designOf(s)!.downside}`) : []),
        ...row('Accelerator', `${accelName(level(s, 'accel'))}${level(s, 'accel') < maxAccel(g) ? ` → ${accelName(maxAccel(g))} available` : ''}`),
        ...row('Algorithmic eff.', `×${fmt(s.prestige.multiplier)}`),
        ...row('Refresh at', `${gate.name} (L ≤ ${gate.threshold})${s.caps >= gateCaps(g) ? ' ✓' : ''}`),
        ...row('This build', `${duration(s.time)} · loss ${lossStr(this.d.loss)} · ${s.caps} capabilities`),
      ),
      past.length ? h('h4', {}, 'Previous generations') : h('div.motto', {}, 'Your first build. Earlier generations will be listed here.'),
      past.length ? h('ol', {}, ...past) : '',
    );
  }

  // ------------------------------------------------------------ modals

  private modal(title: string, ...body: (Node | string)[]): { close: () => void; box: HTMLElement } {
    const box = h('div.modal', {}, h('h2', {}, title), ...body);
    const back = h('div.modal-back', {}, box);
    const onKey = (e: KeyboardEvent) => {
      const all = document.querySelectorAll('.modal-back');
      if (e.key === 'Escape' && all[all.length - 1] === back) close();
    };
    const close = () => {
      back.remove();
      document.removeEventListener('keydown', onKey);
    };
    back.addEventListener('click', (e) => {
      if (e.target === back) close();
    });
    document.addEventListener('keydown', onKey);
    document.body.append(back);
    return { close, box };
  }

  private confirmPrestige(): void {
    const gain = prestigeGain(this.s);
    const pays = researchGain(this.s);
    const next = this.s.prestige.generation + 1;
    const offers = designOffers(this.s);
    let chosen: AsicDesign | null = null;
    const go = h('button.btn.primary', { disabled: true }, 'Pick a design') as HTMLButtonElement;
    const cards = offers.map((o) => {
      const card = h(
        'button.design-card',
        { type: 'button' },
        h('div.dn', {}, o.name),
        h('div.dp', {}, o.pitch),
        h('div.up', {}, '+ ' + o.upside),
        h('div.down', {}, '− ' + o.downside),
        h('div.play', {}, o.play),
      ) as HTMLButtonElement;
      card.onclick = () => {
        chosen = o;
        for (const c of cards) c.classList.toggle('picked', c === card);
        go.disabled = false;
        go.textContent = `Tape out ${generationName(next)} · ${o.name}`;
      };
      return card;
    });
    go.onclick = () => {
      if (!chosen) return;
      const evs: GameEvent[] = [];
      this.s = prestige(this.s, evs, chosen.id);
      this.handleEvents(evs);
      this.save();
      m.close();
      const g = this.s.prestige.generation;
      this.toast('cap', `Generation ${g} · ${generationName(g)} · ${chosen.name}`, `${chosen.upside} ${chosen.downside}`, chosen.play, 9000);
    };
    const m = this.modal(
      `Tape out ${generationName(next)}?`,
      h('p', {}, generationSummary(next)),
      h('p.msg', {}, h('b', {}, `Pays ${points(pays)} of research.`), ` ${this.nextMark(this.s)}`),
      h('h3.design-h', {}, 'Choose the die. Each design bends the rules for one generation.'),
      h('div.design-grid', {}, ...cards),
      h(
        'p.msg',
        {},
        `Your build resets: GPUs, fabric, money and the model. You keep ×${fmt(gain)} algorithmic efficiency, your research, the scheduler and everything you discovered. ` +
          `To refresh again you'll need ${gateCapability(next).name}.`,
      ),
      h('div.row', {}, go, h('button.btn', { onclick: () => m.close() }, 'Not yet')),
    );
    m.box.classList.add('wide');
  }

  private showSettings(): void {
    this.save();
    const exportArea = h('textarea', { readonly: true }) as HTMLTextAreaElement;
    exportArea.value = exportString(this.s, Date.now());
    const importArea = h('textarea', { placeholder: 'Paste an export string (LR1:...)' }) as HTMLTextAreaElement;
    const msg = h('span.msg');
    const section = (t: string) => h('h3', { style: 'font-size:12px;color:var(--muted);margin:14px 0 6px' }, t);
    const m = this.modal(
      'Menu',
      h('div.msg', {}, `Autosaves every ${K.autosaveSeconds}s to this browser. Offline progress is capped at ${K.offlineCapSeconds / 3600}h.`),
      section('Export'),
      exportArea,
      h(
        'div.row',
        {},
        h(
          'button.btn',
          {
            onclick: async () => {
              exportArea.select();
              try {
                await navigator.clipboard.writeText(exportArea.value);
                setText(msg, 'Copied.');
              } catch {
                const ok = document.execCommand('copy');
                setText(msg, ok ? 'Copied.' : 'Select the text above and copy it.');
              }
            },
          },
          'Copy',
        ),
        msg,
      ),
      section('Import'),
      importArea,
      h(
        'div.row',
        {},
        h(
          'button.btn.primary',
          {
            onclick: () => {
              try {
                const { state } = importString(importArea.value);
                this.s = state;
                this.save();
                m.close();
                this.log('info', 'Save imported.');
              } catch (err) {
                setText(msg, `Import failed: ${(err as Error).message}`);
              }
            },
          },
          'Load save',
        ),
        h('button.btn', { onclick: () => m.close() }, 'Close'),
      ),
      section('Reset progress'),
      h('div.msg', {}, 'Start over from Generation 1 with nothing carried over. Export first if you might want this save back.'),
      h('div.row', {}, h('button.btn.danger', { onclick: () => this.confirmReset(m) }, 'Reset all progress…')),
    );
  }

  private confirmReset(menu: { close: () => void }): void {
    const s = this.s;
    const g = s.prestige.generation;
    const cancel = h('button.btn.primary', { onclick: () => c.close() }, 'Cancel') as HTMLButtonElement;
    const c = this.modal(
      'Reset all progress?',
      h('p', {}, 'Are you sure you want to lose all your progress in this save?'),
      h(
        'p.msg',
        {},
        `Generation ${g} · ${generationName(g)}, ×${fmt(s.prestige.multiplier)} algorithmic efficiency, ${Object.keys(s.prestige.research.owned).length} research projects, ${s.caps} capabilities this build ` +
          `and the records of ${s.prestige.history.length} earlier generation${s.prestige.history.length === 1 ? '' : 's'} will be erased. This can't be undone.`,
      ),
      h(
        'div.row',
        {},
        cancel,
        h(
          'button.btn.danger',
          {
            onclick: () => {
              this.s = initialState((Math.random() * 2 ** 32) >>> 0);
              this.save();
              c.close();
              menu.close();
              this.el.caps.dataset.sig = '';
              this.log('info', 'Progress reset. Generation 1 · ' + generationName(1) + '.');
            },
          },
          'Yes, erase everything',
        ),
      ),
    );
    cancel.focus();
  }

  private showAway(sum: OfflineSummary): void {
    const capped = sum.awaySeconds > sum.seconds + 1;
    const lossNow = lossAt(this.s.tokens);
    const rows: [string, string][] = [
      ['Away', duration(sum.awaySeconds) + (capped ? ` (simulated ${duration(sum.seconds)}, the cap)` : '')],
      ['Tokens trained', '+' + fmt(sum.tokens)],
      ['Loss', `${lossStr(sum.lossBefore)} → ${lossStr(lossNow)}`],
      ['Money earned', '+' + money(sum.money)],
    ];
    if (sum.capabilities.length) rows.push(['Capabilities', sum.capabilities.map((i) => CAPABILITIES[i].name).join(', ')]);
    if (sum.elephants) rows.push(['Elephant flows', String(sum.elephants)]);
    if (sum.incidents) rows.push(['Incidents', `${sum.incidents}, found by on-call`]);
    if (sum.purchases) rows.push(['Ops agent purchases', String(sum.purchases)]);
    if (level(this.s, 'scheduler') === 0) rows.push(['Note', 'No scheduler: training only runs while you click.']);
    const m = this.modal(
      'While you were away',
      h('div.away-grid', {}, ...rows.flatMap(([k, v]) => [h('span.k', {}, k), h('span.v', {}, v)])),
      h('div.row', {}, h('button.btn.primary', { onclick: () => m.close() }, 'Back to work')),
    );
    for (const i of sum.capabilities) {
      const c = CAPABILITIES[i];
      this.log('good', `(offline) Loss ≤ ${c.threshold}: ${c.name}. ${c.reveals}`);
    }
  }
}

function clock(t: number): string {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Kept for console debugging: window.lineRate.buy('gpu', 5)
export function exposeDebug(app: App): void {
  (window as unknown as Record<string, unknown>).lineRate = {
    app,
    buy: (id: string, n = 1) => buy(app.s, id, n),
    give: (m: number) => (app.s.money = N.add(app.s.money, N.of(m))),
    optimalUtilization,
  };
}

/** Log line and toast body when the fabric reaches a stage. */
const STAGE_MESSAGES: Record<number, string> = {
  1: 'Chassis installed. Each line card reaches the others through the fabric modules, and flows are ECMP-hashed across those links — watch for hot links and rebalance.',
  2: 'Leaf-spine fabric online. Every fabric module became a spine; every leaf hashes flows across every spine.',
  3: 'Pods online: your leaf-spine fabric is now pod 1, and super-spine planes join the pods. Click a pod in the fabric view to look inside.',
  4: 'Campus online: buildings of 10 pods, joined by a campus core. Optical circuit switches can take the hashing out of it.',
  5: 'Region online: campuses across a metro on DCI line systems. Round trips cost bandwidth here; local-SGD sync cuts the traffic.',
  6: 'Continent online: regions on long-haul fiber routes. Fiber gets cut: splice it fast, or buy diverse paths.',
  7: 'Planet online: continents on subsea cables. A laser relay constellation adds a path over every ocean.',
};

/** "1 point", "3 points". */
function points(n: number): string {
  return `${n} point${n === 1 ? '' : 's'}`;
}

function plural(x: string): string {
  return x.endsWith('s') ? `${x}es` : `${x}s`;
}

// ---- Day/night demand curve (Cluster split) ----
const DAY_W = 240;
const DAY_H = 26;
const SVG_NS = 'http://www.w3.org/2000/svg';
function dayY(factor: number): number {
  const sw = K.serving.day.swing;
  return DAY_H - 3 - ((factor - (1 - sw)) / (2 * sw)) * (DAY_H - 6);
}

/** 24 hours of demand: night shaded, the curve, and a dot for now. */
function dayCurve(): HTMLElement {
  const D = K.serving.day;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'day-curve');
  svg.setAttribute('viewBox', `0 0 ${DAY_W} ${DAY_H}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const x = (hour: number) => (hour / 24) * DAY_W;
  for (const [a, b] of [
    [0, 6],
    [22, 24],
  ]) {
    const r = document.createElementNS(SVG_NS, 'rect');
    r.setAttribute('class', 'night');
    r.setAttribute('x', String(x(a)));
    r.setAttribute('width', String(x(b) - x(a)));
    r.setAttribute('height', String(DAY_H));
    svg.append(r);
  }
  let d = '';
  for (let i = 0; i <= 48; i++) {
    const hour = i / 2;
    const f = 1 + D.swing * Math.cos((2 * Math.PI * (hour - D.peakHour)) / 24);
    d += `${i ? 'L' : 'M'}${x(hour).toFixed(1)},${dayY(f).toFixed(1)}`;
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('r', '3.5');
  svg.append(dot);
  return svg as unknown as HTMLElement;
}
