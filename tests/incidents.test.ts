import { describe, expect, it } from 'vitest';
import {
  applyFix,
  buy,
  CHECKS,
  checkReading,
  checkSeconds,
  deserialize,
  derive,
  healthy,
  incidentHit,
  INCIDENTS,
  incidentPool,
  incidentPlace,
  K,
  N,
  rollIncident,
  serialize,
  startCheck,
  step,
  type CheckId,
  type GameEvent,
  type GameState,
  type Incident,
  type IncidentKind,
} from '../src/core';
import { midGameState } from './helpers';

/** The check that settles each kind. */
const DECIDES: Record<IncidentKind, CheckId> = { optic: 'errors', straggler: 'steps', hash: 'spread', incast: 'queues', pfc: 'pause' };

function incident(kind: IncidentKind, seed = 7): Incident {
  return { kind, gpu: 3, plane: 0, seed, age: 0, remaining: K.incident.duration, checking: null, busy: 0, checks: [], wrong: [] };
}

/** A chassis with enough network and a quiet schedule: nothing happens unless the test makes it. */
function quiet(kind?: IncidentKind): GameState {
  const s = midGameState();
  s.prestige.generation = 3;
  s.levels.optics = 2;
  s.fabric.modules = 8;
  s.nextElephantAt = 1e9;
  s.nextFailureAt = 1e9;
  s.nextIncidentAt = 1e9;
  if (kind) s.incident = incident(kind);
  return s;
}

const training = (s: GameState) => N.toNumber(derive(s).throughput);

describe('incident fingerprints', () => {
  /** Which meters moved, as the player would see it. */
  function signature(kind: IncidentKind): string {
    const s = quiet(kind);
    const now = derive(s);
    const usual = derive(healthy(s));
    const cmp = (a: number, b: number) => (a > b * 1.02 + 1e-3 ? 'up' : a < b * 0.98 - 1e-3 ? 'down' : 'same');
    const quietness = now.uRun < usual.uRun * 0.4 ? 'silent' : cmp(now.uRun, usual.uRun);
    return [quietness, cmp(now.imbalance, usual.imbalance), cmp(1 - now.phi, 1 - usual.phi)].join('/');
  }

  it('each kind moves the meters its own way', () => {
    expect(signature('optic')).toBe('same/same/same');
    expect(signature('straggler')).toBe('down/same/same');
    expect(signature('hash')).toBe('up/up/up');
    expect(signature('incast')).toBe('same/same/up');
    expect(signature('pfc')).toBe('silent/same/same');
  });

  it('queueing incidents always raise congestion loss, on any build, with or without on-call', () => {
    for (const oncall of [false, true])
      for (const kind of ['hash', 'incast'] as const)
        for (const hashing of [0, 3])
          for (const buffers of [0, 2])
            for (const ecn of [0, 2])
              for (const admission of [0, 1])
                for (const optics of [0, 1, 3])
                  for (const modules of [2, 3, 6, 10]) {
                    const s = quiet(kind);
                    Object.assign(s.levels, { hashing, buffers, ecn, admission, optics });
                    s.fabric.modules = modules;
                    if (oncall) s.prestige.research.owned = { runbooks: true, oncall: true };
                    const usual = derive(healthy(s)).phi;
                    const { phi } = derive(s);
                    const at = JSON.stringify({ oncall, kind, hashing, buffers, ecn, admission, optics, modules });
                    expect(phi, at).toBeGreaterThanOrEqual(0);
                    expect(phi, at).toBeLessThanOrEqual(usual * (1 - incidentHit(s).hit) + 1e-9);
                  }
  });

  it('all of them slow training, none by more than the cap', () => {
    for (const { id, hit } of INCIDENTS) {
      const s = quiet(id);
      const lost = 1 - training(s) / training(healthy(s));
      expect(lost, id).toBeGreaterThanOrEqual(hit - 1e-9);
      expect(lost, id).toBeLessThanOrEqual(K.incident.worstHit + 1e-9);
    }
  });

  it('only the deciding check points at the fault in a way no other kind does', () => {
    for (const { id: kind } of INCIDENTS) {
      const s = quiet();
      const at = (k: IncidentKind) => checkReading(s, incident(k), DECIDES[kind]);
      for (const other of INCIDENTS) if (other.id !== kind) expect(at(other.id), `${DECIDES[kind]}: ${kind} vs ${other.id}`).not.toBe(at(kind));
    }
  });

  it('no reading names the cause', () => {
    const s = quiet();
    for (const { id, name } of INCIDENTS)
      for (const c of CHECKS)
        for (const seed of [1, 2, 3, 4]) expect(checkReading(s, incident(id, seed), c.id).toLowerCase()).not.toContain(name.toLowerCase());
  });
});

