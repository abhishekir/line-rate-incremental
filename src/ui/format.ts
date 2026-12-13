import type { Num } from '../core';
import { N } from '../core';

const SUFFIXES = ['', 'K', 'M', 'B', 'T', 'Qa', 'Qi', 'Sx', 'Sp', 'Oc', 'No', 'Dc'];

/** 1234 → "1.23K", 1e40 → "1.00e40". */
export function fmt(x: Num | number, digits = 3): string {
  const v = typeof x === 'number' ? x : N.toNumber(x);
  if (!Number.isFinite(v)) return v > 0 ? '∞' : '—';
  const a = Math.abs(v);
  if (a < 1000) {
    if (a === 0) return '0';
    if (a < 10) return v.toFixed(digits - 1).replace(/\.?0+$/, '') || '0';
    if (a < 100) return v.toFixed(Math.max(0, digits - 2)).replace(/\.0+$/, '');
    return v.toFixed(0);
  }
  const tier = Math.floor(Math.log10(a) / 3);
  if (tier < SUFFIXES.length) {
    const scaled = v / Math.pow(1000, tier);
    const s = Math.abs(scaled) < 10 ? scaled.toFixed(2) : Math.abs(scaled) < 100 ? scaled.toFixed(1) : scaled.toFixed(0);
    return s + SUFFIXES[tier];
  }
  const e = Math.floor(Math.log10(a));
  return `${(v / Math.pow(10, e)).toFixed(2)}e${e}`;
}

export const money = (x: Num | number) => '$' + fmt(x);
export const pct = (x: number, d = 0) => `${(x * 100).toFixed(d)}%`;

export function duration(sec: number): string {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export function signedPct(x: number): string {
  if (!Number.isFinite(x)) return '';
  const p = x * 100;
  const a = Math.abs(p);
  const sign = p >= 0 ? '+' : '−';
  // Small changes keep two decimals; tinier ones say so rather than round to 0.
  if (a > 0 && a < 0.01) return `${sign}<0.01%`;
  const s = a >= 10 ? a.toFixed(0) : a >= 0.1 ? a.toFixed(1) : a.toFixed(2);
  return `${sign}${s}%`;
}
