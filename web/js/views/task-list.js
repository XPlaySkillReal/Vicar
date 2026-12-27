// The tasks you gave through Vicar: what became of them and what came back.

import { h, icon, timeAgo, duration } from '../dom.js';
import { post } from '../api.js';
import { markdown } from '../markdown.js';
import { findThread, threadTitle } from '../store.js';
import { toastError } from '../toast.js';
import { tr } from '../i18n.js';

const OPEN = ['sent', 'working', 'blocked'];
const unfolded = new Set(); // tasks whose result you opened; survives redraws

export const openTasks = (tasks) => tasks.filter((t) => OPEN.includes(t.state));
/**
 * The agents at work, each once however many tasks it was given: the task that
 * waits for you, else the one it works on, else the newest that waits in line.
 */
export function agentsAtWork(tasks) {
  const urgency = (t) => ['sent', 'working', 'blocked'].indexOf(t.state);
  const by = new Map();
  for (const t of openTasks(tasks)) if (!by.has(t.sessionId) || urgency(t) > urgency(by.get(t.sessionId))) by.set(t.sessionId, t);
  return [...by.values()];
}
export const endedTasks = (tasks) => tasks.filter((t) => !OPEN.includes(t.state));

export function taskEl(t, open) {
  const thread = findThread(t.sessionId);
  const took = t.endedAt ? tr('took {time}', { time: duration(t.endedAt - t.createdAt) }) : null;
  return h(
    'div.task',
    h('div.task-head', h(`span.dot.${t.state === 'done' ? 'done' : 'error'}`, { title: tr(t.state) }), thread ? h('button.link.task-who', { type: 'button', onclick: () => open(t.sessionId) }, threadTitle(thread)) : h('span.task-who', t.sessionLabel ?? t.sessionId), h('button.icon-btn', { type: 'button', title: tr('Remove from the list'), 'aria-label': tr('Remove from the list'), onclick: () => post(`/api/tasks/${t.id}/dismiss`).catch(toastError) }, icon('close'))),
    h('div.task-text', { title: t.text }, t.text),
    t.result ? h('details.task-result', { open: unfolded.has(t.id), ontoggle: (ev) => (ev.target.open ? unfolded.add(t.id) : unfolded.delete(t.id)) }, h('summary', tr('Answer')), h('div.md', markdown(t.result))) : null,
    h('div.det-note', [t.state === 'done' ? null : tr(t.state), timeAgo(t.updatedAt), took].filter(Boolean).join(' · ')),
  );
}
