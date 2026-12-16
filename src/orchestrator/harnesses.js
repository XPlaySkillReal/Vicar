// The coding agents ("harnesses") the orchestrator can think with. Vicar does
// not talk to any of them through an adapter or API: herdr starts the agent in
// a pane, Vicar types into it and the agent uses Vicar's `vicar` command in
// its own shell.
//
// For each agent: its name, the program herdr starts (`herdr agent start
// --kind`), and how Vicar lets it run `vicar` without asking each time:
// start options (`args`) and/or settings files in the orchestrator's own folder
// (`files`). Both only pre-approve the `vicar` command; everything else keeps
// the agent's normal permission rules. A settings file an agent does not know
// is ignored. Where no such setting exists, the agent asks once in its
// terminal; Vicar tells the user and waits.

const json = (v) => JSON.stringify(v, null, 2) + '\n';

export const HARNESSES = {
  claude: {
    label: 'Claude Code',
    bin: 'claude',
    args: (cli) => ['--allowedTools', `Bash(${cli}:*)`],
    login: 'claude auth login',
  },
  codex: {
    label: 'Codex',
    bin: 'codex',
    // Sandboxed to its own folder, without approval prompts, but allowed to
    // reach Vicar on 127.0.0.1.
    args: () => ['--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'sandbox_workspace_write.network_access=true'],
    login: 'codex login',
  },
  opencode: {
    label: 'OpenCode',
    bin: 'opencode',
    // Other shell commands ask first.
    files: (cli) => ({ 'opencode.json': json({ $schema: 'https://opencode.ai/config.json', permission: { bash: { '*': 'ask', [cli]: 'allow', [`${cli} *`]: 'allow' } } }) }),
  },
  agy: {
    label: 'Antigravity CLI',
    bin: 'agy',
    // Session-only settings; never written to the user's settings.json.
    args: (cli) => ['--settings', JSON.stringify({ permissions: { allow: [`command(${cli})`] } })],
    login: 'agy login',
  },
  pi: { label: 'pi', bin: 'pi' }, // no permission prompts
  omp: { label: 'oh-my-pi', bin: 'omp' }, // no permission prompts
  copilot: {
    label: 'GitHub Copilot CLI',
    bin: 'copilot',
    args: (cli) => ['--allow-tool', `shell(${cli}:*)`],
  },
  cursor: {
    label: 'Cursor CLI',
    bin: 'cursor-agent',
    files: (cli) => ({ '.cursor/cli.json': json({ permissions: { allow: [`Shell(${cli})`, 'Shell(vicar)'], deny: [] } }) }),
  },
  qwen: {
    label: 'Qwen Code',
    bin: 'qwen',
    args: (cli) => ['--allowed-tools', `Bash(${cli})`, `Bash(${cli} *)`],
  },
  amp: {
    label: 'Amp',
    bin: 'amp',
    files: (cli) => ({
      '.amp/settings.json': json({
        'amp.permissions': [cli, `${cli} *`].map((cmd) => ({ tool: 'Bash', matches: { cmd }, action: 'allow' })),
      }),
    }),
  },
  droid: {
    label: 'Factory Droid',
    bin: 'droid',
    files: (cli) => ({ '.factory/settings.json': json({ commandAllowlist: [cli] }) }),
  },
  kilo: {
    label: 'Kilo CLI',
    bin: 'kilo',
    files: (cli) => ({ '.kilo/kilo.json': json({ permission: { bash: { '*': 'ask', [cli]: 'allow', [`${cli} *`]: 'allow' } } }) }),
  },
  letta: {
    label: 'Letta Code',
    bin: 'letta',
    files: (cli) => ({ '.letta/settings.json': json({ permissions: { allow: [`Bash(${cli}:*)`] } }) }),
  },
  qodercli: {
    label: 'Qoder CLI',
    bin: 'qodercli',
    files: (cli) => ({ '.qoder/settings.json': json({ permissions: { allow: [`Bash(${cli})`, `Bash(${cli}:*)`] } }) }),
  },
  devin: {
    label: 'Devin CLI',
    bin: 'devin',
    files: (cli) => ({ '.devin/config.json': json({ permissions: { allow: [`Exec(${cli})`] } }) }),
  },
  hermes: { label: 'Hermes Agent', bin: 'hermes' }, // only asks for dangerous commands
  kimi: { label: 'Kimi Code', bin: 'kimi' },
  kiro: { label: 'Kiro CLI', bin: 'kiro-cli' },
  grok: { label: 'Grok Build', bin: 'grok' },
  cline: { label: 'Cline CLI', bin: 'cline' },
  mastracode: { label: 'Mastra Code', bin: 'mastracode' },
  maki: { label: 'Maki', bin: 'maki' },
  muse: { label: 'Muse Code', bin: 'muse' },
};

/** Every agent kind Vicar offers (herdr knows a few more; Gemini CLI is left out on purpose). */
export const AGENT_KINDS = Object.keys(HARNESSES);

/** Preferred order for "Automatic" when nothing else decides. */
export const PREFERRED = ['claude', 'codex', 'opencode', 'agy', 'pi', 'copilot', 'cursor', 'qwen', 'amp', 'droid', 'kilo', 'letta', 'qodercli', 'devin', 'hermes', 'kimi', 'kiro', 'grok', 'cline', 'omp', 'mastracode', 'maki', 'muse'];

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

/** Settings files for the orchestrator's folder: { relative path: content }. */
export function harnessFiles(kind, cli) {
  return HARNESSES[kind]?.files?.(cli) ?? {};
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

export function isKnownKind(kind) {
  return Object.hasOwn(HARNESSES, kind);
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
