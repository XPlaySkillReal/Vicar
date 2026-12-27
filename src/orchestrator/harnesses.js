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

// Choosing model and effort for a session (startOptions below), as each agent
// documents it. Nothing here changes the agent's saved settings, except where
// its own slash command does (Qwen Code and Maki remember the last level):
//   model.flag     start option for the model; model.env a variable for it
//   model.list     the command (arguments to its program) that lists models,
//                  and how to read its output; model.suggest: names it always takes
//   effort.levels  what it can be set to; a model may support fewer of them
//   effort.flag    start option for the level, or effort.args(level),
//                  effort.env (a variable), effort.command(level): a slash
//                  command Vicar types once the agent is ready
//   effort: null   the level is part of the model's name (model.hint says so)
//   free           as the orchestrator it runs every command without asking
//   sub            the subcommand that takes these options
//   start          everything at once, for agents that need a settings text or file
const L = ['low', 'medium', 'high', 'xhigh', 'max'];
const IN_NAME = 'model name, with its level, e.g. gpt-5.5-high';
const lines = (out) => out.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/[\w.:/@-]+$/.test(l)).map((id) => ({ id }));
const tabbed = (out) =>
  out
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([id, label]) => label && /^[\w.:/@-]+$/.test(id.trim()))
    .map(([id, label]) => ({ id: id.trim(), label: label.trim() }));

const dashed = (out) =>
  out
    .split('\n')
    .map((l) => /^([\w.:/@-]+)\s+-\s+(.+)$/.exec(l.trim()))
    .filter(Boolean)
    .map(([, id, label]) => ({ id, label: label.replace(/\s*\((current|default)[^)]*\)/gi, '') }));

/** OpenCode and Kilo: the level ("variant") belongs to the agent mode that starts, in the config they read from a variable. */
const inlineConfig = (variable, mode) => ({ model, effort }) =>
  model ? { env: { [variable]: JSON.stringify({ model, agent: { [mode]: { model, ...(effort ? { variant: effort } : {}) } } }) } } : {};

/**
 * Claude Code as the orchestrator needs only its shell (and Read, for attached
 * files). Every other tool, skill and MCP server is text it would read again
 * with each model call. `say`, `ask` and `submit` end a turn: without the hook the
 * model is called once more, with the whole conversation, to add nothing.
 */
const leanClaude = (cli) => ({
  autoMemoryEnabled: false, // Vicar keeps the memory
  autoCompactWindow: 100000, // the smallest it takes
  hooks: {
    PostToolUse: [
      {
        matcher: 'Bash',
        hooks: ['say', 'ask', 'submit'].map((c) => ({ type: 'command', if: `Bash(${cli} ${c}:*)`, command: `echo '{"continue":false,"stopReason":"Done."}'` })),
      },
    ],
  },
});

