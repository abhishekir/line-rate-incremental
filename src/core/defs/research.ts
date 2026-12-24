/**
 * Research: a permanent tree paid for with points. A refresh pays one point,
 * plus one for each overtraining mark the run trained past its gate, so when
 * to refresh is a trade: a new generation now, or a permanent upgrade later.
 * The first time you diagnose each kind of incident on the first try pays one too.
 */
import { K } from '../constants';
import type { GameState } from '../state';

export type Branch = 'training' | 'network' | 'serving' | 'operations';

export interface ResearchDef {
  id: string;
  branch: Branch;
  name: string;
  /** What it does, in the player's terms. */
  effect: string;
  cost: number;
  /** The node before it in its branch. */
  needs: string | null;
}

export const BRANCHES: { id: Branch; name: string }[] = [
  { id: 'training', name: 'Training' },
  { id: 'network', name: 'Network' },
  { id: 'serving', name: 'Serving' },
  { id: 'operations', name: 'Operations' },
];

const R = K.research;

function branch(id: Branch, nodes: [string, string, string][]): ResearchDef[] {
  return nodes.map(([nid, name, effect], i) => ({
    id: nid,
    branch: id,
    name,
    effect,
    cost: R.costs[i],
    needs: i > 0 ? nodes[i - 1][0] : null,
  }));
}

export const RESEARCH: ResearchDef[] = [
  ...branch('training', [
    ['warmStart', 'Warm start', `Every build starts from the last model’s weights: it already has the first ${R.warmCaps} capabilities.`],
    ['curation', 'Data curation', `Better data teaches more per token: training ×${R.curation}.`],
    ['synthetic', 'Synthetic data', `The last model writes lessons for the next one: training ×${R.synthetic} more.`],
  ]),
  ...branch('network', [
    ['preplumbed', 'Pre-plumbed fiber', 'Every build starts one optics speed higher.'],
    ['cabling', 'Structured cabling', `Pre-cut, pre-labelled cable plant: switches, ports and optics cost ×${R.cabling}.`],
    ['errorFeedback', 'Error-feedback compression', `What compression rounds off is sent next step: ×${R.errorFeedback} tokens per Gbps.`],
  ]),
  ...branch('serving', [
    ['routing', 'Cache-aware routing', `Requests go to a GPU that already holds their prompt: each serving GPU answers ×${R.routing}.`],
    ['speculative', 'Speculative decoding', `A tiny model guesses ahead, the big one checks: ×${R.speculative} more. The autoscaler trains with the GPUs this frees.`],
    ['distilled', 'Distilled serving model', `A small student answers most users: ×${R.distilled} more.`],
  ]),
  ...branch('operations', [
    ['runbooks', 'Runbooks', 'Incident checks, and recovering from a wrong fix, take half as long.'],
    ['oncall', 'Seasoned on-call', 'Incidents hurt half as much, and on-call finds them in half the time.'],
    ['postmortems', 'Blameless postmortems', `Every incident you diagnose on the first try teaches the team: training ×${R.postmortem.boost} for ${R.postmortem.seconds}s.`],
  ]),
];

export const RESEARCH_BY_ID: Record<string, ResearchDef> = Object.fromEntries(RESEARCH.map((r) => [r.id, r]));

export function researched(s: GameState, id: string): boolean {
  return !!s.prestige.research.owned[id];
}

/** Why a node can't be bought right now (null = can buy). */
export function researchBlocker(s: GameState, id: string): string | null {
  const def = RESEARCH_BY_ID[id];
  if (!def) return 'Unknown research';
  if (researched(s, id)) return 'Done';
  if (def.needs && !researched(s, def.needs)) return `Needs ${RESEARCH_BY_ID[def.needs].name}`;
  if (s.prestige.research.points < def.cost) return 'Not enough points';
  return null;
}
