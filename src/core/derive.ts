import { K } from './constants';
import { designFx } from './defs/designs';
import { demandTierMult, topLevel, upperModules } from './defs/scale';
import { CAPABILITIES } from './defs/capabilities';
import { INCIDENT_BY_ID, incidentHit } from './defs/incidents';
import { researched } from './defs/research';
import { FX } from './defs/upgrades';
import { congestionFactor, lossAt, optimalUtilization } from './formulas';
import type { Num } from './num';
import { N } from './num';
import type { GameState } from './state';
import { level } from './state';

export type Bottleneck = 'compute' | 'ports' | 'fabric';

/** One switching layer: the uplinks from every child (leaf, pod, building, …) to the planes above. */
export interface LayerLoad {
  /** 1 = leaves → spines (or line cards → fabric modules), 2 = pods → super-spines, … */
  level: number;
  /** GPU ports under one child. */
  childPorts: number;
  /** Children installed, and those with GPUs. */
  children: number;
  lit: number;
  /** Planes installed, and how many carry traffic (a dark one counts 0, or ½ with diverse paths). */
  modules: number;
  live: number;
  /** Uplinks from each child: planes × links per plane. */
  uplinks: number;
  /** childPorts / uplinks (0 when no planes). */
  oversub: number;
  /** Share of a child's traffic that leaves it. */
  cross: number;
  /** Offered uplink load of the fullest child, tokens/s-equivalent. */
  load: number;
  /** Raw uplink bandwidth of one child, tokens/s-equivalent. */
  cap: number;
  imbalance: number;
  /** Utilization of the hottest uplink at this layer. */
  u: number;
}

export interface Derived {
  loss: number;
  gpus: number;
  nTrain: number;
  nServe: number;
  /** Per-GPU compute, tokens/s at 100% utilization. */
  gpuRate: number;
  linkSpeed: number;
  /** Tokens/s one link carries at line rate. */
  linkCap: number;
  /** ECMP imbalance: hottest link carries (1 + h) × mean. */
  imbalance: number;
  knee: number;
  congestionK: number;

  // ---- Fabric structure (stage ≥ 1) ----
  /** GPU ports per line card / leaf (stage 0: the whole ToR). */
  portsPerSwitch: number;
  /** Line cards / leaves with at least one GPU. Only these carry traffic. */
  litSwitches: number;
  /** Uplinks from each line card / leaf: modules × links per module. */
  uplinksPerSwitch: number;
  /** portsPerSwitch / uplinksPerSwitch (0 when non-blocking ToR). */
  oversub: number;
  /** Offered fabric load per GPU (training gradients + KV transfers), tokens/s-equivalent. */
  fabricLoadPerGpu: number;
  /** Offered uplink load of the fullest line card / leaf, tokens/s-equivalent. */
  hotSwitchLoad: number;
  /** Raw uplink bandwidth of one line card / leaf, tokens/s-equivalent. */
  switchUplinkCap: number;
  /** Every switching layer, lowest first (empty at the ToR). */
  layers: LayerLoad[];
  /** Level of the hottest layer (0 = none). */
  hotLevel: number;

  /** Training demand (tokens/s if never network-bound). */
  demand: number;
  /** Deliverable training bandwidth at the bottleneck: demand / u. */
  capacity: number;
  bottleneck: Bottleneck;
  /** Utilization of the busiest GPU port. */
  uPort: number;
  /** Utilization of the hottest uplink (incl. ECMP imbalance). */
  uFabric: number;
  /** Offered utilization of the hottest bottleneck link: max(uPort, uFabric). */
  u: number;
  /** Offered utilization after admission control. */
  uRun: number;
  uOpt: number;
  phi: number;
  /** Part of the imbalance the active incident adds, all of it on one uplink. */
  incidentImbalance: number;
  /** Fraction of offered network traffic delivered (1 when compute-bound). */
  delivered: number;
  /** Fraction of training GPU compute actually used. */
  util: number;
  /** Training tokens/s while training runs. */
  throughput: Num;
  /** Tokens/s actually being trained (0 without scheduler). */
  trainingRate: Num;

  // ---- Serving ----
  servingUnlocked: boolean;
  /** Decode batch per serving GPU, capped by KV-cache memory. */
  batch: number;
  /** batch / (batch + batchHalf): decode is memory-bound at small batch. */
  servingEff: number;
  /** Serving ships KV cache over the backend (disaggregated, or a KV-pooling ASIC). */
  kvOnFabric: boolean;
  disagg: boolean;
  /** Tokens/s one serving GPU can produce. */
  servePerGpu: number;
  /** Tokens/s all serving GPUs could produce. */
  servingCapacity: Num;
  /** Tokens/s users want right now. */
  servingDemand: Num;
  /** Tokens/s actually served: min(capacity, demand). */
  servingRate: Num;
  /** Share of serving capacity with no requests (0..1). */
  servingIdle: number;
  /** Share of demand turned away (0..1). */
  servingUnmet: number;
  /** Serving share that would exactly meet demand. */
  shareNeeded: number;
  /** In-game hour (0–24): demand follows the day. */
  hour: number;
  /** Day/night multiplier on demand (1 ± swing). */
  dayFactor: number;
  pricePerToken: Num;
  income: Num;
}

