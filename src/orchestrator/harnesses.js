// The coding agents ("harnesses") the orchestrator can think with. Vicar does
// not talk to any of them through an adapter or API: herdr starts the agent in
// a pane, Vicar types into it and the agent uses Vicar's `vicar` command in
// its own shell.
//
// For each agent: its name (and two-letter badge in the web UI), the program herdr starts (`herdr agent start
// --kind`), and how Vicar lets it run `vicar` without asking each time:
// start options (`args`) and/or settings files in the orchestrator's own folder
// (`files`). Both only pre-approve the `vicar` command; everything else keeps
// the agent's normal permission rules. A settings file an agent does not know
// is ignored. Where no such setting exists, the agent asks once in its
// terminal; Vicar tells the user and waits.

const json = (v) => JSON.stringify(v, null, 2) + '\n';

// Choosing the model: `model.flag` is the agent's start option for it. Where
// the agent can list its models, `model.list` is the command (arguments to its
// program) and how to read its output; `model.suggest` are names it always
// takes. Agents without `model` pick their model themselves (their own
// settings, or the extra start options).
const lines = (out) => out.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/[\w.:/@-]+$/.test(l)).map((id) => ({ id }));
const tabbed = (out) =>
  out
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([id, label]) => label && /^[\w.:/@-]+$/.test(id.trim()))
    .map(([id, label]) => ({ id: id.trim(), label: label.trim() }));

