// Finds the coding-agent CLIs on a host and whether they are signed in, so
// the orchestrator can use one without any API key ("Automatic").

import { shQuote } from './hosts.js';

export const AGENT_CLIS = [
  { id: 'claude', label: 'Claude Code', bin: 'claude', brain: 'claude-code' },
  { id: 'codex', label: 'Codex', bin: 'codex', brain: 'acp', preset: 'codex', needs: 'npx' },
  { id: 'opencode', label: 'OpenCode', bin: 'opencode', brain: 'acp', preset: 'opencode' },
  { id: 'agy', label: 'Antigravity', bin: 'agy', brain: 'acp', preset: 'agy' },
  { id: 'gemini', label: 'Gemini CLI', bin: 'gemini', brain: 'acp', preset: 'gemini' },
];

const TTL_MS = 2 * 60 * 1000;
const cache = new Map(); // host.id -> { at, result }

/**
 * @returns {Promise<Array<{id, label, brain, preset?, installed: boolean, signedIn: boolean|null, usable: boolean, note?: string}>>}
 * signedIn is null when the CLI has no way to ask (sign-in shows on first use).
 */
export async function detectAgents(host, { refresh = false } = {}) {
  const hit = cache.get(host.id);
  if (!refresh && hit && Date.now() - hit.at < TTL_MS) return hit.result;
  const facts = host.remote ? await probeRemote(host) : await probeLocal(host);
  const result = AGENT_CLIS.map((a) => {
    const installed = facts.bins.has(a.bin);
    let signedIn = null;
    if (a.id === 'claude' && installed) signedIn = facts.claudeLogin;
    if (a.id === 'codex' && installed) signedIn = facts.codexLogin;
    let usable = installed && signedIn !== false;
    let note;
    if (installed && a.needs === 'npx' && !facts.bins.has('npx')) {
      usable = false;
      note = 'needs Node.js (npx) for its ACP adapter';
    }
    if (installed && signedIn === false) note = `not signed in (run "${a.bin} ${a.id === 'codex' ? 'login' : 'auth login'}" on ${host.label})`;
    return { id: a.id, label: a.label, brain: a.brain, preset: a.preset, installed, signedIn, usable, note };
  });
  cache.set(host.id, { at: Date.now(), result });
  return result;
}

export function forgetDetection(hostId) {
  if (hostId) cache.delete(hostId);
  else cache.clear();
}

async function probeLocal(host) {
  const bins = new Set(['npx', ...AGENT_CLIS.map((a) => a.bin)].filter((b) => host.which(b)));
  const [claudeLogin, codexLogin] = await Promise.all([
    bins.has('claude') ? host.run('claude', ['auth', 'status', '--json'], { timeoutMs: 15000 }).then(parseClaudeStatus) : null,
    bins.has('codex') ? host.run('codex', ['login', 'status'], { timeoutMs: 15000 }).then((r) => r.code === 0) : null,
  ]);
  return { bins, claudeLogin, codexLogin };
}

async function probeRemote(host) {
  const names = ['npx', ...AGENT_CLIS.map((a) => a.bin)];
  const script = [
    `for c in ${names.map(shQuote).join(' ')}; do command -v "$c" >/dev/null 2>&1 && echo "bin $c"; done`,
    'if command -v claude >/dev/null 2>&1; then claude auth status --json 2>/dev/null | tr -d "\\n" | grep -q \'"loggedIn": *true\' && echo "claude-login yes" || echo "claude-login no"; fi',
    'if command -v codex >/dev/null 2>&1; then codex login status >/dev/null 2>&1 && echo "codex-login yes" || echo "codex-login no"; fi',
  ].join('\n');
  const r = await host.runScript(script, { timeoutMs: 30000 });
  if (r.code === 124) throw new Error(`${host.label} did not answer in time`);
  const lines = r.stdout.split('\n');
  const bins = new Set(lines.filter((l) => l.startsWith('bin ')).map((l) => l.slice(4).trim()));
  const flag = (name) => {
    const l = lines.find((x) => x.startsWith(name + ' '));
    return l ? l.endsWith('yes') : null;
  };
  return { bins, claudeLogin: flag('claude-login'), codexLogin: flag('codex-login') };
}

function parseClaudeStatus(r) {
  try {
    return JSON.parse(r.stdout).loggedIn === true;
  } catch {
    return r.code === 0 ? null : false;
  }
}
