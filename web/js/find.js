// Finding a thread: the sidebar's search, the quick switcher and the jump to
// the next one that needs you.

import { state, threadState } from './store.js';

/** Every word has to be somewhere in what names a thread. */
export function matches(query, fields) {
  const text = fields.filter(Boolean).join('\n').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => text.includes(w));
}

export const threadFields = (t) => [t.title, t.agent, t.cwd, t.branch, t.machine.label];

/** Better matches first: the title starts with it, a word in it does, it is in it, it is elsewhere. */
export function rank(query, items) {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  const score = (title) => {
    const t = title.toLowerCase();
    if (t.startsWith(q)) return 0;
    if (t.split(/[\s\-_/.]+/).some((w) => w.startsWith(q))) return 1;
    return t.includes(q) ? 2 : 3;
  };
  return items
    .filter((it) => matches(q, [it.title, ...(it.fields ?? [])]))
    .map((it, i) => ({ it, i, s: score(it.title) }))
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((x) => x.it);
}

/** Threads that need you, those that ask before those with an unread answer. */
export function needing(threads) {
  return [...threads.filter((t) => threadState(t) === 'waiting'), ...threads.filter((t) => ['done', 'error'].includes(threadState(t)))];
}

/** The one after the thread you are in, or the first; null when none needs you. */
export function nextNeeding(threads, current = state.view.id) {
  const list = needing(threads);
  const next = list[(list.findIndex((t) => t.id === current) + 1) % list.length];
  return next && next.id !== current ? next : null;
}

/** The sidebar's sections, in order. */
export function groupThreads(threads) {
  const out = { waiting: [], working: [], recent: [], settled: [] };
  for (const t of threads) out[t.status === 'idle' ? (t.settled ? 'settled' : 'recent') : t.status].push(t);
  return out;
}
