// The tasks you gave through Vicar: what became of them, what the agent
// answered and how long it took. Part of the orchestrator view's side column.

import { h, icon, timeAgo, duration } from '../dom.js';
import { markdown } from '../chat-view.js';
import { post } from '../api.js';
import { state } from '../store.js';
import { toastError } from '../toast.js';
import { tr } from '../i18n.js';

const OPEN = ['sent', 'working', 'blocked'];
const SHOWN = 12;
let more = false;
let showDone = false; // the finished ones, below the open ones
const unfolded = new Set(); // tasks whose result you opened; survives redraws

export const openTasks = (tasks) => tasks.filter((t) => OPEN.includes(t.state));
export const endedTasks = (tasks) => tasks.filter((t) => !OPEN.includes(t.state));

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
      ? h('details.task-result', { open: unfolded.has(t.id), ontoggle: (ev) => (ev.target.open ? unfolded.add(t.id) : unfolded.delete(t.id)) }, h('summary', tr('Answer')), h('div.task-answer.cv-text', markdown(t.result)))
      : null,
    h('div.faint', { style: { fontSize: '12px' } }, [timeAgo(t.updatedAt), took].filter(Boolean).join(' · ')),
  );
}

export function taskList({ open, redraw }) {
  const now = openTasks(state.tasks);
  const ended = endedTasks(state.tasks);
  return h(
    'div',
    h('div.panel-title', tr('Delegated tasks')),
    now.map((t) => taskEl(t, open)),
    now.length ? null : h('p.faint.task-none', ended.length ? tr('Nothing is running.') : tr('Tasks you give through Vicar show up here.')),
    ended.length
      ? h(
          'details.task-done',
          { open: showDone, ontoggle: (ev) => (showDone = ev.target.open) },
          h('summary', icon('chevron'), h('span.grow', `${tr('Finished')} (${ended.length})`)),
          ended.slice(0, more ? undefined : SHOWN).map((t) => taskEl(t, open)),
          h(
            'div.row',
            ended.length > SHOWN && !more ? h('button.btn.small.ghost', { type: 'button', onclick: () => ((more = true), redraw()) }, tr('Show all {n}', { n: ended.length })) : null,
            h('button.btn.small.ghost', { type: 'button', title: tr('Remove finished tasks from the list'), onclick: () => act('/api/tasks/dismiss-finished') }, tr('Clear')),
          ),
        )
      : null,
  );
}