export function computeMult(s: GameState): number {
  return FX.precision[level(s, 'precision')] * FX.kernels[level(s, 'kernels')];
}

export function capIncomeMult(caps: number): number {
  let m = 1;
  for (let i = 0; i < caps && i < CAPABILITIES.length; i++) m *= CAPABILITIES[i].incomeMult;
  return m;
}

/** In-game hour (0–24) and the day/night multiplier on user demand. */
export function timeOfDay(s: GameState): { hour: number; factor: number } {
  const D = K.serving.day;
  const hour = (((D.startHour + (24 * s.totalTime) / D.period) % 24) + 24) % 24;
  return { hour, factor: 1 + D.swing * Math.cos((2 * Math.PI * (hour - D.peakHour)) / 24) };
}

/** The same cluster without its incident: what the meters usually read. */
export function healthy(s: GameState): GameState {
  return s.incident ? { ...s, incident: null } : s;
}

export function capDemandMult(caps: number): number {
  let m = 1;
  for (let i = 0; i < caps && i < CAPABILITIES.length; i++) m *= CAPABILITIES[i].demandMult;
  return m;
}

/** Decode batch per serving GPU: KV-cache sequences that fit in HBM. */
export function servingBatch(s: GameState): number {
  return (
    K.serving.kvSlots *
    FX.batching[level(s, 'batching')] *
    FX.kvcache[level(s, 'kvcache')] *
    FX.hbm[level(s, 'hbm')] *
    FX.kvoffload[level(s, 'kvoffload')] *
    Math.pow(K.prestige.hbmGain, level(s, 'accel')) *
    (designFx(s).batchMult ?? 1)
  );
}

