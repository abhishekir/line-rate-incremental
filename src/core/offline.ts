import { K } from './constants';
import type { GameEvent } from './events';
import type { Num } from './num';
import { N } from './num';
import type { GameState } from './state';
import { step } from './tick';

export interface OfflineSummary {
  /** Seconds actually simulated (after the cap). */
  seconds: number;
  /** Seconds the player was away (before the cap). */
  awaySeconds: number;
  tokens: Num;
  money: Num;
  lossBefore: number;
  capabilities: number[];
  elephants: number;
  /** Incidents on-call had to find. */
  incidents: number;
  purchases: number;
}

/**
 * Simulate time spent away in fixed chunks, capped at K.offlineCapSeconds.
 * Mutates `s`. Uses the same step() as live play, so results match.
 */
export function simulateOffline(
  s: GameState,
  awaySeconds: number,
  lossBefore: number,
  chunk = K.offlineChunk,
): OfflineSummary {
  const seconds = Math.max(0, Math.min(awaySeconds, K.offlineCapSeconds));
  const tokens0 = s.tokens;
  const money0 = s.money;
  const events: GameEvent[] = [];
  const capabilities: number[] = [];
  let elephants = 0;
  let incidents = 0;
  let purchases = 0;
  let left = seconds;
  while (left > 0) {
    const dt = Math.min(chunk, left);
    step(s, dt, events);
    left -= dt;
    for (const e of events) {
      if (e.type === 'capability') capabilities.push(e.index);
      else if (e.type === 'elephantSpawn') elephants++;
      else if (e.type === 'incidentOver') incidents++;
      else if (e.type === 'purchase') purchases += e.count;
    }
    events.length = 0;
  }
  return {
    seconds,
    awaySeconds,
    tokens: N.sub(s.tokens, tokens0),
    money: N.sub(s.money, money0),
    lossBefore,
    capabilities,
    elephants,
    incidents,
    purchases,
  };
}
