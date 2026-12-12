export type GameEvent =
  | { type: 'capability'; index: number }
  | { type: 'purchase'; id: string; count: number }
  | { type: 'elephantSpawn' }
  | { type: 'elephantKilled'; bounty: number }
  | { type: 'elephantExpired' }
  | { type: 'rebalance'; auto: boolean }
  | { type: 'stage'; stage: number }
  | { type: 'reveal'; key: string }
  | { type: 'prestige'; generation: number; multiplier: number; design: string | null }
  | { type: 'switchFailed'; module: number; level: number }
  | { type: 'switchReplaced'; manual: boolean }
  | { type: 'rebuild'; count: number };

export type EventSink = GameEvent[] | undefined;

export function emit(sink: EventSink, e: GameEvent): void {
  if (sink) sink.push(e);
}
