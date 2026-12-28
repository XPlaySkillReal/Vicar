// Finding a thread: the sidebar's search, the quick switcher and the jump to
// the next one that needs you.

import { folderName, projectOf, state, threadState, tildify } from './store.js';

/** Every word has to be somewhere in what names a thread. */
export function matches(query, fields) {
  const text = fields.filter(Boolean).join('\n').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => text.includes(w));
}

export const threadFields = (t) => [t.title, t.agent, t.project, t.cwd, t.branch, t.machine.label];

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

/** The sidebar's sections, in order: what asks you, what is active, what you put aside. */
export function groupThreads(threads) {
  const out = { waiting: [], active: [], past: [] };
  for (const t of threads) out[t.status === 'waiting' ? 'waiting' : t.status === 'idle' && t.settled ? 'past' : 'active'].push(t);
  return out;
}

/**
 * Threads or earlier conversations by server and project, both by name; within
 * a project they keep their order: [{ machine, folders: [{ cwd, name, items }] }].
 */
export function byPlace(items) {
  const machines = new Map();
  for (const it of items) {
    if (!machines.has(it.machine.id)) machines.set(it.machine.id, { machine: it.machine, folders: new Map() });
    const { folders } = machines.get(it.machine.id);
    const cwd = projectOf(it);
    if (!folders.has(cwd)) folders.set(cwd, { cwd, name: folderName(cwd), items: [] });
    folders.get(cwd).items.push(it);
  }
  const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  return [...machines.values()]
    .map(({ machine, folders }) => {
      const list = [...folders.values()];
      const names = list.map((f) => f.name);
      // Two folders of the same name are told apart by their path.
      for (const f of list) if (names.filter((n) => n === f.name).length > 1) f.name = tildify(f.cwd);
      return { machine, folders: list.sort((a, b) => byName(a.name, b.name)) };
    })
    .sort((a, b) => byName(a.machine.label, b.machine.label) || byName(a.machine.id, b.machine.id));
}
