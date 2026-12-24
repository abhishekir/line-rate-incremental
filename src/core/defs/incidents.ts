/**
 * Incidents: training slows down and the game doesn't say why. The player reads
 * the meters, runs checks (or hovers the fabric), and picks a fix. Each kind
 * leaves its own fingerprint:
 *
 *   kind       hottest link  imbalance  congestion loss  the check that settles it
 *   optic      as usual      as usual   as usual         link errors
 *   straggler  quieter       as usual   as usual         GPU step times
 *   hash       hotter        up         up               uplink spread
 *   incast     as usual      as usual   up               queues & drops
 *   pfc        near silent   as usual   as usual         pause frames
 */
import { K } from '../constants';
import { hash01, nextRandom } from '../rng';
import type { GameState, Incident } from '../state';
import { level } from '../state';
import { designFx } from './designs';
import { researched } from './research';

export type IncidentKind = 'optic' | 'straggler' | 'hash' | 'incast' | 'pfc';
export type CheckId = 'errors' | 'queues' | 'pause' | 'spread' | 'steps';

export interface IncidentDef {
  id: IncidentKind;
  /** What it was, once it is over. */
  name: string;
  /** The fix, as a button. */
  fix: string;
  /** What happens when this fix is tried on something else. */
  wrong: string;
  /** Why it happened and why the fix works. */
  postmortem: string;
  /** First generation it can happen in. */
  fromGen: number;
  /** Share of training throughput lost. */
  hit: number;
  /** Traffic left on the links, relative to usual. */
  traffic: number;
  /** Shows up as queueing: congestion loss. */
  queues?: boolean;
  /** Added to the ECMP imbalance of the leaf uplinks. */
  imbalance?: number;
}

export const INCIDENTS: IncidentDef[] = [
  {
    id: 'optic',
    name: 'Flapping optic',
    fix: 'Replace the optic',
    wrong: 'Swapped an optic. The new one looks just like the old one: it was fine.',
    postmortem:
      'A dying transceiver was corrupting packets. RDMA resends what is lost, and an all-reduce is only done when its last packet lands, so one bad link stalled every GPU.',
    fromGen: 1,
    hit: 0.35,
    traffic: 1,
  },
  {
    id: 'straggler',
    name: 'Straggler GPU',
    fix: 'Drain the slow GPU',
    wrong: 'Drained a GPU and moved its work. Every step still ends just as late.',
    postmortem:
      'One GPU was overheating and had cut its own clock. Training is synchronous: every step waits for the slowest GPU, so the network sat quiet while every other GPU idled. Draining it costs one GPU and gives back the rest.',
    fromGen: 1,
    hit: 0.4,
    traffic: 0.6,
  },
  {
    id: 'hash',
    name: 'Hash polarization',
    fix: 'New hash seed per tier',
    wrong: 'Re-seeded every switch. The flows moved around, and nothing got faster.',
    postmortem:
      'Every switching tier was hashing flows the same way, so flows that shared a path at one tier shared it again at the next. Re-hashing with one new seed moves the pile-up; a different seed per tier breaks it up. More uplinks would mostly have sat empty.',
    fromGen: 1,
    hit: 0.35,
    traffic: 1,
    queues: true,
    imbalance: 1.4,
  },
  {
    id: 'incast',
    name: 'Incast',
    fix: 'Pace the senders',
    wrong: 'Slowed the senders down. They were not the problem, and now they are slower.',
    postmortem:
      'Many GPUs answered one GPU at the same instant and overran its port. Averaged over a second every link had room; for a few microseconds one did not. Pacing spreads the burst out so the queue can drain.',
    fromGen: 2,
    hit: 0.35,
    traffic: 1,
    queues: true,
  },
  {
    id: 'pfc',
    name: 'Pause storm',
    fix: 'Shut the pausing port',
    wrong: 'Shut a port down. Traffic stayed exactly as it was, minus one GPU.',
    postmortem:
      'Lossless Ethernet avoids drops by letting a receiver tell the sender to pause (PFC). A broken NIC never stopped asking, so its switch filled up and paused the switches behind it, and the freeze spread. Nothing drops in a pause storm: that is why it looks like silence.',
    fromGen: 3,
    hit: 0.55,
    traffic: 0.2,
  },
];

export const INCIDENT_BY_ID = Object.fromEntries(INCIDENTS.map((i) => [i.id, i])) as Record<IncidentKind, IncidentDef>;