export const HARNESSES = {
  claude: {
    glyph: 'Cl',
    label: 'Claude Code',
    bin: 'claude',
    args: (cli) => ['--allowedTools', `Bash(${cli}:*)`, '--tools=Bash,Read', '--strict-mcp-config', '--settings', JSON.stringify(leanClaude(cli))],
    login: 'claude auth login',
    model: { flag: '--model', suggest: ['fable', 'opus', 'sonnet', 'haiku'] },
    effort: { levels: L, flag: '--effort' },
  },
  codex: {
    glyph: 'Cx',
    label: 'Codex',
    bin: 'codex',
    // Its sandbox lets it write only to its own folder (and temporary files).
    // It has no way to allow just `vicar`, so there are no approval prompts,
    // and none to allow just 127.0.0.1, so it has the whole network: it can
    // read this computer's files and send them. No web pages at least.
    args: () => ['--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'sandbox_workspace_write.network_access=true', '-c', 'web_search=disabled'],
    free: true,
    login: 'codex login',
    model: { flag: '--model' },
    effort: { levels: ['minimal', ...L, 'ultra'], args: (level) => ['-c', `model_reasoning_effort=${level}`] },
  },
  opencode: {
    glyph: 'Oc',
    label: 'OpenCode',
    bin: 'opencode',
    // Other shell commands ask first.
    files: (cli) => ({ 'opencode.json': json({ $schema: 'https://opencode.ai/config.json', permission: { bash: { '*': 'ask', [cli]: 'allow', [`${cli} *`]: 'allow' } } }) }),
    // OpenCode 2 has no --model and reads the variable only in a server of its own.
    model: { list: { args: ['models'], parse: lines }, hint: 'provider/model' },
    effort: { levels: ['none', 'minimal', ...L], needsModel: true },
    start: async (choice, { major }) => ({ ...inlineConfig('OPENCODE_CONFIG_CONTENT', 'build')(choice), args: choice.model && (await major()) >= 2 ? ['--standalone'] : [] }),
  },
  agy: {
    short: 'Antigravity', glyph: 'Ag',
    label: 'Antigravity CLI',
    bin: 'agy',
    // Session-only settings; never written to the user's settings.json.
    args: (cli) => ['--settings', JSON.stringify({ permissions: { allow: [`command(${cli})`] } })],
    login: 'agy login',
    model: { flag: '--model', list: { args: ['models'], parse: tabbed } },
    effort: { levels: ['none', ...L], flag: '--effort' },
  },
  pi: { free: true, glyph: 'Pi', label: 'pi', bin: 'pi', model: { flag: '--model' }, effort: { levels: ['off', 'minimal', ...L], flag: '--thinking' } }, // no permission prompts
  copilot: {
    short: 'Copilot', glyph: 'Co',
    label: 'GitHub Copilot CLI',
    bin: 'copilot',
    args: (cli) => ['--allow-tool', `shell(${cli}:*)`],
    model: { flag: '--model', suggest: ['auto'] },
    effort: { levels: L, flag: '--effort' },
  },
  cursor: {
    short: 'Cursor', glyph: 'Cu',
    label: 'Cursor CLI',
    bin: 'cursor-agent',
    files: (cli) => ({ '.cursor/cli.json': json({ permissions: { allow: [`Shell(${cli})`, 'Shell(vicar)'], deny: [] } }) }),
    model: { flag: '--model', list: { args: ['models'], parse: dashed }, hint: IN_NAME },
    effort: null,
  },
  qwen: {
    glyph: 'Qw',
    label: 'Qwen Code',
    bin: 'qwen',
    args: (cli) => ['--allowed-tools', `Bash(${cli})`, `Bash(${cli} *)`],
    model: { flag: '--model' },
    effort: { levels: L, command: (level) => `/effort ${level}` },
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
    model: { flag: '--model', hint: 'provider/model' },
    effort: { levels: ['none', 'minimal', ...L], flag: '--effort' },
  },
  droid: {
    short: 'Droid', glyph: 'Dr',
    label: 'Factory Droid',
    bin: 'droid',
    files: (cli) => ({ '.factory/settings.json': json({ commandAllowlist: [cli] }) }),
    model: {},
    effort: { levels: ['off', 'none', 'minimal', ...L] },
    // Its options for these only work in `droid exec`; a session takes them from a settings file.
    start: async ({ model, effort }, { file }) => (model || effort ? { args: ['--settings', await file('droid', json({ ...(model ? { model } : {}), ...(effort ? { reasoningEffort: effort } : {}) }))] } : {}),
  },
  kilo: {
    short: 'Kilo', glyph: 'Kl',
    label: 'Kilo CLI',
    bin: 'kilo',
    files: (cli) => ({ '.kilo/kilo.json': json({ permission: { bash: { '*': 'ask', [cli]: 'allow', [`${cli} *`]: 'allow' } } }) }),
    model: { list: { args: ['models'], parse: lines }, hint: 'provider/model' },
    effort: { levels: ['none', 'minimal', ...L], needsModel: true },
    start: inlineConfig('KILO_CONFIG_CONTENT', 'code'),
  },
  letta: {
    glyph: 'Le',
    label: 'Letta Code',
    bin: 'letta',
    files: (cli) => ({ '.letta/settings.json': json({ permissions: { allow: [`Bash(${cli}:*)`] } }) }),
    model: { flag: '--model', hint: IN_NAME },
    effort: null,
  },
  qodercli: {
    short: 'Qoder', glyph: 'Qo',
    label: 'Qoder CLI',
    bin: 'qodercli',
    files: (cli) => ({ '.qoder/settings.json': json({ permissions: { allow: [`Bash(${cli})`, `Bash(${cli}:*)`] } }) }),
    model: { flag: '--model', suggest: ['auto', 'ultimate', 'performance', 'efficient'] },
    effort: { levels: L, flag: '--reasoning-effort' },
  },
  devin: {
    short: 'Devin', glyph: 'Dv',
    label: 'Devin CLI',
    bin: 'devin',
    files: (cli) => ({ '.devin/config.json': json({ permissions: { allow: [`Exec(${cli})`] } }) }),
    model: { flag: '--model', suggest: ['opus', 'sonnet', 'swe', 'gpt', 'codex', 'gemini'] },
    effort: null,
  },
  hermes: { short: 'Hermes', glyph: 'He', label: 'Hermes Agent', bin: 'hermes', sub: 'chat', model: { flag: '--model', hint: 'provider/model' }, effort: { levels: ['none', 'minimal', ...L, 'ultra'], flag: '--reasoning' } }, // only asks for dangerous commands
  kimi: { glyph: 'Ki', label: 'Kimi Code', bin: 'kimi', model: { flag: '--model' }, effort: { levels: L, env: 'KIMI_MODEL_THINKING_EFFORT' } },
  kiro: { short: 'Kiro', glyph: 'Kr', label: 'Kiro CLI', bin: 'kiro-cli', sub: 'chat', model: { flag: '--model' }, effort: { levels: L, flag: '--effort' } },
  grok: { short: 'Grok', glyph: 'Gk', label: 'Grok Build', bin: 'grok', model: { flag: '--model' }, effort: { levels: L, flag: '--effort' } },
  cline: { short: 'Cline', glyph: 'Cn', label: 'Cline CLI', bin: 'cline', model: { flag: '--model' }, effort: { levels: ['none', 'low', 'medium', 'high', 'xhigh'], flag: '--thinking' } },
  omp: { free: true, glyph: 'Op', label: 'oh-my-pi', bin: 'omp', model: { flag: '--model' }, effort: { levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'auto'], flag: '--thinking' } }, // no permission prompts
  mastracode: { glyph: 'Ma', label: 'Mastra Code', bin: 'mastracode', model: { env: 'MASTRACODE_MODEL_ID', hint: 'provider/model' }, effort: { levels: ['off', ...L], command: (level) => `/think ${level}` } },
  maki: { glyph: 'Mk', label: 'Maki', bin: 'maki', model: { flag: '--model', hint: 'provider/model' }, effort: { levels: ['off', 'adaptive', 'minimal', ...L], command: (level) => `/thinking ${level}` } },
  muse: { glyph: 'Mu', label: 'Muse Code', bin: 'muse', model: { flag: '--model' }, effort: { levels: ['none', 'minimal', ...L, 'ultra'], flag: '--reasoning-effort' } },
};

