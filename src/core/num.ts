/**
 * Number helpers for resource quantities (tokens, money, costs, rates).
 *
 * Layer 1 uses plain JS doubles. All arithmetic on quantities that can grow
 * without bound goes through these helpers, so a big-number library
 * (break_infinity.js etc.) can be swapped in later by changing this file and
 * the `Num` type. Dimensionless ratios (utilization, imbalance, penalties) stay
 * plain numbers and don't need to use these.
 */
export type Num = number;

export const N = {
  of: (x: number): Num => x,
  zero: 0 as Num,
  one: 1 as Num,
  add: (a: Num, b: Num): Num => a + b,
  sub: (a: Num, b: Num): Num => a - b,
  mul: (a: Num, b: Num | number): Num => a * b,
  div: (a: Num, b: Num | number): Num => a / b,
  pow: (a: Num, e: number): Num => Math.pow(a, e),
  log10: (a: Num): number => Math.log10(a),
  min: (a: Num, b: Num): Num => (a < b ? a : b),
  max: (a: Num, b: Num): Num => (a > b ? a : b),
  gte: (a: Num, b: Num): boolean => a >= b,
  gt: (a: Num, b: Num): boolean => a > b,
  lt: (a: Num, b: Num): boolean => a < b,
  isFinite: (a: Num): boolean => Number.isFinite(a),
  /** Lossy conversion for display / ratios. */
  toNumber: (a: Num): number => a,
  toJSON: (a: Num): number | string => (Number.isFinite(a) ? a : String(a)),
  fromJSON: (v: unknown): Num => {
    if (typeof v === 'number') return v;
    if (typeof v === 'string') return Number(v);
    return 0;
  },
};
