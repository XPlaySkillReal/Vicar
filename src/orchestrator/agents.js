// The coding agents Vicar works with, for texts on this side. What is
// installed where, with which models, each machine's host says itself.

export const AGENTS = {
  claude: { label: 'Claude Code', glyph: 'Cl' },
  codex: { label: 'Codex', glyph: 'Cx' },
  agy: { label: 'Antigravity', glyph: 'Ag' },
  opencode: { label: 'OpenCode', glyph: 'Oc' },
};

export const isAgent = (id) => Object.hasOwn(AGENTS, id);
export const agentLabel = (id) => AGENTS[id]?.label ?? id ?? 'Agent';

/** "Claude Code Fix login": which agent, and what it is about. */
export const sessionLabel = (s) => `${agentLabel(s.agent)}${s.name ? ` ${s.name}` : ''}`;
