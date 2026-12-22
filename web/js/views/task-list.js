// The tasks you gave through Vicar: what became of them, what the agent
// answered and how long it took. Part of the orchestrator view's side column.

import { h, icon, timeAgo, duration } from '../dom.js';
import { post } from '../api.js';
import { state } from '../store.js';
import { toastError } from '../toast.js';
import { tr } from '../i18n.js';

const OPEN = ['sent', 'working', 'blocked'];
const SHOWN = 12;
const FILTERS = { all: 'All', open: 'Unfinished', done: 'Finished' };
let filter = 'all';
let more = false;
const unfolded = new Set(); // tasks whose result you opened; survives redraws

/** The tasks a filter shows. */
export function pickTasks(tasks, which) {
  if (which === 'all') return tasks;
  return tasks.filter((t) => OPEN.includes(t.state) === (which === 'open'));
}

const act = (path) => post(path).catch(toastError);

function taskEl(t, open) {
  const cls = t.state === 'blocked' || t.state === 'done' ? t.state : OPEN.includes(t.state) ? 'working' : '';
  const took = t.endedAt ? tr('took {time}', { time: duration(t.endedAt - t.createdAt) }) : null;
  return h(
    'div.task',
    h(
      'div.head',
      h('button.btn.ghost.small.task-who', { type: 'button', onclick: () => open(t.sessionId) }, t.sessionLabel ?? t.sessionId),
      h('span.row', { style: { gap: '4px' } }, h(`span.status-text.${cls}`, tr(t.state)), h('button.icon-btn.task-x', { type: 'button', title: tr('Remove from the list'), 'aria-label': tr('Remove from the list'), onclick: () => act(`/api/tasks/${t.id}/dismiss`) }, icon('close'))),
    ),
    h('div.what', { title: t.text }, t.text),
    t.result
      ? h('details.task-result', { open: unfolded.has(t.id), ontoggle: (ev) => (ev.target.open ? unfolded.add(t.id) : unfolded.delete(t.id)) }, h('summary', tr('Answer')), h('div.task-answer', t.result))
      : null,
    h('div.faint', { style: { fontSize: '12px' } }, [timeAgo(t.updatedAt), took].filter(Boolean).join(' · ')),
  );
}

export function taskList({ open, redraw }) {
  const all = state.tasks;
  const picked = pickTasks(all, filter);
  const over = all.length - pickTasks(all, 'open').length;
  return h(
    'div',
    h('div.panel-title.row', h('span.grow', tr('Delegated tasks')), over ? h('button.btn.small.ghost', { type: 'button', title: tr('Remove finished tasks from the list'), onclick: () => act('/api/tasks/dismiss-finished') }, tr('Clear')) : null),
    all.length
      ? h(
          'div.segmented.task-filter',
          Object.entries(FILTERS).map(([k, label]) => h('button', { type: 'button', class: filter === k ? 'on' : '', 'aria-pressed': String(filter === k), onclick: () => ((filter = k), redraw()) }, tr(label))),
        )
      : null,
    picked.slice(0, more ? undefined : SHOWN).map((t) => taskEl(t, open)),
    picked.length > SHOWN && !more ? h('button.btn.small.ghost', { type: 'button', onclick: () => ((more = true), redraw()) }, tr('Show all {n}', { n: picked.length })) : null,
    picked.length ? null : h('p.faint', { style: { fontSize: '13px', margin: '8px 0 0' } }, all.length ? tr('No tasks here.') : tr('Tasks you give through Vicar show up here.')),
  );
}