export function derive(s: GameState): Derived {
  const loss = lossAt(s.tokens);
  const gpus = level(s, 'gpu');
  const servingUnlocked = s.caps >= 1;
  const share = servingUnlocked ? s.servingShare : 0;
  const nServe = gpus * share;
  const nTrain = gpus - nServe;

  const gpuRate = K.gpuBaseRate * computeMult(s) * Math.pow(K.prestige.computeGain, level(s, 'accel'));
  // Algorithmic efficiency: carried across generations, it multiplies what each
  // trained token is worth. It touches neither the network nor serving.
  const algo =
    s.prestige.multiplier *
    (researched(s, 'curation') ? K.research.curation : 1) *
    (researched(s, 'synthetic') ? K.research.synthetic : 1) *
    (s.boost > 0 ? K.research.postmortem.boost : 1);
  const linkSpeed = K.linkSpeeds[level(s, 'optics')];
  const linkCap = linkSpeed * K.tokensPerGbps * FX.comm[level(s, 'comm')] * (researched(s, 'errorFeedback') ? K.research.errorFeedback : 1);

  const fx = designFx(s);
  const stage = s.fabric.stage;
  const incident = s.incident ? INCIDENT_BY_ID[s.incident.kind] : null;
  const incidentImbalance = (incident?.imbalance ?? 0) * (researched(s, 'oncall') ? K.research.oncall : 1);
  let imbalance = 0;
  if (stage >= 1) {
    imbalance = K.hashImbalance[level(s, 'hashing')] * (1 + s.fabric.skew) * (fx.imbalanceMult ?? 1);
    if (s.elephant) imbalance += s.elephant.strength;
    imbalance += incidentImbalance;
  }
  const knee = Math.min(0.97, K.congestionKnee[level(s, 'buffers')] + (fx.kneeAdd ?? 0));
  const ck = K.congestionK[level(s, 'ecn')] * (fx.ckMult ?? 1);

  // ---- Serving GPU rate (memory-bound decode) ----
  const batch = servingUnlocked ? servingBatch(s) : 0;
  const servingEff = batch / (batch + K.serving.batchHalf);
  const disagg = level(s, 'disagg') > 0;
  // KV-cache pooling ships KV over the backend even without disaggregation.
  const kvOnFabric = disagg || !!fx.kvPool;
  const decodePerGpu = gpuRate * servingEff * (disagg ? K.serving.disagg.gain : 1);
  const kvLoadPerServer = kvOnFabric ? decodePerGpu * K.serving.disagg.kvTraffic : 0;
  const serveMult =
    (researched(s, 'routing') ? K.research.routing : 1) *
    (researched(s, 'speculative') ? K.research.speculative : 1) *
    (researched(s, 'distilled') ? K.research.distilled : 1);
  // Gradient traffic per training GPU (in-network reduction halves it).
  const gradLoad = gpuRate * (fx.trainTrafficMult ?? 1);

  // ---- Network ----
  // Every GPU port runs at its own load; uplinks of a line card / leaf carry
  // the traffic of the GPUs on it. GPUs fill switches in order, and the split
  // applies on each, so the fullest switch is the hottest. Empty switches'
  // uplinks are dark: they add nothing.
  const fab = K.fabric[Math.min(2, stage)];
  const fabricLoadPerGpu = (1 - share) * gradLoad + share * kvLoadPerServer;
  const uPort = Math.max(nTrain > 0 ? gradLoad : 0, nServe > 0 ? kvLoadPerServer : 0) / linkCap;
  let uFabric = 0;
  let uplinksPerSwitch = 0;
  let oversub = 0;
  let hotSwitchLoad = 0;
  let switchUplinkCap = 0;
  let litSwitches = 1;
  const layers: LayerLoad[] = [];
  let hotLevel = 0;
  // A failed plane takes its links dark (half of them with diverse fiber paths).
  const darkAt = (L: number) =>
    s.failure && (s.failure.level ?? 1) === L ? (L >= 5 && level(s, 'diversePaths') > 0 ? 0.5 : 1) : 0;
  if (stage >= 1) {
    const liveModules = Math.max(0, s.fabric.modules - darkAt(1));
    uplinksPerSwitch = liveModules * fab.linksPerSwitch;
    oversub = uplinksPerSwitch > 0 ? fab.portsPerSwitch / uplinksPerSwitch : Infinity;
    litSwitches = Math.ceil(gpus / fab.portsPerSwitch);
    hotSwitchLoad = Math.min(gpus, fab.portsPerSwitch) * fabricLoadPerGpu;
    switchUplinkCap = uplinksPerSwitch * linkCap * (fx.uplinkMult ?? 1);
    const effCap = switchUplinkCap / (1 + imbalance);
    uFabric = hotSwitchLoad <= 0 ? 0 : effCap > 0 ? hotSwitchLoad / effCap : Infinity;
    layers.push({
      level: 1,
      childPorts: fab.portsPerSwitch,
      children: Math.max(1, Math.ceil(s.fabric.ports / fab.portsPerSwitch)),
      lit: litSwitches,
      modules: s.fabric.modules,
      live: liveModules,
      uplinks: uplinksPerSwitch,
      oversub,
      cross: 1,
      load: hotSwitchLoad,
      cap: switchUplinkCap,
      imbalance,
      u: uFabric,
    });
    hotLevel = 1;
  }
  // Layers above the leaves: only traffic bound for other children climbs,
  // and with one child there is nowhere to go.
  const baseImbalance = stage >= 1 ? K.hashImbalance[level(s, 'hashing')] * (1 + s.fabric.skew) * (fx.imbalanceMult ?? 1) : 0;
  for (let L = 2; L <= topLevel(stage); L++) {
    const def = K.upper[L - 2];
    const modules = upperModules(s, L);
    const live = Math.max(0, modules - darkAt(L));
    const lit = Math.ceil(gpus / def.childPorts);
    let cross = def.cross * (level(s, 'hierAllreduce') > 0 ? 0.6 : 1) * (L >= 4 && level(s, 'localSgd') > 0 ? 0.3 : 1);
    cross *= lit > 1 ? 1 - 1 / lit : 0;
    const capMult =
      def.capMult * (L === 3 && level(s, 'ocs') > 0 ? 1.5 : 1) * (L === 6 && level(s, 'laserRelay') > 0 ? 1.5 : 1) * (fx.uplinkMult ?? 1);
    const uplinks = live * (def.childPorts / 8);
    const cap = uplinks * linkCap * capMult;
    const imb = L === 3 && level(s, 'ocs') > 0 ? 0 : baseImbalance;
    const load = Math.min(gpus, def.childPorts) * fabricLoadPerGpu * cross;
    const uL = load <= 0 ? 0 : cap > 0 ? (load * (1 + imb)) / cap : Infinity;
    layers.push({
      level: L,
      childPorts: def.childPorts,
      children: Math.max(1, Math.ceil(s.fabric.ports / def.childPorts)),
      lit,
      modules,
      live,
      uplinks,
      oversub: uplinks > 0 ? def.childPorts / uplinks : Infinity,
      cross,
      load,
      cap,
      imbalance: imb,
      u: uL,
    });
    if (uL > uFabric) {
      uFabric = uL;
      hotLevel = L;
    }
  }
  const u = Math.max(uPort, uFabric);
  let bottleneck: Bottleneck = uFabric > uPort ? 'fabric' : 'ports';
  if (u < knee) bottleneck = 'compute';

  const uOpt = optimalUtilization(knee, ck);
  const admission = level(s, 'admission') > 0 && s.toggles.admission;
  /** Delivered fraction at offered load x, with admission control if it is on. */
  const deliver = (x: number) => {
    const run = admission ? Math.min(x, uOpt) : x;
    return x > 0 ? (Math.min(run, 1) * congestionFactor(run, knee, ck)) / x : 1;
  };
  let uRun = admission ? Math.min(u, uOpt) : u;
  let phi = congestionFactor(uRun, knee, ck);
  let delivered = deliver(u);
  // A slow GPU holds up training, not the network that serving may use.
  let netDelivered = delivered;
  if (incident) {
    // Load without the incident's own imbalance: the loss is a share of what the cluster usually does.
    const l1 = layers[0];
    const usual = l1 ? (l1.u * (1 + imbalance - incidentImbalance)) / (1 + imbalance) : 0;
    const u0 = Math.max(uPort, usual, ...layers.slice(1).map((l) => l.u));
    const d0 = deliver(u0);
    const { hit, worst } = incidentHit(s);
    const floor = d0 * (1 - worst);
    const collapsed = delivered < floor;
    delivered = Math.max(floor, Math.min(delivered, d0 * (1 - hit)));
    netDelivered = incident.id === 'straggler' ? d0 : delivered;
    // Show the queueing loss that goes with what is delivered. It always rises by at
    // least the incident's hit: the meter going up is the clue.
    if (incident.queues && u > 0) {
      const shown = (delivered * u) / Math.min(uRun, 1);
      const usualPhi = congestionFactor(admission ? Math.min(u0, uOpt) : u0, knee, ck);
      phi = Math.min(collapsed ? shown : Math.min(phi, shown), usualPhi * (1 - hit));
    }
    uRun *= incident.traffic;
  }

  const demand = nTrain * gpuRate;
  const capacity = u > 0 ? demand / u : Infinity;
  const raw = demand * delivered;
  const util = nTrain > 0 ? delivered : 0;
  // Algorithmic efficiency scales delivered work after the compute/fabric min():
  // the hardware generations, not this, decide the network balance.
  const throughput = N.of(raw * algo);
  const trainingRate = level(s, 'scheduler') > 0 ? throughput : N.zero;

  // ---- Serving revenue ----
  // KV transfers over a congested fabric delay first tokens: serving slows with it.
  const servePerGpu = decodePerGpu * serveMult * (kvOnFabric ? netDelivered : 1);
  const servingCap = nServe * servePerGpu;
  const day = timeOfDay(s);
  const userDemand = servingUnlocked
    ? K.serving.demand.d0 *
      Math.pow(8 / loss, K.serving.demand.q) *
      capDemandMult(s.caps) *
      demandTierMult(s.caps) *
      day.factor *
      (1 + s.hype)
    : 0;
  const served = Math.min(servingCap, userDemand);
  const servingIdle = servingCap > 0 ? 1 - served / servingCap : 0;
  const servingUnmet = userDemand > 0 ? 1 - served / userDemand : 0;
  const shareNeeded = servePerGpu > 0 && gpus > 0 ? Math.min(1, userDemand / (servePerGpu * gpus)) : 0;

  const pricePerToken = servingUnlocked
    ? N.of(K.price.p0 * Math.pow(8 / loss, K.price.q) * capIncomeMult(s.caps))
    : N.zero;
  const servingRate = N.of(served);
  const income = N.add(N.of(K.grantIncome), N.mul(servingRate, N.toNumber(pricePerToken)));

  return {
    loss,
    gpus,
    nTrain,
    nServe,
    gpuRate,
    linkSpeed,
    linkCap,
    imbalance,
    knee,
    congestionK: ck,
    portsPerSwitch: fab.portsPerSwitch,
    litSwitches,
    uplinksPerSwitch,
    oversub,
    fabricLoadPerGpu,
    hotSwitchLoad,
    switchUplinkCap,
    layers,
    hotLevel,
    demand,
    capacity,
    bottleneck,
    uPort,
    uFabric,
    u,
    uRun,
    uOpt,
    phi,
    delivered,
    incidentImbalance: stage >= 1 ? incidentImbalance : 0,
    util,
    throughput,
    trainingRate,
    servingUnlocked,
    batch,
    servingEff,
    disagg,
    kvOnFabric,
    servePerGpu,
    servingCapacity: N.of(servingCap),
    servingDemand: N.of(userDemand),
    servingRate,
    servingIdle,
    servingUnmet,
    shareNeeded,
    hour: day.hour,
    dayFactor: day.factor,
    pricePerToken,
    income,
  };
}
