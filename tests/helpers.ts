import { buy, initialState, N, setServingShare, type GameState } from '../src/core';

/** A state with the scheduler and some fabric, for throughput/offline tests. */
export function midGameState(seed = 42): GameState {
  const s = initialState(seed);
  s.money = N.of(1e12);
  s.caps = 2;
  buy(s, 'scheduler');
  for (let i = 0; i < 6; i++) buy(s, 'portLicense');
  buy(s, 'gpu', 7);
  buy(s, 'topology'); // chassis
  buy(s, 'lineCard', 2);
  buy(s, 'gpu', 30);
  buy(s, 'precision');
  setServingShare(s, 0.4);
  s.money = N.of(1000);
  return s;
}
