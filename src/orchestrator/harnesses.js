// The coding agents ("harnesses") the orchestrator can think with. Vicar does
// not talk to any of them through an adapter or API: herdr starts the agent in
// a pane, Vicar types into it and the agent uses Vicar's `vicar` command in
// its own shell. So every agent herdr knows works; the table below only adds
// nicer names, the binary to look for, and start options that let the agent
// run the `vicar` command without stopping to ask each time.

import { AGENT_KINDS } from './tools.js';

export const HARNESSES = {
  claude: {
    label: 'Claude Code',
    bin: 'claude',
    // Pre-approve only Vicar's command; everything else still asks.
    args: (cli) => ['--allowedTools', `Bash(${cli}:*)`],
    login: 'claude auth login',
  },
  codex: {
    label: 'Codex',
    bin: 'codex',
    // Sandboxed to its own folder, but allowed to reach Vicar on 127.0.0.1.
    args: () => ['--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'sandbox_workspace_write.network_access=true'],
    login: 'codex login',
  },
  opencode: { label: 'OpenCode', bin: 'opencode' },
  pi: { label: 'pi', bin: 'pi' },
  gemini: { label: 'Gemini CLI', bin: 'gemini' },
  agy: { label: 'Antigravity', bin: 'agy' },
  cursor: { label: 'Cursor CLI', bin: 'cursor-agent' },
  copilot: { label: 'GitHub Copilot CLI', bin: 'copilot' },
  amp: { label: 'Amp', bin: 'amp' },
  droid: { label: 'Droid', bin: 'droid' },
  grok: { label: 'Grok CLI', bin: 'grok' },
  kimi: { label: 'Kimi CLI', bin: 'kimi' },
  qwen: { label: 'Qwen Code', bin: 'qwen' },
  cline: { label: 'Cline', bin: 'cline' },
  kilo: { label: 'Kilo Code', bin: 'kilo' },
};

/** Preferred order for "Automatic" when nothing else decides. */
export const PREFERRED = ['claude', 'codex', 'opencode', 'pi', 'gemini', 'agy', 'cursor', 'copilot', 'amp', 'droid', 'qwen', 'kimi', 'grok', 'cline', 'kilo'];

export function harnessLabel(kind) {
  return HARNESSES[kind]?.label ?? kind;
}

export function harnessBin(kind) {
  return HARNESSES[kind]?.bin ?? kind;
}

/** Start options for the orchestrator agent: Vicar's defaults plus the user's extra arguments. */
export function harnessArgs(kind, cli, extra = '') {
  return [...(HARNESSES[kind]?.args?.(cli) ?? []), ...splitArgs(extra)];
}

/** Split a command-line string like a shell would (quotes, no expansion). */
export function splitArgs(s) {
  const out = [];
  let cur = '';
  let quote = null;
  let any = false;
  for (const ch of String(s ?? '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      any = true;
    } else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur);
      cur = '';
      any = false;
    } else {
      cur += ch;
    }
  }
  if (cur || any) out.push(cur);
  return out;
}

export function allKinds() {
  return [...new Set([...PREFERRED, ...AGENT_KINDS])];
}

// --- what is installed where -------------------------------------------------------

const TTL_MS = 2 * 60 * 1000;
const cache = new Map(); // host.id -> { at, result }

/**
 * Which agent CLIs a host has, and (for Claude Code and Codex, which can tell)
 * whether they are signed in.
 * @returns {Promise<Map<string, {installed: boolean, signedIn: boolean|null}>>}
 */
export async function detectHarnesses(host, { refresh = false } = {}) {
  const hit = cache.get(host.id);
  if (!refresh && hit && Date.now() - hit.at < TTL_MS) return hit.result;
  const kinds = allKinds();
  const bins = await host.findCommands(kinds.map(harnessBin));
  const result = new Map();
  for (const kind of kinds) result.set(kind, { installed: bins.has(harnessBin(kind)), signedIn: null });
  const logins = await host.loginStatus({ claude: bins.has('claude'), codex: bins.has('codex') }).catch(() => ({}));
  for (const [kind, signedIn] of Object.entries(logins)) {
    if (result.has(kind) && signedIn !== null && signedIn !== undefined) result.get(kind).signedIn = signedIn;
  }
  cache.set(host.id, { at: Date.now(), result });
  return result;
}

export function forgetDetection(hostId) {
  if (hostId) cache.delete(hostId);
  else cache.clear();
}
