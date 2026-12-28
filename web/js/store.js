// App state with keyed change notifications.

import { get } from './api.js';
import { tr } from './i18n.js';

const listeners = new Map();

export const state = {
  boot: null,
  settings: null,
  fleet: { tree: [], summary: {} },
  machines: [],
  transcript: [],
  tasks: [],
  schedules: [], // tasks that run at a set time (schedules.js on the server)
  plans: [], // what the orchestrator planned for later (plans.js on the server)
  ultra: { on: false, jobs: [], kept: [], off: [] }, // the jobs the orchestrator carries through by itself (orchestrator/supervisor.js)
  overlaps: [], // agents at work in the same checkout (overlap.js on the server)
  usage: [], // usage limits of the agents' accounts (fleet/usage.js on the server)
  devices: [], // phones with the Vicar app
  phoneUpdate: null, // inside the Android app: its version and the newest one (phone-app.js)
  desktopUpdate: null, // inside the desktop app: its version and the newest one (desktop.js)
  orchestrator: { busy: false, queued: 0, brain: null, confirms: [] },
  souffleur: { fallback: null, proposed: 0 }, // what happened to the last task (souffleur.js on the server)
  voice: null,
  voicedraft: '', // what you said, on its way into the orchestrator's message box
  vicarKey: null,
  view: { kind: 'orchestrator' },
  socket: 'connecting',
};

/** True inside the Vicar phone app (its web view says so in the user agent). */
export const inApp = /\bVicarApp\//.test(globalThis.navigator?.userAgent);

export function set(key, value) {
  state[key] = value;
  emit(key);
}

export function emit(key, detail) {
  for (const fn of listeners.get(key) ?? []) fn(state[key], detail);
}

/** Subscribe to one or more keys; returns an unsubscribe function. */
export function on(keys, fn) {
  const list = Array.isArray(keys) ? keys : [keys];
  for (const k of list) {
    if (!listeners.has(k)) listeners.set(k, new Set());
    listeners.get(k).add(fn);
  }
  return () => list.forEach((k) => listeners.get(k)?.delete(fn));
}

/** Every thread with its machine, newest first; the orchestrator's own only when asked for. */
export function allThreads({ own = false } = {}) {
  return state.fleet.tree
    .flatMap((machine) => machine.threads.filter((t) => own || !t.role).map((t) => ({ ...t, machine })))
    .sort((a, b) => lastMoved(b) - lastMoved(a));
}

/** When you or the agent last did something in it; a new title does not count. */
export const lastMoved = (t) => Math.max(t.lastTurnAt ?? 0, t.doneAt ?? 0, t.created ?? 0);

export function findThread(id) {
  for (const machine of state.fleet.tree) {
    const t = machine.threads.find((x) => x.id === id);
    if (t) return { ...t, machine };
  }
  return null;
}

/** What it wants from you, in one word: waiting | working | error | done (not read yet) | idle. */
export function threadState(t) {
  if (t.status !== 'idle') return t.status;
  if (t.unread) return t.lastState === 'error' ? 'error' : 'done';
  return 'idle';
}

export const STATE_LABEL = { waiting: 'needs you', working: 'working', error: 'stopped', done: 'done', idle: '' };

const agentInfo = (id) => state.boot?.agents?.[id];
export const glyph = (id) => agentInfo(id)?.glyph ?? '?';
export const agentName = (id) => agentInfo(id)?.label ?? id ?? '';
export const threadTitle = (t) => t.title || agentName(t.agent);

/** A folder for display: the home directory becomes "~". */
export const tildify = (dir) => dir?.replace(/^\/(root|home\/[^/]+)(?=\/|$)/, '~');
export const folderName = (dir) => String(dir ?? '').split('/').filter(Boolean).pop() ?? '/';

/** The project a thread, task or conversation belongs to (fleet/projects.js on the server), whatever folder in it or worktree of it is meant. */
export const projectOf = (x) => x.project ?? x.cwd;
export const projectName = (x) => folderName(projectOf(x));

/** Which agent the orchestrator runs as, and where. */
export function brainLabel() {
  const srv = state.orchestrator;
  if (srv?.brain) return srv.brain;
  if (srv?.brainStarting) return tr('Starting the orchestrator agent…');
  if (srv?.brainError) return tr('Orchestrator agent not running');
  const o = state.settings?.orchestrator;
  if (!o) return null;
  return o.agent && o.agent !== 'auto' ? agentName(o.agent) : tr('Looking for an agent…');
}

/** The agents of a machine with their models, asked for once and again after a while. */
const agentLists = new Map();
export function agentsOf(machineId, { refresh = false } = {}) {
  const hit = agentLists.get(machineId);
  if (hit && !refresh && Date.now() - hit.at < 5 * 60_000) return hit.promise;
  const promise = get(`/api/machines/${encodeURIComponent(machineId)}/agents${refresh ? '?refresh=1' : ''}`).then((r) => r.agents);
  agentLists.set(machineId, { at: Date.now(), promise });
  promise.then((list) => (agentLists.get(machineId).list = list)).catch(() => agentLists.delete(machineId));
  return promise;
}
/** What is known of an agent there without asking. */
export const knownAgent = (machineId, id) => agentLists.get(machineId)?.list?.find((a) => a.id === id) ?? null;
