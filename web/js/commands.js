// "/" in a message box: what the agent offers there, its skills and your own
// commands among it, and a few of Vicar's (host/src/commands.js).

import { get } from './api.js';

const KEEP_MS = 20_000; // the host keeps them longer; this only saves the way there while you type
const kept = new Map(); // url -> { at, promise }

/** `place`: { thread } or { machine, agent, cwd }. */
export function commandsFor({ thread, machine, agent, cwd }, now = Date.now()) {
  if (!thread && !(machine && agent && cwd)) return Promise.resolve([]);
  const url = thread ? `/api/threads/${encodeURIComponent(thread)}/commands` : `/api/commands?${new URLSearchParams({ machine, agent, cwd })}`;
  const hit = kept.get(url);
  if (hit && now - hit.at < KEEP_MS) return hit.promise;
  const promise = get(url).then((r) => r.commands ?? []);
  kept.set(url, { at: now, promise });
  promise.catch(() => kept.get(url)?.promise === promise && kept.delete(url));
  return promise;
}

/** The command that is being written: { sign: '/' | '$', from, query }, or null. "$" names a skill anywhere, for agents that do so. */
export function commandAt(text, caret) {
  const slash = /^\/(\S*)$/.exec(text);
  if (slash) return { sign: '/', from: 0, query: slash[1] };
  const dollar = /(?:^|[\s(])\$([\w:.-]*)$/.exec(text.slice(0, caret));
  return dollar ? { sign: '$', from: caret - dollar[1].length - 1, query: dollar[1] } : null;
}

/** What fits, best first: the name, its start, the start of a word in it, somewhere in it, the description. */
export function rankCommands(list, query) {
  const q = query.toLowerCase();
  if (!q) return list;
  const score = (c) => {
    const names = [c.name, ...(c.aliases ?? [])].map((n) => n.toLowerCase());
    const best = (fits) => names.findIndex(fits);
    for (const [n, fits] of [(x) => x === q, (x) => x.startsWith(q), (x) => x.split(/[-_:./]+/).some((w) => w.startsWith(q)), (x) => x.includes(q)].entries()) {
      const at = best(fits);
      if (at >= 0) return n * 2 + (at ? 1 : 0);
    }
    return q.length > 2 && c.note?.toLowerCase().includes(q) ? 8 : -1;
  };
  return list
    .map((c, i) => ({ c, i, s: score(c) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((x) => x.c);
}

/** The bare "/name" of a message, or null: what the page can answer with its own menu. */
export const bareCommand = (text) => /^\/([\w-]+)$/.exec(text.trim())?.[1] ?? null;