/**
 * Every agent kind Vicar offers (herdr knows a few more; Gemini CLI is left out
 * on purpose), in the order "Automatic" prefers when nothing else decides.
 */
export const AGENT_KINDS = Object.keys(HARNESSES);

/** What the web UI needs to name the agents. */
export function harnessPresets() {
  return Object.fromEntries(Object.entries(HARNESSES).map(([kind, h]) => [kind, { label: h.label, short: h.short ?? h.label, glyph: h.glyph, free: Boolean(h.free) }]));
}

export function harnessLabel(kind) {
  return HARNESSES[kind]?.label ?? kind;
}

export function harnessBin(kind) {
  return HARNESSES[kind]?.bin ?? kind;
}

/** Start options for the orchestrator agent: Vicar's own, then the user's extra arguments. */
export function harnessArgs(kind, cli, extra = '') {
  return [...(HARNESSES[kind]?.args?.(cli) ?? []), ...splitArgs(extra)];
}

/** What a model name may look like: it goes on a command line. */
export const MODEL_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _.:/@#+=,()[\]-]{0,120}$/u;

/** Throws when this agent cannot be started like that. */
export function checkChoice(kind, { model, effort }) {
  const h = HARNESSES[kind];
  if (model && !MODEL_NAME.test(model)) throw new Error(`"${model}" is not a model name.`);
  if (!effort) return;
  if (!h.effort) throw new Error(`${h.label} has no separate effort level: it is part of the model's name.`);
  if (!h.effort.levels.includes(effort)) throw new Error(`${h.label} does not know the effort level "${effort}". It takes: ${h.effort.levels.join(', ')}.`);
  if (h.effort.needsModel && !model) throw new Error(`${h.label} takes an effort level only together with a model.`);
}

/**
 * How to start an agent with a model and an effort level (either may be empty):
 * arguments that go before any others, variables for its pane, and slash
 * commands to type once it is ready.
 * @param {() => object} getHost  the machine it starts on (hosts.js); only asked if needed, may throw
 * @returns {Promise<{args: string[], env: object, commands: string[]}>}
 */
export async function startOptions(kind, { model = '', effort = '' }, getHost) {
  const h = HARNESSES[kind];
  const out = { args: [], env: {}, commands: [] };
  if (!h || (!model && !effort)) return out;
  if (h.start) {
    const major = async () => {
      try {
        return Number(/(\d+)\.\d+/.exec(await getHost().runCommand(h.bin, ['--version'], { timeoutMs: 15000 }))?.[1] ?? 0);
      } catch {
        return 0;
      }
    };
    return { ...out, ...(await h.start({ model, effort }, { major, file: (name, text) => getHost().keepFile(name, text) })) };
  }
  if (model) {
    if (h.model.env) out.env[h.model.env] = model;
    else out.args.push(h.model.flag, model);
  }
  if (effort && h.effort) {
    const e = h.effort;
    if (e.flag) out.args.push(e.flag, effort);
    else if (e.args) out.args.push(...e.args(effort));
    else if (e.env) out.env[e.env] = effort;
    else out.commands.push(e.command(effort));
  }
  if (h.sub && out.args.length) out.args.unshift(h.sub);
  return out;
}

/** What can be chosen for this agent, and how to find the names. */
export function modelSupport(kind) {
  const { model: m, effort: e } = HARNESSES[kind] ?? {};
  if (!m) return null;
  return { canList: Boolean(m.list), suggest: (m.suggest ?? []).map((id) => ({ id })), hint: m.hint ?? null, efforts: e?.levels ?? [], effortNeedsModel: Boolean(e?.needsModel) };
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