describe('diagnosing', () => {
  it('a check takes time, runs one at a time, and reads once', () => {
    const s = quiet('optic');
    expect(startCheck(s, 'errors')).toBe(true);
    expect(startCheck(s, 'queues')).toBe(false);
    const evs: GameEvent[] = [];
    step(s, checkSeconds(s, 'errors') + 0.5, evs);
    expect(s.incident!.checks).toEqual(['errors']);
    expect(evs).toContainEqual({ type: 'incidentCheck', check: 'errors' });
    expect(startCheck(s, 'errors')).toBe(false);
    expect(startCheck(s, 'queues')).toBe(true);
  });

  it('the right fix pays the bounty and restores training', () => {
    const s = quiet('hash');
    const usual = derive(healthy(s));
    const money = N.toNumber(s.money);
    const evs: GameEvent[] = [];
    expect(applyFix(s, 'hash', evs)).toBe(true);
    expect(s.incident).toBeNull();
    expect(training(s)).toBeCloseTo(N.toNumber(usual.throughput), 6);
    expect(N.toNumber(s.money) - money).toBeCloseTo(N.toNumber(usual.income) * K.incident.bountySeconds[0], 3);
    expect(evs.find((e) => e.type === 'incidentOver')).toMatchObject({ kind: 'hash', by: 'player', research: 1 });
  });

  it('a wrong fix ties up the crew, shrinks the bounty and earns no research', () => {
    const s = quiet('incast');
    expect(applyFix(s, 'optic')).toBe(false);
    expect(s.incident!.busy).toBe(K.incident.wrongTime);
    expect(applyFix(s, 'incast'), 'crew is busy').toBe(false);
    expect(startCheck(s, 'queues'), 'crew is busy').toBe(false);
    step(s, K.incident.wrongTime + 0.5);
    expect(applyFix(s, 'optic'), 'already ruled out').toBe(false);
    const income = N.toNumber(derive(healthy(s)).income);
    const money = N.toNumber(s.money);
    expect(applyFix(s, 'incast')).toBe(true);
    expect((N.toNumber(s.money) - money) / income).toBeCloseTo(K.incident.bountySeconds[1], 6);
    expect(s.prestige.research.points).toBe(0);
  });

  it('only the first first-try diagnosis of a kind pays a research point', () => {
    const s = quiet('optic');
    applyFix(s, 'optic');
    expect(s.prestige.research.points).toBe(1);
    s.incident = incident('optic');
    applyFix(s, 'optic');
    expect(s.prestige.research.points).toBe(1);
    expect(s.prestige.diagnosed).toEqual({ optic: 2 });
    s.incident = incident('straggler');
    applyFix(s, 'straggler');
    expect(s.prestige.research.points).toBe(2);
  });

  it('on-call ends it in the end, without a bounty', () => {
    const s = quiet('straggler');
    const evs: GameEvent[] = [];
    step(s, K.incident.duration + 1, evs);
    expect(s.incident).toBeNull();
    expect(s.stats.incidentsMissed).toBe(1);
    expect(evs.find((e) => e.type === 'incidentOver')).toMatchObject({ by: 'oncall', bounty: 0, research: 0 });
  });

  it('an unfinished diagnosis survives a save', () => {
    const s = quiet('pfc');
    startCheck(s, 'pause');
    applyFix(s, 'optic');
    expect(deserialize(serialize(s, 0)).state).toEqual(s);
  });
});

