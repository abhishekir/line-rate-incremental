/** The research tree, as the body of a dialog. */
import { BRANCHES, buyResearch, RESEARCH, researchBlocker, researched, type GameEvent, type GameState } from '../core';
import { h } from './dom';

export function researchTree(getState: () => GameState, act: (fn: (evs: GameEvent[]) => unknown) => void): HTMLElement {
  const root = h('div.research');
  const draw = (bought?: string) => {
    const s = getState();
    const pts = s.prestige.research.points;
    root.replaceChildren(
      h('p.msg', {}, h('b', {}, `${pts} research point${pts === 1 ? '' : 's'} to spend.`), ' Research is permanent: it carries through every refresh.'),
      h(
        'div.research-grid',
        {},
        ...BRANCHES.map((b) =>
          h(
            'div.research-branch',
            { tabindex: '-1', 'data-branch': b.id },
            h('h3', {}, b.name),
            ...RESEARCH.filter((r) => r.branch === b.id).map((r) => {
              const blk = researchBlocker(s, r.id);
              const own = researched(s, r.id);
              const btn = h('button.research-node', { type: 'button', disabled: blk !== null, 'data-id': r.id }) as HTMLButtonElement;
              btn.classList.toggle('owned', own);
              btn.append(
                h('div.rn', {}, r.name, h('span.rc', {}, own ? '✓' : `${r.cost} pt${r.cost === 1 ? '' : 's'}`)),
                h('div.re', {}, r.effect),
                blk && !own ? h('div.rb', {}, blk) : '',
              );
              btn.onclick = () => {
                act((evs) => buyResearch(getState(), r.id, evs));
                draw(r.branch);
              };
              return btn;
            }),
          ),
        ),
      ),
      h(
        'p.msg',
        {},
        'A refresh pays 1 point, and up to 3 more if you keep training past the gate. The first time you diagnose each kind of incident on the first try pays 1 too.',
      ),
    );
    // Redrawing drops keyboard focus. Put it back on the branch, not on a node: a held
    // Enter key would buy that one too, and research can't be refunded.
    if (bought) root.querySelector<HTMLElement>(`[data-branch="${bought}"]`)?.focus();
  };
  draw();
  return root;
}
