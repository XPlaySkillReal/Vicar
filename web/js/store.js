// App state with keyed change notifications.

const listeners = new Map();

export const state = {
  boot: null,
  settings: null,
  fleet: { tree: [], summary: {} },
  machines: [],
  transcript: [],
  tasks: [],
  questions: [], // agents waiting for an answer (see questions.js on the server)
  orchestrator: { busy: false, queued: 0, brain: null, confirms: [] },
  voice: null,
  vicarKey: null,
  view: { kind: 'orchestrator' },
  socket: 'connecting',
};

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

const GLYPHS = {
  claude: 'Cl',
  codex: 'Cx',
  agy: 'Ag',
  opencode: 'Oc',
  pi: 'Pi',
  omp: 'Op',
  cursor: 'Cu',
  copilot: 'Co',
  amp: 'Am',
  droid: 'Dr',
  kimi: 'Ki',
  kiro: 'Kr',
  qwen: 'Qw',
  grok: 'Gk',
  hermes: 'He',
  cline: 'Cn',
  kilo: 'Kl',
  letta: 'Le',
  qodercli: 'Qo',
  devin: 'Dv',
  mastracode: 'Ma',
  maki: 'Mk',
  muse: 'Mu',
};

export function glyph(agent) {
  if (!agent) return '$_';
  return GLYPHS[agent] ?? agent.slice(0, 2).replace(/^./, (c) => c.toUpperCase());
}

const AGENT_NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  pi: 'pi',
  omp: 'oh-my-pi',
  cursor: 'Cursor',
  copilot: 'Copilot',
  amp: 'Amp',
  droid: 'Droid',
  kimi: 'Kimi Code',
  kiro: 'Kiro',
  qwen: 'Qwen Code',
  grok: 'Grok',
  hermes: 'Hermes',
  cline: 'Cline',
  kilo: 'Kilo',
  letta: 'Letta Code',
  qodercli: 'Qoder',
  devin: 'Devin',
  mastracode: 'Mastra Code',
  maki: 'Maki',
  muse: 'Muse Code',
};

export function agentName(agent) {
  return AGENT_NAMES[agent] ?? (agent ? agent[0].toUpperCase() + agent.slice(1) : 'Shell');
}

export function sessionTitle(s) {
  return s.name || agentName(s.agent);
}

/** Which agent the orchestrator runs as, and where. */
export function brainLabel() {
  const srv = state.orchestrator;
  if (srv?.brain) return srv.brain;
  if (srv?.brainStarting) return 'Starting the orchestrator agent…';
  if (srv?.brainError) return 'Orchestrator agent not running';
  const o = state.settings?.orchestrator;
  if (!o) return null;
  return o.agent && o.agent !== 'auto' ? `${state.boot?.presets?.harnesses?.[o.agent] ?? o.agent}` : 'Looking for an agent…';
}

export const STATUS_LABEL = {
  working: 'working',
  blocked: 'needs you',
  done: 'done',
  idle: 'idle',
  unknown: '',
};
