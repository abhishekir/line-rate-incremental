import { K } from './constants';
import { CAPABILITIES } from './defs/capabilities';
import { FX } from './defs/upgrades';
import { congestionFactor, lossAt, optimalUtilization } from './formulas';
import type { Num } from './num';
import { N } from './num';
import type { GameState } from './state';
import { level } from './state';

export type Bottleneck = 'compute' | 'ports' | 'fabric';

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
  /** Training demand (tokens/s if never network-bound). */
  demand: number;
  /** Aggregate deliverable bandwidth at the bottleneck, in tokens/s. */
  capacity: number;
  bottleneck: Bottleneck;
  /** Offered utilization of the hottest bottleneck link. */
  u: number;
  /** Offered utilization after admission control. */
  uRun: number;
  uOpt: number;
  phi: number;
  /** Fraction of training GPU compute actually used. */
  util: number;
  /** Training tokens/s while training runs. */
  throughput: Num;
  /** Tokens/s actually being trained (0 without scheduler). */
  trainingRate: Num;
  pricePerToken: Num;
  income: Num;
  servingRate: Num;
  servingUnlocked: boolean;
}

export function computeMult(s: GameState): number {
  return FX.precision[level(s, 'precision')] * FX.kernels[level(s, 'kernels')];
}

export function capIncomeMult(caps: number): number {
  let m = 1;
  for (let i = 0; i < caps && i < CAPABILITIES.length; i++) m *= CAPABILITIES[i].incomeMult;
  return m;
}

export function derive(s: GameState): Derived {
  const loss = lossAt(s.tokens);
  const gpus = level(s, 'gpu');
  const servingUnlocked = s.caps >= 1;
  const share = servingUnlocked ? s.servingShare : 0;
  const nServe = gpus * share;
  const nTrain = gpus - nServe;

  const gpuRate = K.gpuBaseRate * computeMult(s);
  const genMult = s.prestige.multiplier;
  const linkSpeed = K.linkSpeeds[level(s, 'optics')];
  const linkCap = linkSpeed * K.tokensPerGbps * FX.comm[level(s, 'comm')];

  const stage = s.fabric.stage;
  const hashTier = level(s, 'hashing');
  let imbalance = 0;
  if (stage >= 1) {
    imbalance = K.hashImbalance[hashTier] * (1 + s.fabric.skew);
    if (s.elephant) imbalance += s.elephant.strength;
  }
  const knee = K.congestionKnee[level(s, 'buffers')];
  const ck = K.congestionK[level(s, 'ecn')];

  const demand = nTrain * gpuRate;
  const portCap = nTrain * linkCap;
  const fabricCap = stage === 0 ? Infinity : (s.fabric.uplinks * linkCap) / (1 + imbalance);
  let capacity: number;
  let bottleneck: Bottleneck;
  if (fabricCap < portCap) {
    capacity = fabricCap;
    bottleneck = 'fabric';
  } else {
    capacity = portCap;
    bottleneck = 'ports';
  }

  const u = capacity > 0 ? demand / capacity : 0;
  const uOpt = optimalUtilization(knee, ck);
  const admission = level(s, 'admission') > 0 && s.toggles.admission;
  const uRun = admission ? Math.min(u, uOpt) : u;
  const phi = congestionFactor(uRun, knee, ck);
  const raw = capacity > 0 ? Math.min(uRun, 1) * capacity * phi : 0;
  if (u < knee) bottleneck = 'compute';
  const util = demand > 0 ? raw / demand : 0;
  // The generation multiplier scales delivered work, after the compute/fabric min(),
  // so the network balance of a run is the same in every generation.
  const thr = raw * genMult;

  const pricePerToken = servingUnlocked
    ? N.of(K.price.p0 * Math.pow(8 / loss, K.price.q) * capIncomeMult(s.caps) * FX.serving[level(s, 'serving')])
    : N.zero;
  const servingRate = N.of(nServe * gpuRate * genMult);
  const income = N.add(N.of(K.grantIncome), N.mul(servingRate, N.toNumber(pricePerToken)));

  const throughput = N.of(thr);
  const trainingRate = level(s, 'scheduler') > 0 ? throughput : N.zero;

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
    demand,
    capacity,
    bottleneck,
    u,
    uRun,
    uOpt,
    phi,
    util,
    throughput,
    trainingRate,
    pricePerToken,
    income,
    servingRate,
    servingUnlocked,
  };
}
