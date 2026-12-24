import { buy, endIncident, failuresPossible, rebalance, replaceSwitch, scheduleElephant, scheduleFailure, scheduleIncident, splitElephant } from './actions';
import { designFx } from './defs/designs';
import { incidentsPossible, rollIncident } from './defs/incidents';
import { cutsPossible, gpuUnit, layerItem, portItem, topLevel, upperModules } from './defs/scale';
import { K } from './constants';
import { derive, healthy } from './derive';
import { UPGRADE_BY_ID } from './defs/upgrades';
import { emit, type EventSink } from './events';
import { N } from './num';
import { checkCapabilities, updateReveals } from './progress';
import { nextRandom } from './rng';
import type { GameState } from './state';
import { cloneState, level } from './state';

export { checkCapabilities } from './progress';

const LOSS_HISTORY_MAX = 240;

/**
 * Advance the simulation by dt seconds, mutating `s`. Large dt is split into
 * substeps of at most K.maxStep so live play and offline catch-up integrate
 * the same way.
 */
export function step(s: GameState, dt: number, events?: EventSink): void {
  let left = Math.max(0, dt);
  while (left > 1e-9) {
    const h = Math.min(K.maxStep, left);
    substep(s, h, events);
    left -= h;
  }
}

/** Pure wrapper: returns a new state advanced by dt. */
export function tick(s: GameState, dt: number, events?: EventSink): GameState {
  const next = cloneState(s);
  step(next, dt, events);
  return next;
}

function substep(s: GameState, dt: number, events?: EventSink): void {
  s.time += dt;
  s.totalTime += dt;
  const f = s.fabric;

  const fx = designFx(s);
  // --- ECMP skew drift & rebalancing ---
  if (f.stage >= 1) {
    f.skew = Math.min(1, f.skew + K.skewDriftPerSec * dt);
    f.rebalanceCooldown = Math.max(0, f.rebalanceCooldown - dt);
    if (level(s, 'autoRebalance') > 0 && s.toggles.autoRebalance && !fx.noTelemetry) {
      f.autoRebalanceTimer += dt;
      if (f.autoRebalanceTimer >= K.autoRebalanceInterval) {
        f.autoRebalanceTimer -= K.autoRebalanceInterval;
        rebalance(s, events, true);
      }
    }
  }

  // --- Elephant flows, switch failures ---
  updateElephant(s, dt, events);
  updateFailure(s, dt, events);
  updateIncident(s, dt, events);

  // --- Launch hype decays ---
  if (s.hype > 0) {
    s.hype *= Math.exp(-dt / K.serving.hype.tau);
    if (s.hype < 1e-4) s.hype = 0;
  }

  s.boost = Math.max(0, s.boost - dt);

  // --- Autoscaler: move GPUs between training and serving to track demand ---
  if (level(s, 'autoscaler') > 0 && s.toggles.autoscaler && s.caps >= 1) {
    s.autoscaleTimer += dt;
    if (s.autoscaleTimer >= K.serving.autoscaleInterval) {
      s.autoscaleTimer -= K.serving.autoscaleInterval;
      autoscale(s);
    }
  }

  // --- Production ---
  const d = derive(s);
  if (N.gt(d.trainingRate, N.zero)) {
    const gained = N.mul(d.trainingRate, dt);
    s.tokens = N.add(s.tokens, gained);
    s.lifetimeTokens = N.add(s.lifetimeTokens, gained);
  }
  s.money = N.add(s.money, N.mul(d.income, dt));

  checkCapabilities(s, events);

  // --- Ops agent ---
  if (level(s, 'opsAgent') > 0 && s.toggles.opsAgent && !fx.noTelemetry) {
    s.opsTimer += dt;
    if (s.opsTimer >= 1) {
      s.opsTimer -= 1;
      runOpsAgent(s, events);
    }
  }

  updateReveals(s, events);
  recordLoss(s, d.loss);
}

function updateFailure(s: GameState, dt: number, events?: EventSink): void {
  if (s.failure) {
    s.failure.remaining -= dt;
    if (s.failure.remaining <= 0) replaceSwitch(s, events, false);
    return;
  }
  if (!failuresPossible(s)) return;
  if (s.nextFailureAt < 0) scheduleFailure(s, true);
  if (s.time < s.nextFailureAt || s.incident) return;
  // Which layers can fail: spines (co-packaged optics lasers), long-haul and subsea (cuts).
  const levels: number[] = [];
  if (designFx(s).failures && s.fabric.modules >= 2) levels.push(1);
  if (cutsPossible(s)) for (let L = 5; L <= topLevel(s.fabric.stage); L++) if (upperModules(s, L) >= 2) levels.push(L);
  if (!levels.length) return;
  const L = levels[Math.floor(nextRandom(s) * levels.length)];
  const n = L === 1 ? s.fabric.modules : upperModules(s, L);
  const module = Math.floor(nextRandom(s) * n);
  s.failure = { module, level: L, remaining: L === 1 ? K.failure.duration : K.failure.cutDuration };
  emit(events, { type: 'switchFailed', module, level: L });
}

