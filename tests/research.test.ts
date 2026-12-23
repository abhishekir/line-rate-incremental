import { describe, expect, it } from 'vitest';
import {
  applyFix,
  BRANCHES,
  buyResearch,
  checkSeconds,
  derive,
  gateCapability,
  healthy,
  incidentDuration,
  initialState,
  K,
  level,
  migrate,
  N,
  overtrainMarks,
  prestige,
  RESEARCH,
  RESEARCH_BY_ID,
  researchBlocker,
  researchGain,
  serialize,
  startLinkTier,
  step,
  tokensForLoss,
  UPGRADE_BY_ID,
  type GameState,
} from '../src/core';
import { midGameState } from './helpers';

/** A build standing exactly at its gate. */
function atGate(gen = 1): GameState {
  const s = midGameState();
  s.prestige.generation = gen;
  s.caps = 5 + gen;
  s.tokens = N.of(tokensForLoss(gateCapability(gen).threshold));
  return s;
}

const own = (s: GameState, ...ids: string[]) => {
  s.prestige.research.owned = Object.fromEntries(ids.map((id) => [id, true]));
  return s;
};
const before = (id: string): string[] => {
  const up = RESEARCH_BY_ID[id].needs;
  return up ? [...before(up), up] : [];
};

describe('research points', () => {
  it('a refresh at the gate pays one point, and one more at each overtraining mark', () => {
    const s = atGate();
    expect(researchGain(s)).toBe(K.research.perRefresh);
    overtrainMarks(s).forEach((m, i) => {
      s.tokens = N.of(m * 0.999);
      expect(researchGain(s)).toBe(K.research.perRefresh + i);
      s.tokens = N.of(m);
      expect(researchGain(s)).toBe(K.research.perRefresh + i + 1);
    });
    s.caps = 1;
    expect(researchGain(s), 'no refresh, no points').toBe(0);
  });

  it('points, research and diagnoses carry through a refresh', () => {
    const s = own(atGate(), 'curation', 'warmStart');
    s.prestige.research.points = 4;
    s.prestige.diagnosed = { optic: 2 };
    s.tokens = N.of(overtrainMarks(s)[1]);
    const t = prestige(s);
    expect(t.prestige.research).toEqual({ points: 4 + 3, owned: { curation: true, warmStart: true } });
    expect(t.prestige.diagnosed).toEqual({ optic: 2 });
    expect(t.incident).toBeNull();
    expect(t.boost).toBe(0);
  });

  it('older saves get the points their refreshes would have paid', () => {
    const env = JSON.parse(serialize(initialState(1), 0));
    env.v = 3;
    env.state.prestige.generation = 5;
    delete env.state.prestige.research;
    expect((migrate(env) as GameState).prestige.research).toEqual({ points: 4, owned: {} });
  });
});

describe('the research tree', () => {
  it('is a chain of three per branch, bought in order for points', () => {
    for (const b of BRANCHES) expect(RESEARCH.filter((r) => r.branch === b.id).map((r) => r.cost)).toEqual(K.research.costs);
    const s = initialState(1);
    expect(researchBlocker(s, 'warmStart')).toBe('Not enough points');
    s.prestige.research.points = 4;
    expect(researchBlocker(s, 'curation')).toBe('Needs Warm start');
    expect(buyResearch(s, 'curation')).toBe(false);
    expect(buyResearch(s, 'warmStart')).toBe(true);
    expect(buyResearch(s, 'curation')).toBe(true);
    expect(s.prestige.research.points).toBe(0);
    expect(researchBlocker(s, 'curation')).toBe('Done');
  });

  /** What each node must change, as a ratio of with ÷ without (its predecessors owned in both). */
  const ratio = (id: string, f: (s: GameState) => number, make: () => GameState = midGameState) =>
    f(own(make(), ...before(id), id)) / f(own(make(), ...before(id)));
  const R = K.research;
  const train = (s: GameState) => N.toNumber(derive(s).throughput);

  it('training: curation and synthetic data multiply training, not traffic', () => {
    expect(ratio('curation', train)).toBeCloseTo(R.curation, 6);
    expect(ratio('synthetic', train)).toBeCloseTo(R.synthetic, 6);
    expect(ratio('synthetic', (s) => derive(s).u)).toBeCloseTo(1, 6);
  });

  it('network: cabling cuts fabric prices, error feedback lightens the links', () => {
    for (const id of ['lineCard', 'fabricModule', 'optics']) expect(ratio('cabling', (s) => N.toNumber(UPGRADE_BY_ID[id].cost(s))), id).toBeCloseTo(R.cabling, 6);
    expect(ratio('cabling', (s) => N.toNumber(UPGRADE_BY_ID.gpu.cost(s)))).toBe(1);
    expect(ratio('errorFeedback', (s) => derive(s).u)).toBeCloseTo(1 / R.errorFeedback, 6);
  });

  it('serving: each node lets a GPU answer more', () => {
    for (const id of ['routing', 'speculative', 'distilled'] as const)
      expect(ratio(id, (s) => N.toNumber(derive(s).servingCapacity)), id).toBeCloseTo(R[id], 6);
  });

  it('operations: faster checks, milder incidents, and a boost for a first-try diagnosis', () => {
    expect(ratio('runbooks', (s) => checkSeconds(s, 'errors'))).toBe(R.runbooks);
    expect(ratio('oncall', incidentDuration)).toBe(R.oncall);
    const hurt = (s: GameState) => {
      s.incident = { kind: 'optic', gpu: 1, plane: 0, seed: 1, age: 0, remaining: 60, checking: null, busy: 0, checks: [], wrong: [] };
      return 1 - train(s) / train(healthy(s));
    };
    expect(ratio('oncall', hurt)).toBeCloseTo(R.oncall, 6);
    const s = own(midGameState(), 'runbooks', 'oncall', 'postmortems');
    const usual = train(s);
    hurt(s);
    applyFix(s, 'optic');
    expect(train(s) / usual).toBeCloseTo(R.postmortem.boost, 6);
    s.nextElephantAt = s.nextIncidentAt = 1e9;
    step(s, R.postmortem.seconds + 1);
    expect(s.boost).toBe(0);
  });

  it('head starts apply at once and at every refresh', () => {
    const s = initialState(1);
    s.prestige.research.points = 2;
    buyResearch(s, 'warmStart');
    buyResearch(s, 'preplumbed');
    step(s, 0.25);
    expect(s.caps).toBe(R.warmCaps);
    expect(level(s, 'optics')).toBe(startLinkTier(1) + 1);
    const t = prestige(own(atGate(), 'warmStart', 'preplumbed'), undefined, null);
    step(t, 0.25);
    expect(t.caps).toBe(R.warmCaps);
    expect(level(t, 'optics')).toBe(startLinkTier(2) + 1);
  });
});
