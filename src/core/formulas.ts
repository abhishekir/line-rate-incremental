import { K } from './constants';
import type { Num } from './num';
import { N } from './num';

/**
 * L(T) = Linf + A * (1 + T/T0)^-alpha.
 * For T >> T0 this is the plain power law Linf + A' * T^-alpha with A' = A * T0^alpha;
 * T0 sets the token scale and keeps L(0) = Linf + A finite (≈ ln(vocab) ≈ 11).
 */
export function lossAt(tokens: Num, p = K.loss): number {
  const t = Math.max(0, N.toNumber(tokens));
  return p.Linf + p.A * Math.pow(1 + t / p.T0, -p.alpha);
}

/** Inverse of lossAt: tokens needed to reach loss L (Infinity if L <= Linf). */
export function tokensForLoss(L: number, p = K.loss): Num {
  if (L <= p.Linf) return N.of(Infinity);
  const x = (L - p.Linf) / p.A;
  if (x >= 1) return N.zero;
  return N.of((Math.pow(x, -1 / p.alpha) - 1) * p.T0);
}

/** Tail-latency penalty for synchronous all-reduce once links run hot. */
export function congestionFactor(u: number, knee: number, k: number): number {
  const x = Math.max(0, u - knee);
  return 1 / (1 + k * x * x);
}

/**
 * Offered utilization that maximizes delivered throughput min(u,1)·phi(u).
 * For u <= 1 the optimum of u/(1+k(u-knee)^2) is sqrt(knee^2 + 1/k); beyond 1 more load only hurts.
 */
export function optimalUtilization(knee: number, k: number): number {
  return Math.min(1, Math.sqrt(knee * knee + 1 / k));
}

/** Delivered fraction of fabric capacity at offered utilization u. */
export function deliveredFraction(u: number, knee: number, k: number): number {
  return Math.min(u, 1) * congestionFactor(u, knee, k);
}

/** Permanent multiplier from lifetime tokens: 1 + a * max(0, log10(T) - b). */
export function prestigeMultiplier(lifetimeTokens: Num, bonus = 1): number {
  const lg = N.toNumber(lifetimeTokens) > 0 ? N.log10(lifetimeTokens) : 0;
  return 1 + K.prestige.a * bonus * Math.max(0, lg - K.prestige.b);
}

/** Geometric cost: base * growth^n. */
export function geoCost(base: number, growth: number, n: number): Num {
  return N.mul(N.of(base), Math.pow(growth, n));
}

/** Total cost of buying `count` more starting at purchase index n. */
export function geoCostBulk(base: number, growth: number, n: number, count: number): Num {
  if (count <= 0) return N.zero;
  if (growth === 1) return N.of(base * count);
  return N.of((base * Math.pow(growth, n) * (Math.pow(growth, count) - 1)) / (growth - 1));
}

/** Max count affordable with `money` starting at purchase index n. */
export function geoMaxAffordable(base: number, growth: number, n: number, money: Num): number {
  const m = N.toNumber(money);
  const first = base * Math.pow(growth, n);
  if (m < first) return 0;
  if (growth === 1) return Math.floor(m / base);
  return Math.floor(Math.log((m * (growth - 1)) / first + 1) / Math.log(growth));
}
