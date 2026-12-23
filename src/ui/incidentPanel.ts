/**
 * The incident panel under the fabric: what the player knows, the checks they
 * can run, and the fixes they can try. It never says what is wrong until the
 * incident is over.
 */
import {
  applyFix,
  CHECKS,
  CHECK_BY_ID,
  checkReading,
  checkSeconds,
  incidentPool,
  INCIDENT_BY_ID,
  N,
  startCheck,
  type CheckId,
  type Derived,
  type GameEvent,
  type GameState,
  type IncidentKind,
} from '../core';
import { h, reveal, setHidden, setText } from './dom';
import { duration, money, pct } from './format';

/** How long a postmortem stays up if nobody dismisses it. */
const POSTMORTEM_MS = 60_000;

export class IncidentPanel {
  readonly root = h('section.incident.hidden', { 'aria-label': 'Incident' });
  private key = '';
  private title = h('b');
  private timer = h('span.aside');
  // Announced as they change; the panel itself isn't, or the countdown would be read out every second.
  private status = h('div.inc-status', { 'aria-live': 'polite' });
  private readings = h('ul.inc-readings', { 'aria-live': 'polite' });
  private checkBtns = new Map<CheckId, HTMLButtonElement>();
  private fixBtns = new Map<IncidentKind, HTMLButtonElement>();
  private closeAt = 0;

  constructor(
    private getState: () => GameState,
    private act: (fn: (evs: GameEvent[]) => unknown) => void,
  ) {}

  update(d: Derived, usual: Derived | null, now: number): void {
    const s = this.getState();
    const inc = s.incident;
    if (!inc || !usual) {
      if (this.key || (this.closeAt > 0 && now > this.closeAt)) this.close();
      return;
    }
    const key = `${inc.seed}|${inc.kind}`;
    if (key !== this.key) this.open(s, key);
    const was = N.toNumber(usual.throughput);
    const lost = was > 0 ? 1 - N.toNumber(d.throughput) / was : 0;
    setText(this.title, `Training is ${pct(lost)} slower than usual`);
    setText(this.timer, `on-call will find it in ${duration(Math.ceil(inc.remaining))}`);
    const busy = inc.busy > 0;
    for (const [id, b] of this.checkBtns) {
      const running = inc.checking?.id === id;
      const done = inc.checks.includes(id);
      b.disabled = busy || done || !!inc.checking;
      b.classList.toggle('running', running);
      b.classList.toggle('done', done);
      setText(b, running ? `${CHECK_BY_ID[id].name}… ${Math.ceil(inc.checking!.left)}s` : CHECK_BY_ID[id].name);
    }
    for (const [id, b] of this.fixBtns) {
      b.disabled = busy || inc.wrong.includes(id);
      b.classList.toggle('done', inc.wrong.includes(id));
    }
    const last = inc.wrong[inc.wrong.length - 1] as IncidentKind | undefined;
    setHidden(this.status, !last);
    if (last) setText(this.status, INCIDENT_BY_ID[last].wrong + (busy ? ` The crew is back in ${Math.ceil(inc.busy)}s.` : ''));
    for (let i = this.readings.children.length; i < inc.checks.length; i++) {
      const id = inc.checks[i] as CheckId;
      this.readings.append(
        h('li', {}, h('b', {}, CHECK_BY_ID[id].name), h('span', {}, checkReading(s, inc, id)), h('small', {}, `Healthy: ${CHECK_BY_ID[id].normal}.`)),
      );
    }
  }

  /** The incident is over: say what it was and why the fix works. */
  postmortem(kind: IncidentKind, by: 'player' | 'oncall', bounty: number, research: number, now: number): void {
    const def = INCIDENT_BY_ID[kind];
    const how =
      by === 'player'
        ? `You found it.${bounty > 0 ? ` Bounty: ${money(bounty)}.` : ''}`
        : `On-call found it: “${def.fix}” was the fix. Diagnose the next one yourself for a bounty.`;
    this.key = '';
    this.closeAt = now + POSTMORTEM_MS;
    this.root.classList.add('over');
    this.root.replaceChildren(
      h('div.inc-head', {}, h('b', {}, def.name), h('span.aside', {}, 'postmortem')),
      h('div', {}, def.postmortem),
      h('div.inc-how', {}, how),
      research > 0 ? h('div.inc-research', {}, `First time you diagnosed this one: +${research} research point.`) : '',
      h('div.inc-row', {}, h('button.btn', { onclick: () => this.close() }, 'Got it')),
    );
    reveal(this.root, true);
  }

  close(): void {
    this.key = '';
    this.closeAt = 0;
    setHidden(this.root, true);
  }

  private open(s: GameState, key: string): void {
    this.key = key;
    this.closeAt = 0;
    this.checkBtns.clear();
    this.fixBtns.clear();
    this.readings.replaceChildren();
    for (const c of CHECKS) {
      const b = h('button.btn', { onclick: () => startCheck(this.getState(), c.id), title: `Takes ${checkSeconds(s, c.id)}s` }, c.name) as HTMLButtonElement;
      this.checkBtns.set(c.id, b);
    }
    for (const f of incidentPool(s)) {
      const b = h('button.btn', { onclick: () => this.act((evs) => applyFix(this.getState(), f.id, evs)) }, f.fix) as HTMLButtonElement;
      this.fixBtns.set(f.id, b);
    }
    this.root.classList.remove('over');
    this.root.replaceChildren(
      h('div.inc-head', {}, this.title, this.timer),
      h(
        'div.inc-sub',
        {},
        'Which meters above moved, and which didn’t? Run a check on what you suspect, or ' +
          (s.fabric.stage >= 3 ? 'look inside the pods: hovering' : 'look around the view: hovering') +
          ' a link or a GPU shows its counters for free.',
      ),
      h('div.inc-row', {}, h('span.inc-label', {}, 'Check'), ...this.checkBtns.values()),
      this.readings,
      h('div.inc-row', {}, h('span.inc-label', {}, 'Fix'), ...this.fixBtns.values()),
      this.status,
    );
    reveal(this.root, true);
  }
}
