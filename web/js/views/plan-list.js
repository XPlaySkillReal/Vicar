// What the orchestrator planned for later, to look at and to take off. In the
// orchestrator view's side column and under Settings → Scheduled tasks.

import { h, icon } from '../dom.js';
import { del } from '../api.js';
import { state } from '../store.js';
import { toastError } from '../toast.js';
import { planWhen } from '../plans.js';
import { askChain } from './chain.js';
import { dayName } from './new-session.js';
import { getLanguage, tr } from '../i18n.js';

const LABELS = { start: 'Start an agent', send: 'Send a task', later: 'Send a task', say: 'Reminder', wake: 'Vicar takes a look', run: 'Run a command', close: 'Close a session', interrupt: 'Interrupt an agent' };
const time = (ms) => new Date(ms).toLocaleString(getLanguage(), { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });

/** A step for when an agent is done, made by yourself. */
export const chainButton = () => h('button.btn.small.ghost', { type: 'button', onclick: () => askChain() }, icon('plus'), tr('When an agent is done…'));

export function planList() {
  return state.plans.map((p) =>
    h(
      'div.task',
      h(
        'div.head',
        h('strong', planWhen(p, { time, day: dayName })),
        h('button.icon-btn.task-x', { type: 'button', title: tr('Cancel this plan'), 'aria-label': tr('Cancel this plan'), onclick: () => del(`/api/plans/${p.id}`).catch(toastError) }, icon('close')),
      ),
      h('div.what', { title: p.what }, p.what),
      h('div.faint', { style: { fontSize: '12px' } }, [tr(LABELS[p.command] ?? p.command), p.who, p.last?.text].filter(Boolean).join(' · ')),
    ),
  );
}