export interface CheckDef {
  id: CheckId;
  name: string;
  /** What a healthy cluster reads. */
  normal: string;
  /** Read from switch counters (slow without telemetry); step times come from the GPUs. */
  switchSide: boolean;
}

export const CHECKS: CheckDef[] = [
  { id: 'errors', name: 'Link errors', normal: 'none that get past error correction', switchSide: true },
  { id: 'queues', name: 'Queues & drops', normal: 'short queues, no drops', switchSide: true },
  { id: 'pause', name: 'Pause frames', normal: 'none, or a few', switchSide: true },
  { id: 'spread', name: 'Uplink spread', normal: 'no uplink far above the rest', switchSide: true },
  { id: 'steps', name: 'GPU step times', normal: 'all GPUs within 3% of each other', switchSide: false },
];

export const CHECK_BY_ID = Object.fromEntries(CHECKS.map((c) => [c.id, c])) as Record<CheckId, CheckDef>;

/** Incidents need a switched fabric and a model that can read the logs (capability 2). */
export function incidentsPossible(s: GameState): boolean {
  return s.fabric.stage >= 1 && s.caps >= K.incident.fromCaps;
}

/** Kinds that can happen to this build. The fixes on offer are the same list. */
export function incidentPool(s: GameState): IncidentDef[] {
  // A packet-spraying switch doesn't hash flows, so there is nothing to polarize.
  const noHash = designFx(s).imbalanceMult === 0;
  return INCIDENTS.filter((i) => s.prestige.generation >= i.fromGen && !(noHash && i.id === 'hash'));
}

/** Pick a kind (never the last one again) and a place among the training GPUs. */
export function rollIncident(s: GameState): Incident {
  const pool = incidentPool(s).filter((i) => i.id !== s.lastIncident);
  const kind = pool[Math.floor(nextRandom(s) * pool.length)].id;
  const per = K.fabric[Math.min(2, s.fabric.stage)].portsPerSwitch;
  const gpus = level(s, 'gpu');
  // Polarization overloads an uplink of a busy switch: one that is full, if any is.
  const switches = kind === 'hash' ? Math.max(1, Math.floor(gpus / per)) : Math.ceil(gpus / per);
  const sw = Math.floor(nextRandom(s) * switches);
  // Each switch fills with training GPUs first, serving GPUs after. Stay clear of the
  // border, or the autoscaler could turn the faulty GPU into a serving one meanwhile.
  const training = Math.max(1, Math.floor(Math.min(per, gpus - sw * per) * (1 - s.servingShare) * 0.7));
  return {
    kind,
    gpu: sw * per + Math.floor(nextRandom(s) * training),
    plane: Math.floor(nextRandom(s) * Math.max(1, s.fabric.modules)),
    seed: Math.floor(nextRandom(s) * 1e6),
    age: 0,
    remaining: incidentDuration(s),
    checking: null,
    busy: 0,
    checks: [],
    wrong: [],
  };
}

export function incidentDuration(s: GameState): number {
  return K.incident.duration * (researched(s, 'oncall') ? K.research.oncall : 1);
}

/** Share of training throughput the active incident takes: `hit`, up to `worst` on a fabric that was already overloaded. */
export function incidentHit(s: GameState): { hit: number; worst: number } {
  if (!s.incident) return { hit: 0, worst: 0 };
  const ease = researched(s, 'oncall') ? K.research.oncall : 1;
  return { hit: INCIDENT_BY_ID[s.incident.kind].hit * ease, worst: K.incident.worstHit * ease };
}

export function checkSeconds(s: GameState, id: CheckId): number {
  const blind = CHECK_BY_ID[id].switchSide && !!designFx(s).noTelemetry;
  return K.incident.checkTime * (blind ? 2 : 1) * (researched(s, 'runbooks') ? K.research.runbooks : 1);
}

export function wrongFixSeconds(s: GameState): number {
  return K.incident.wrongTime * (researched(s, 'runbooks') ? K.research.runbooks : 1);
}

export interface IncidentPlace {
  gpu: string;
  /** The line card or leaf that GPU plugs into. */
  sw: string;
  /** One of its uplinks. */
  link: string;
}