export const HARNESSES = {
  claude: {
    glyph: 'Cl',
    label: 'Claude Code',
    bin: 'claude',
    args: (cli) => ['--allowedTools', `Bash(${cli}:*)`],
    login: 'claude auth login',
    model: { flag: '--model', suggest: ['fable', 'opus', 'sonnet', 'haiku'] },
  },
  codex: {
    glyph: 'Cx',
    label: 'Codex',
    bin: 'codex',
    // Sandboxed to its own folder, without approval prompts, but allowed to
    // reach Vicar on 127.0.0.1.
    args: () => ['--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'sandbox_workspace_write.network_access=true'],
    login: 'codex login',
    model: { flag: '--model' },
  },
  opencode: {
    glyph: 'Oc',
    label: 'OpenCode',
    bin: 'opencode',
    // Other shell commands ask first.
    files: (cli) => ({ 'opencode.json': json({ $schema: 'https://opencode.ai/config.json', permission: { bash: { '*': 'ask', [cli]: 'allow', [`${cli} *`]: 'allow' } } }) }),
    model: { flag: '--model', list: { args: ['models'], parse: lines }, hint: 'provider/model' },
  },
  agy: {
    short: 'Antigravity', glyph: 'Ag',
    label: 'Antigravity CLI',
    bin: 'agy',
    // Session-only settings; never written to the user's settings.json.
    args: (cli) => ['--settings', JSON.stringify({ permissions: { allow: [`command(${cli})`] } })],
    login: 'agy login',
    model: { flag: '--model', list: { args: ['models'], parse: tabbed } },
  },
  pi: { glyph: 'Pi', label: 'pi', bin: 'pi', model: { flag: '--model' } }, // no permission prompts
  copilot: {
    short: 'Copilot', glyph: 'Co',
    label: 'GitHub Copilot CLI',
    bin: 'copilot',
    args: (cli) => ['--allow-tool', `shell(${cli}:*)`],
    model: { flag: '--model' },
  },
  cursor: {
    short: 'Cursor', glyph: 'Cu',
    label: 'Cursor CLI',
    bin: 'cursor-agent',
    files: (cli) => ({ '.cursor/cli.json': json({ permissions: { allow: [`Shell(${cli})`, 'Shell(vicar)'], deny: [] } }) }),
    model: { flag: '--model' },
  },
  qwen: {
    glyph: 'Qw',
    label: 'Qwen Code',
    bin: 'qwen',
    args: (cli) => ['--allowed-tools', `Bash(${cli})`, `Bash(${cli} *)`],
    model: { flag: '--model' },
  },
  amp: {
    glyph: 'Am',
    label: 'Amp',
    bin: 'amp',
    files: (cli) => ({
      '.amp/settings.json': json({
        'amp.permissions': [cli, `${cli} *`].map((cmd) => ({ tool: 'Bash', matches: { cmd }, action: 'allow' })),
      }),
    }),
  },
  droid: {
    short: 'Droid', glyph: 'Dr',
    label: 'Factory Droid',
    bin: 'droid',
    files: (cli) => ({ '.factory/settings.json': json({ commandAllowlist: [cli] }) }),
  },
  kilo: {
    short: 'Kilo', glyph: 'Kl',
    label: 'Kilo CLI',
    bin: 'kilo',
    files: (cli) => ({ '.kilo/kilo.json': json({ permission: { bash: { '*': 'ask', [cli]: 'allow', [`${cli} *`]: 'allow' } } }) }),
    model: { flag: '--model', list: { args: ['models'], parse: lines }, hint: 'provider/model' },
  },
  letta: {
    glyph: 'Le',
    label: 'Letta Code',
    bin: 'letta',
    files: (cli) => ({ '.letta/settings.json': json({ permissions: { allow: [`Bash(${cli}:*)`] } }) }),
  },
  qodercli: {
    short: 'Qoder', glyph: 'Qo',
    label: 'Qoder CLI',
    bin: 'qodercli',
    files: (cli) => ({ '.qoder/settings.json': json({ permissions: { allow: [`Bash(${cli})`, `Bash(${cli}:*)`] } }) }),
  },
  devin: {
    short: 'Devin', glyph: 'Dv',
    label: 'Devin CLI',
    bin: 'devin',
    files: (cli) => ({ '.devin/config.json': json({ permissions: { allow: [`Exec(${cli})`] } }) }),
  },
  hermes: { short: 'Hermes', glyph: 'He', label: 'Hermes Agent', bin: 'hermes' }, // only asks for dangerous commands
  kimi: { glyph: 'Ki', label: 'Kimi Code', bin: 'kimi' },
  kiro: { short: 'Kiro', glyph: 'Kr', label: 'Kiro CLI', bin: 'kiro-cli' },
  grok: { short: 'Grok', glyph: 'Gk', label: 'Grok Build', bin: 'grok' },
  cline: { short: 'Cline', glyph: 'Cn', label: 'Cline CLI', bin: 'cline' },
  omp: { glyph: 'Op', label: 'oh-my-pi', bin: 'omp', model: { flag: '--model' } }, // no permission prompts
  mastracode: { glyph: 'Ma', label: 'Mastra Code', bin: 'mastracode' },
  maki: { glyph: 'Mk', label: 'Maki', bin: 'maki' },
  muse: { glyph: 'Mu', label: 'Muse Code', bin: 'muse' },
};

/**
 * Every agent kind Vicar offers (herdr knows a few more; Gemini CLI is left out
 * on purpose), in the order "Automatic" prefers when nothing else decides.
 */
export const AGENT_KINDS = Object.keys(HARNESSES);

/** What the web UI needs to name the agents. */
export function harnessPresets() {
  return Object.fromEntries(Object.entries(HARNESSES).map(([kind, h]) => [kind, { label: h.label, short: h.short ?? h.label, glyph: h.glyph }]));
}

export function harnessLabel(kind) {
  return HARNESSES[kind]?.label ?? kind;
}

export function harnessBin(kind) {
  return HARNESSES[kind]?.bin ?? kind;
}

/**
 * Start options for the orchestrator agent: Vicar's defaults, the chosen model
 * and the user's extra arguments (last, so they win where an agent lets a
 * later option override an earlier one).
 */
export function harnessArgs(kind, cli, extra = '', model = '') {
  const flag = HARNESSES[kind]?.model?.flag;
  return [...(HARNESSES[kind]?.args?.(cli) ?? []), ...(flag && model ? [flag, model] : []), ...splitArgs(extra)];
}

/** Whether Vicar can choose this agent's model, and how to find the names. */
export function modelSupport(kind) {
  const m = HARNESSES[kind]?.model;
  if (!m) return null;
  return { flag: m.flag, canList: Boolean(m.list), suggest: (m.suggest ?? []).map((id) => ({ id })), hint: m.hint ?? null };
}

const modelCache = new Map(); // `${host.id}:${kind}` -> { at, models }

/**
 * The models an agent offers on a host: what it lists itself (OpenCode, Kilo,
 * Antigravity) and the names it always takes. Listing errors are returned, not
 * thrown: a free-text name still works.
 * @returns {Promise<{models: {id: string, label?: string}[], error: string|null}>}
 */
export async function listModels(host, kind, { refresh = false } = {}) {
  const spec = HARNESSES[kind]?.model;
  if (!spec) return { models: [], error: null };
  const suggest = (spec.suggest ?? []).map((id) => ({ id }));
  if (!spec.list) return { models: suggest, error: null };
  const key = `${host.id}:${kind}`;
  const hit = modelCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < 10 * 60 * 1000) return { models: hit.models, error: null };
  try {
    const out = await host.runCommand(harnessBin(kind), spec.list.args, { timeoutMs: 30000 });
    const models = [...suggest, ...spec.list.parse(out)];
    if (models.length) modelCache.set(key, { at: Date.now(), models });
    return { models, error: models.length ? null : `${harnessLabel(kind)} listed no models.` };
  } catch (err) {
    return { models: suggest, error: err.message };
  }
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
  const bins = await host.findCommands(AGENT_KINDS.map(harnessBin));
  const result = new Map();
  for (const kind of AGENT_KINDS) result.set(kind, { installed: bins.has(harnessBin(kind)), signedIn: null });
  const logins = await host.loginStatus({ claude: bins.has('claude'), codex: bins.has('codex') }).catch(() => ({}));
  for (const [kind, signedIn] of Object.entries(logins)) {
    if (result.has(kind) && signedIn !== null && signedIn !== undefined) result.get(kind).signedIn = signedIn;
  }
  cache.set(host.id, { at: Date.now(), result });
  return result;
}
