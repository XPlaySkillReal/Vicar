// A card for a question an agent waits on: what it asks, its options as
// buttons, and a way to its terminal when Vicar cannot read the choice.

import { h, icon } from '../dom.js';
import { post } from '../api.js';
import { toast, toastError } from '../toast.js';
import { tr } from '../i18n.js';

/**
 * @param {object} q        question from the server (questions.js)
 * @param {object} opts
 * @param {boolean} [opts.compact]  side panel: shorter detail
 * @param {boolean} [opts.showLabel] show which session asks
 * @param {() => void} [opts.open]   open the session (terminal)
 */
export function questionCard(q, { compact = false, showLabel = true, open } = {}) {
  const buttons = [];
  const answer = async (index) => {
    for (const b of buttons) b.disabled = true;
    try {
      const res = await post('/api/questions/answer', { session: q.sessionId, option: index, expect: q.options.map((o) => o.label) });
      toast(tr('Answered “{choice}”.', { choice: res.answered }));
    } catch (err) {
      toastError(err);
      for (const b of buttons) b.disabled = false;
    }
  };
  q.options.forEach((o, k) => {
    // The agent's highlighted default is not a recommendation: all look alike.
    const b = h(
      'button.btn.small',
      { title: o.description ?? o.label, onclick: () => answer(k) },
      q.options.length > 1 ? h('span.opt-n', String(k + 1)) : null,
      o.label,
    );
    buttons.push(b);
  });
  const detail = compact ? q.detail.split('\n').slice(-3).join('\n') : q.detail;
  return h(
    `div.question-card${compact ? '.compact' : ''}`,
    { role: 'group', 'aria-label': tr('{label} asks', { label: q.label }) },
    showLabel ? h('div.q-who', h('span.dot.blocked'), h('strong', q.label), h('span.faint', ` ${tr('on {machine}', { machine: q.machine })}`)) : null,
    h('div.q-title', q.title),
    detail ? h('pre.q-detail', detail) : null,
    q.screen ? h('pre.q-detail.q-screen', compact ? q.screen.split('\n').slice(-6).join('\n') : q.screen) : null,
    buttons.length ? h('div.q-options', buttons) : h('p.faint.q-hint', tr('Vicar cannot read this as a list of choices. Answer it in the terminal.')),
    open ? h('div.q-foot', h('button.btn.small.ghost', { onclick: open }, icon('terminal'), q.orchestrator ? tr('Open its terminal') : tr('Open session'))) : null,
  );
}