export function incidentPlace(s: GameState, inc: Incident): IncidentPlace {
  const st = s.fabric.stage;
  const per = K.fabric[Math.min(2, st)].portsPerSwitch;
  const sw = Math.floor(inc.gpu / per);
  const pod = K.ports[3].per;
  // Past leaf-spine, name the way there as the view's breadcrumbs do: building 2 › pod 3 › leaf 7.
  let path = '';
  let rest = inc.gpu;
  for (let L = st - 1; L >= 2; L--) {
    const ports = K.upper[L - 2].childPorts;
    path += `${K.upper[L - 2].child} ${Math.floor(rest / ports) + 1} › `;
    rest %= ports;
  }
  const n = st >= 3 ? sw % (pod / per) : sw;
  const name = `${path}${st === 1 ? 'line card' : 'leaf'} ${n + 1}`;
  const plane = Math.min(inc.plane, Math.max(0, s.fabric.modules - 1)) + 1;
  return {
    gpu: `GPU ${((st >= 3 ? inc.gpu % pod : inc.gpu) + 1).toLocaleString('en-US')} (${name})`,
    sw: name,
    link: `${name} ↔ ${st === 1 ? 'fabric module' : 'spine'} ${plane}`,
  };
}

const int = (x: number) => Math.round(x).toLocaleString('en-US');

/** What the counters at the fault read. Differs between incidents, not between looks at the same one. */
export function faultNumbers(inc: Incident) {
  const r = (k: number) => hash01(inc.seed, k);
  return {
    packetsPerError: int(1500 + r(2) * 3000),
    linkDowns: int(9 + r(3) * 12),
    resent: `${(1 + r(4) * 2).toFixed(1)}%`,
    senders: int(11 + r(5) * 20),
    dropped: `${(2 + r(6) * 3).toFixed(1)}%`,
    pauses: `${int(60 + r(7) * 60)},000`,
    slower: `${(1.6 + r(8) * 0.5).toFixed(1)}×`,
    /** Half the time a healthy counter shows a little harmless noise. */
    noise: r(1) < 0.5,
  };
}

/** What a check reads. Says what the counter shows, never what it means. */
export function checkReading(s: GameState, inc: Incident, check: CheckId): string {
  const at = incidentPlace(s, inc);
  const f = faultNumbers(inc);
  switch (check) {
    case 'errors':
      if (inc.kind === 'optic')
        return `${at.link}: 1 packet in ${f.packetsPerError} arrives corrupted, and the link went down ${f.linkDowns} times this minute.`;
      return f.noise ? `A few bit errors on ${at.link}, all repaired by error correction.` : 'Every link is clean.';
    case 'queues':
      if (inc.kind === 'optic') return `No queue is longer than usual, but ${f.resent} of packets are being sent twice.`;
      if (inc.kind === 'incast')
        return `The port down to ${at.gpu} overflows at every sync: ${f.senders} senders at once, ${f.dropped} dropped. Uplink queues are as usual.`;
      if (inc.kind === 'hash') return `One uplink queue on ${at.sw} overflows and drops. The queues next to it are empty.`;
      if (inc.kind === 'pfc') return `Queues around ${at.sw} are full to the brim, yet nothing drops.`;
      return 'Queues are shorter than usual.';
    case 'pause':
      if (inc.kind === 'pfc') return `${at.gpu} sends pause frames without a break: ${f.pauses} a second.`;
      if (inc.kind === 'incast') return `Short bursts from ${at.sw}, one at every sync, then none.`;
      if (inc.kind === 'hash') return `A few, all toward senders on ${at.sw}.`;
      return f.noise ? 'A handful in the last minute, from different ports.' : 'None.';
    case 'spread':
      if (inc.kind === 'hash')
        return `One uplink of ${at.sw} carries far more than its share: thousands of small flows on the same path, no big one. Its neighbours idle.`;
      if (inc.kind === 'optic') return 'Even on average, but one uplink keeps dropping to zero and coming back.';
      if (inc.kind === 'pfc') return 'Even, with next to nothing moving on any uplink.';
      if (inc.kind === 'straggler') return 'Even. Every uplink goes quiet for a long stretch of each step.';
      return 'Even, and as busy as usual.';
    case 'steps':
      if (inc.kind === 'straggler') return `${at.gpu} needs ${f.slower} as long as the others to compute its part. The rest finish together, then wait.`;
      if (inc.kind === 'incast') return `Every GPU computes on time. The all-reduce then finishes late, last of all on ${at.gpu}.`;
      if (inc.kind === 'pfc') return 'Every GPU computes on time. Then the all-reduce freezes for all of them at once.';
      return 'Every GPU computes on time, then waits for the all-reduce.';
  }
}
