// Finding a session: the sidebar's filter, the quick switcher and the jump to
// the next one that needs you.

import { state } from './store.js';

/** Every word has to be somewhere in what names a session. */
export function matches(query, fields) {
  const text = fields.filter(Boolean).join('\n').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => text.includes(w));
}

/** What a session (a pane with its workspace and machine) is found by. */
export const sessionFields = (p, workspace, machine) => [p.topic, p.name, p.title, p.agent, p.cwd, workspace.label, machine.label];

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

/** Sessions that need you, those that ask before those with an unread answer. */
export function needing(sessions) {
  const mine = sessions.filter((s) => s.agent && !s.orchestrator);
  return [...mine.filter((s) => s.status === 'blocked'), ...mine.filter((s) => s.status !== 'blocked' && s.unread)];
}

/** The one after the session you are in, or the first; null when none needs you. */
export function nextNeeding(sessions, current = state.view.id) {
  const list = needing(sessions);
  const at = list.findIndex((s) => s.id === current);
  const next = list[(at + 1) % list.length];
  return next && next.id !== current ? next : null;
}

/** Every agent session, by what it wants from you: blocked, unread, working, idle. */
export function groupSessions(sessions) {
  const out = { blocked: [], unread: [], working: [], idle: [] };
  for (const s of sessions) {
    if (!s.agent || s.orchestrator) continue;
    if (s.status === 'blocked') out.blocked.push(s);
    else if (s.unread) out.unread.push(s);
    else if (s.status === 'working') out.working.push(s);
    else out.idle.push(s);
  }
  return out;
}
