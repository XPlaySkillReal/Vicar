// App state with keyed change notifications.

import { tr } from './i18n.js';

const listeners = new Map();

export const state = {
  boot: null,
  settings: null,
  fleet: { tree: [], summary: {} },
  machines: [],
  transcript: [],
  tasks: [],
  questions: [], // agents waiting for an answer (see questions.js on the server)
  schedules: [], // tasks that run at a set time (schedules.js on the server)
  plans: [], // what the orchestrator planned for later (plans.js on the server)
  overlaps: [], // agents at work in the same checkout (overlap.js on the server)
  later: [], // prompts waiting for an agent to finish (later.js on the server)
  usage: null, // usage limits and contexts the agents show (usage.js on the server)
  cache: {}, // session id -> until when Claude's prompt cache lives (cache.js on the server)
  devices: [], // phones with the Vicar app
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

/** Flat list of all panes with agents, in sidebar order. */
export function allSessions() {
  const out = [];
  for (const m of state.fleet.tree) {
    for (const w of m.workspaces ?? []) {
      for (const p of w.panes) out.push({ ...p, machine: m, workspace: w });
    }
  }
  return out;
}

export function findSession(id) {
  return allSessions().find((s) => s.id === id) ?? null;
}

/** Names and badges come from the server's agent table (harnesses.js). */
const preset = (agent) => state.boot?.presets?.harnesses?.[agent];
const capitalize = (s) => s.replace(/^./, (c) => c.toUpperCase());

export function glyph(agent) {
  if (!agent) return '$_';
  return preset(agent)?.glyph ?? capitalize(agent.slice(0, 2));
}

export function agentName(agent) {
  return preset(agent)?.short ?? (agent ? capitalize(agent) : 'Shell');
}

/** A folder for display: the home directory becomes "~". */
export function tildify(dir) {
  return dir?.replace(/^\/(root|home\/[^/]+)/, '~');
}

/** The last part of a folder, unless it only repeats the workspace. */
export function folderName(dir, workspace) {
  const last = dir?.replace(/\/+$/, '').split('/').pop();
  return last && last !== workspace ? last : null;
}

/** What a session is called: what it is about (topic.js on the server), else its name or agent. */
export function sessionTitle(s) {
  return s.topic || s.name || agentName(s.agent);
}

/** Which agent the orchestrator runs as, and where. */
export function brainLabel() {
  const srv = state.orchestrator;
  if (srv?.brain) return srv.brain;
  if (srv?.brainStarting) return tr('Starting the orchestrator agent…');
  if (srv?.brainError) return tr('Orchestrator agent not running');
  const o = state.settings?.orchestrator;
  if (!o) return null;
  return o.agent && o.agent !== 'auto' ? (preset(o.agent)?.label ?? o.agent) : tr('Looking for an agent…');
}

/** The status to show: "done" is news only until you have read it. */
export function shownStatus(s) {
  if (s.unread) return 'done';
  return s.status === 'done' ? 'idle' : s.status;
}

export const STATUS_LABEL = {
  working: 'working',
  blocked: 'needs you',
  done: 'done',
  idle: 'idle',
  unknown: '',
};
