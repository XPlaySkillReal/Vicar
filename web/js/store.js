// App state with keyed change notifications.

const listeners = new Map();

export const state = {
  boot: null,
  settings: null,
  fleet: { tree: [], summary: {} },
  machines: [],
  transcript: [],
  tasks: [],
  orchestrator: { busy: false, queued: 0, brain: null, confirms: [] },
  voice: null,
  secrets: [],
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
  gemini: 'Ge',
  agy: 'Ag',
  opencode: 'Oc',
  pi: 'Pi',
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
};

export function glyph(agent) {
  if (!agent) return '$_';
  return GLYPHS[agent] ?? agent.slice(0, 2).replace(/^./, (c) => c.toUpperCase());
}

const AGENT_NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  pi: 'Pi',
  cursor: 'Cursor',
  copilot: 'Copilot',
};

export function agentName(agent) {
  return AGENT_NAMES[agent] ?? (agent ? agent[0].toUpperCase() + agent.slice(1) : 'Shell');
}

export function sessionTitle(s) {
  return s.name || agentName(s.agent);
}

/** What the orchestrator runs on, from settings (before the brain has started). */
export function brainLabel() {
  // The server knows which agent "Automatic" picked and where it runs.
  const srv = state.orchestrator;
  if (srv?.brain) return srv.brain;
  if (srv?.brainError) return 'No agent found';
  const o = state.settings?.orchestrator;
  if (!o) return null;
  if (!o.brain || o.brain === 'auto') return 'Looking for an agent…';
  if (o.brain === 'anthropic') return `Claude API · ${o.anthropic.model}`;
  if (o.brain === 'claude-code') return `Claude Code${o.claudeCode.model ? ` · ${o.claudeCode.model}` : ''}`;
  if (o.brain === 'acp') return state.boot?.presets?.acp?.[o.acp.preset]?.label ?? 'ACP agent';
  if (o.brain === 'openai') return `${state.boot?.presets?.openai?.[o.openai.preset]?.label ?? 'OpenAI-compatible'} · ${o.openai.model}`;
  return null;
}

export const STATUS_LABEL = {
  working: 'working',
  blocked: 'needs you',
  done: 'done',
  idle: 'idle',
  unknown: '',
};