describe('when incidents happen', () => {
  it('later generations add kinds; a packet-spraying switch cannot polarize', () => {
    const s = quiet();
    const kinds = () => incidentPool(s).map((i) => i.id);
    s.prestige.generation = 1;
    expect(kinds()).toEqual(['optic', 'straggler', 'hash']);
    s.prestige.generation = 2;
    expect(kinds()).toContain('incast');
    s.prestige.generation = 3;
    expect(kinds()).toContain('pfc');
    s.prestige.design = 'spray';
    expect(kinds()).not.toContain('hash');
  });

  it('never the same kind twice running, always at a training GPU', () => {
    const s = quiet();
    const per = K.fabric[1].portsPerSwitch;
    for (let i = 0; i < 200; i++) {
      const inc = rollIncident(s);
      expect(inc.kind).not.toBe(s.lastIncident);
      expect(inc.gpu).toBeLessThan(s.levels.gpu);
      const onSwitch = Math.min(per, s.levels.gpu - Math.floor(inc.gpu / per) * per);
      expect(inc.gpu % per).toBeLessThan(Math.max(1, onSwitch * (1 - s.servingShare)));
      expect(incidentPlace(s, inc).gpu).toMatch(/^GPU \d+ \(line card \d+\)$/);
      s.lastIncident = inc.kind;
    }
  });

  it('polarization sits at a full switch: a half-empty one has no uplink to overload', () => {
    const s = quiet();
    const per = K.fabric[1].portsPerSwitch;
    s.levels.gpu = 2 * per + 3;
    let seen = 0;
    for (let i = 0; i < 200; i++) {
      const inc = rollIncident(s);
      if (inc.kind !== 'hash') continue;
      seen++;
      expect(inc.gpu).toBeLessThan(2 * per);
    }
    expect(seen).toBeGreaterThan(20);
  });

  it('waits for an elephant flow, and an elephant waits for it', () => {
    const s = quiet();
    s.nextIncidentAt = s.time;
    s.elephant = { strength: 0.5, remaining: 5, link: 0 };
    step(s, 2);
    expect(s.incident).toBeNull();
    s.elephant = null;
    step(s, 0.5);
    expect(s.incident).not.toBeNull();
    s.nextElephantAt = s.time;
    step(s, 2);
    expect(s.elephant).toBeNull();
  });

  it('the autoscaler ignores it: moving GPUs to serving would only deepen the loss', () => {
    const play = (kind?: IncidentKind) => {
      const s = quiet(kind);
      s.caps = 3;
      s.fabric.modules = 12;
      s.fabric.ports = K.ports[1].max;
      s.levels.gpu = 96;
      // KV cache over the fabric: a pause storm slows serving too.
      Object.assign(s.levels, { autoscaler: 1, batching: 1, kvcache: 2, disagg: 1 });
      s.servingMax = 0.6;
      s.servingShare = 0.05;
      step(s, 60);
      return s;
    };
    const calm = play();
    const storm = play('pfc');
    expect(storm.incident).not.toBeNull();
    expect(calm.servingShare).toBeGreaterThan(0.05);
    expect(calm.servingShare).toBeLessThan(0.6);
    // At most the calm run's share: a model that trained less has fewer users.
    expect(storm.servingShare).toBeLessThanOrEqual(calm.servingShare);
    expect(training(storm) / training(calm)).toBeGreaterThan(1 - K.incident.worstHit);
  });

  it('a new fabric stage clears it', () => {
    const s = quiet('optic');
    s.money = N.of(1e12);
    s.caps = 4;
    s.fabric.ports = K.ports[1].max;
    s.levels.gpu = K.ports[1].max;
    const stage = s.fabric.stage;
    buy(s, 'topology');
    expect(s.fabric.stage).toBe(stage + 1);
    expect(s.incident).toBeNull();
  });
});