/** Count down checks and wrong fixes, let on-call find it in the end, and start the next one. */
function updateIncident(s: GameState, dt: number, events?: EventSink): void {
  const inc = s.incident;
  if (inc) {
    inc.age += dt;
    inc.busy = Math.max(0, inc.busy - dt);
    if (inc.checking) {
      inc.checking.left -= dt;
      if (inc.checking.left <= 0) {
        const check = inc.checking.id;
        inc.checks.push(check);
        inc.checking = null;
        emit(events, { type: 'incidentCheck', check });
      }
    }
    inc.remaining -= dt;
    if (inc.remaining <= 0) {
      const kind = inc.kind;
      s.stats.incidentsMissed++;
      endIncident(s);
      emit(events, { type: 'incidentOver', kind, by: 'oncall', bounty: 0, research: 0 });
    }
    return;
  }
  if (!incidentsPossible(s)) return;
  if (s.nextIncidentAt < 0) scheduleIncident(s, true);
  // One mystery at a time: wait for an elephant flow or a dark switch to clear first.
  if (s.time < s.nextIncidentAt || s.elephant || s.failure || s.servingShare >= 1 || level(s, 'scheduler') === 0) return;
  s.incident = rollIncident(s);
  emit(events, { type: 'incident' });
}

function updateElephant(s: GameState, dt: number, events?: EventSink): void {
  if (s.fabric.stage < 1) return;
  if (designFx(s).elephants === false) {
    s.elephant = null;
    return;
  }
  if (s.nextElephantAt < 0) scheduleElephant(s, true);
  const e = s.elephant;
  if (e) {
    e.remaining -= dt;
    if (level(s, 'autoRebalance') > 0 && s.toggles.autoRebalance && !designFx(s).noTelemetry) {
      s.elephantSplitTimer += dt;
      if (s.elephantSplitTimer >= K.elephant.autoSplitInterval) {
        s.elephantSplitTimer -= K.elephant.autoSplitInterval;
        splitElephant(s, events);
      }
    }
    if (s.elephant && s.elephant.remaining <= 0) {
      s.elephant = null;
      s.stats.elephantsExpired++;
      emit(events, { type: 'elephantExpired' });
      scheduleElephant(s, false);
    }
  } else if (s.time >= s.nextElephantAt && !s.incident) {
    const mitigation = K.elephantMitigation[level(s, 'hashing')];
    s.elephant = {
      strength: K.elephant.strength * (1 - mitigation),
      remaining: K.elephant.duration,
      link: Math.floor(nextRandom(s) * 1e6),
    };
    s.elephantSplitTimer = 0;
    emit(events, { type: 'elephantSpawn' });
  }
}

/**
 * Set the serving share to meet demand with a little headroom, within the
 * serving budget. Disaggregated serving slows when the fabric is congested,
 * so iterate a few times. It looks past an incident: chasing slowed serving would
 * take GPUs from training, which is already losing the most.
 */
export function autoscale(s: GameState): void {
  const cap = Math.min(1, Math.max(0, s.servingMax));
  let x = s.servingShare;
  for (let i = 0; i < 4; i++) {
    s.servingShare = x;
    const d = derive(healthy(s));
    x = Math.min(cap, Math.max(0, d.shareNeeded * K.serving.autoscaleHeadroom));
  }
  // Four significant digits, not 0.1% steps: a huge cluster can need 0.01% of its GPUs.
  s.servingShare = x > 0 ? Number(x.toPrecision(4)) : 0;
}

/** Keep ports ahead of GPUs and uplinks ahead of demand, spending at most half the bank per buy. */
export function runOpsAgent(s: GameState, events?: EventSink): void {
  const portId = portItem(s.fabric.stage);
  const cheap = (id: string) => N.gte(N.mul(s.money, 0.5), UPGRADE_BY_ID[id].cost(s));
  if (s.fabric.ports - level(s, 'gpu') <= 2 * gpuUnit(s) && cheap(portId)) buy(s, portId, 1, events);
  if (s.fabric.stage >= 1) {
    // Buying switches doesn't fix an incident, so it looks past one.
    const d = derive(healthy(s));
    // Add a plane at whichever layer runs hottest.
    const upId = d.hotLevel > 0 ? layerItem(s, d.hotLevel) : '';
    if (upId && d.bottleneck === 'fabric' && d.u > d.uOpt * 0.95 && cheap(upId)) buy(s, upId, 1, events);
  }
}

function recordLoss(s: GameState, loss: number): void {
  const t = N.toNumber(s.tokens);
  if (t <= 0) return;
  const x = Math.log10(t);
  const h = s.lossHistory;
  const last = h[h.length - 1];
  // Sample every 0.02 decades of tokens; keeps the chart bounded and resolution-even on log axes.
  if (!last || x - last[0] >= 0.02) {
    h.push([x, loss]);
    if (h.length > LOSS_HISTORY_MAX) {
      // Thin older half to keep the whole curve.
      const thinned = h.filter((_, i) => i % 2 === 0 || i >= h.length / 2);
      s.lossHistory = thinned;
    }
  }
}
