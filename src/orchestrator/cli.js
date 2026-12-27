// The `vicar` command the orchestrator agent runs in its shell. Each command
// maps onto one of Vicar's tools (tools.js), so confirmations, task tracking
// and memory work the same whichever agent is thinking. `say` is how the
// agent talks to the user; `submit` returns the result of a background job.

/** What a plan may run, besides `wake`. */
export const PLANNABLE = ['start', 'send', 'later', 'say', 'run', 'close', 'interrupt'];

const COMMANDS = {
  say: {
    special: 'say',
    rest: 'text',
    flags: { card: 'cards:many' },
    usage: `say "<what to tell the user>" [--card '<task id> <point> | <point>']`,
    help: 'Speak to the user. The only thing they hear. --card (once per finished task) puts a short written version on the overview.',
  },
  ask: {
    special: 'ask',
    rest: 'text',
    flags: { option: 'options:many', why: 'why' },
    usage: 'ask "<one question>" --why "<what depends on the answer>" [--option "<answer>" ...]',
    help: 'Ask the user what you must know before you give an agent its task, in place of say. Only when it is really unclear and a wrong guess would cost them. Up to four --option answers they can pick; the last word stays theirs.',
  },
  sessions: {
    tool: 'list_sessions',
    flags: { machine: 'machine', all: 'include_shells:bool' },
    usage: 'sessions [--machine M] [--all]',
    help: 'Agent sessions on all machines: id, agent, status, machine, folder. --all adds plain shells.',
  },
  machines: { tool: 'list_machines', usage: 'machines', help: 'Connected machines.' },
  read: { tool: 'read_session', pos: ['session'], flags: { lines: 'lines:int' }, usage: 'read <session> [--lines N]', help: 'Recent output of a session (default 30 lines).' },
  changes: {
    tool: 'session_changes',
    pos: ['session'],
    flags: { diff: 'diff:bool', file: 'file', commit: 'commit' },
    usage: 'changes <session> [--diff | --file <path>] [--commit <hash>]',
    help: "What really changed in a session's folder, from git: files, line counts and the last commits. --diff shows the lines, --file those of one file, --commit what one commit did.",
  },
  send: {
    tool: 'send_prompt',
    pos: ['session'],
    rest: 'text',
    flags: { attach: 'attach', anyway: 'anyway:bool' },
    usage: 'send <session> "<prompt>" [--attach <attachment id,...>] [--anyway]',
    help: 'Give an agent a task. It works in the background; Vicar tells you when it is done. --attach copies files the user attached into its folder and names them in the prompt. A session with a cold prompt cache does not get it: suggest a new session to the user; --anyway sends it all the same, only when the user chose that.',
  },
  later: {
    tool: 'send_later',
    pos: ['session'],
    rest: 'text',
    flags: { anyway: 'anyway:bool' },
    usage: 'later <session> "<prompt>" [--anyway]',
    help: 'Give a busy agent its next task: it goes out when the current turn ends, or after the reset when the agent is stopped at its usage limit. --anyway as for send.',
  },
  start: {
    tool: 'start_agent',
    pos: ['kind', 'cwd'],
    flags: { name: 'name', machine: 'machine', prompt: 'prompt', model: 'model', effort: 'effort', placement: 'placement', target: 'target', args: 'args:list', worktree: 'worktree:bool' },
    usage: 'start <kind|default> <folder> [--name N] [--machine M] [--worktree] [--prompt "<task>"] [--model M] [--effort E] [--placement new_workspace|new_tab|split] [--target T] [--args "<extra args>"]',
    help: 'Start a new agent (claude, codex, opencode, agy, pi, copilot, cursor, qwen, ...) in a folder, optionally with a first task. "default" is the agent the user set as their default. Without --model and --effort it gets the model and effort the user set for that agent: pass them only when the user named one. --worktree gives it a copy of the project with a branch of its own (git worktree), for work next to another agent in the same project; changes that are not committed are not in it.',
  },
  wait: { tool: 'wait_for_session', pos: ['session'], flags: { timeout: 'timeout_seconds:int' }, usage: 'wait <session> [--timeout SECONDS]', help: 'Wait until an agent stops working (max 300 s). Only when the user wants to wait.' },
  answer: {
    tool: 'answer_session',
    pos: ['session', 'option:int'],
    flags: { keys: 'keys:list', summary: 'summary', text: 'text', pick: 'pick' },
    usage: 'answer <session> <option number> [--text "<own answer>"]   |   answer <session> --pick "<numbers>" [--text "<own answer>"]   |   answer <session> --keys "<key...>" --summary "<what this does>"',
    help: "Answer a blocked agent's question: the option number from its list (--text with the user's own words for a \"type something\" option; --pick \"1 3\" ticks those options where several can be ticked, then sends them, with --text for words of the user's own next to them). --keys presses keys instead (esc, y, ...; Vicar asks the user first).",
  },
  interrupt: { tool: 'interrupt_session', pos: ['session'], usage: 'interrupt <session>', help: 'Stop the current turn of a working agent (asks the user first).' },
  close: { tool: 'close_session', pos: ['session'], usage: 'close <session>', help: 'Close a session and end its process (asks the user first).' },
  focus: { tool: 'focus_session', pos: ['session'], usage: 'focus <session>', help: "Bring a session to the front in the user's herdr." },
  rename: { tool: 'rename_session', pos: ['session', 'name'], usage: 'rename <session> <name>', help: 'Give a session a short name.' },
  run: { tool: 'run_command', pos: ['cwd'], rest: 'command', flags: { machine: 'machine' }, usage: 'run <folder> "<command>" [--machine M]', help: 'Run a shell command in a new pane (asks the user first).' },
  remember: {
    tool: 'remember',
    pos: ['kind'],
    rest: 'text',
    flags: { title: 'title', when: 'when', steps: 'steps' },
    usage: 'remember preference|rule|fact|note "<text>"   |   remember playbook --title T --when W --steps -',
    help: 'Save a lasting preference, rule, fact (what a word means, how the setup is), note or playbook.',
  },
  recall: {
    tool: 'recall',
    rest: 'query',
    flags: { from: 'from:int' },
    usage: 'recall "<query, id or note title>" [--from N]',
    help: 'Search memory, notes and earlier conversations (a line each). A note\'s exact title opens it, "Title#Heading" only that section; a playbook\'s id gives its steps.',
  },
  forget: { tool: 'forget', rest: 'query', usage: 'forget "<query, id or note title>"', help: 'Archive a memory item that is wrong, or a note by its exact title.' },
  note: {
    tool: 'write_note',
    pos: ['title'],
    rest: 'text',
    flags: { replace: 'replace:bool' },
    usage: 'note "<title>" "<text>" [--replace]',
    help: 'Write a Markdown note, or add to the one with that title; --replace rewrites it. Link others with [[Title]].',
  },
  plan: {
    tool: 'plan',
    flags: { at: 'at', in: 'in', every: 'every', online: 'online', offline: 'offline', reach: 'reach', done: 'done', after: 'after', until: 'until', cancel: 'cancel' },
    usage: 'plan [--at T | --in D] [--every E] [--online M] [--offline M] [--reach host:port|URL] [--done <session> | --after <plan id>] [--until T] -- <command>   |   plan   |   plan --cancel <id>',
    help: `Run one of these commands later: ${PLANNABLE.join(', ')}, or wake "<what to look at then>", which gives you a turn. It runs once all conditions hold. T is the user's local time: 22:00, "tomorrow 08:00", "fri 08:00", "2026-03-01 08:00". D is 30m, 2h, 3d. E is day, weekdays, mon,thu (with --at) or 6h. --online/--offline: a machine from the snapshot; --reach: anything else that answers; --done: an agent has finished; --after: the agent another plan (start or send) gives its task to has finished it, for chains; --until: give up then (default 14 days for conditions). Alone it lists the plans.`,
  },
  wake: { special: 'wake', rest: 'text', hidden: true, usage: 'plan ... -- wake "<text>"', help: '' },
  tasks: {
    tool: 'list_tasks',
    flags: { find: 'find', days: 'days:int' },
    usage: 'tasks [--find "<words>"] [--days N]',
    help: 'Tasks you handed to agents and their state. With --find (words in the task, its answer, session or folder) or --days, all there ever were, with how they ended.',
  },
  usage: {
    tool: 'usage_limits',
    pos: ['session'],
    flags: { check: 'check:bool' },
    usage: 'usage [<session> --check]',
    help: "Usage limits of the agents' accounts (5-hour, weekly) and full context windows. --check opens that agent's usage view to read them now: only when the user asks, and only on an idle session.",
  },
  submit: { special: 'submit', rest: 'text', hidden: true, usage: 'submit -', help: 'Return the result of a [Vicar maintenance] job.' },
};

export function cliHelp(cli = 'vicar') {
  const lines = [`Usage: ${cli} <command> [arguments]. A lone - reads that text from stdin (use a heredoc for long text).`, ''];
  for (const c of Object.values(COMMANDS)) {
    if (c.hidden) continue;
    lines.push(`  ${cli} ${c.usage}`, `      ${c.help}`);
  }
  lines.push('', 'Sessions are ids like local/w1:p2 (from the snapshot or "sessions") or unique agent names.');
  return lines.join('\n');
}

/**
 * Turn argv into { command, tool?, special?, args } or throw a usage error.
 * @param {string[]} argv
 * @param {string|undefined} stdin  text for a "-" argument
 */
export function parseCli(argv, stdin) {
  const [name, ...rest] = argv.map(String);
  if (!name || name === 'help' || name === '--help' || name === '-h') return { command: 'help' };
  const spec = COMMANDS[name];
  if (!spec) throw new Error(`Unknown command "${name}". Run "vicar help".`);
  const args = {};
  const positional = [];
  const flags = spec.flags ?? {};
  let onlyPositional = false;
  if (name === 'plan') {
    // From the first word that is no option on, it is the command to run then.
    let at = 0;
    while (at < rest.length && rest[at].startsWith('--') && rest[at].length > 2) at += rest[at].includes('=') ? 1 : 2;
    const inner = rest.splice(at);
    if (inner[0] === '--') inner.shift();
    if (inner.length) Object.assign(args, plannedCommand(inner, stdin));
  }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!onlyPositional && a === '--') {
      onlyPositional = true;
      continue;
    }
    if (!onlyPositional && a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
      const target = flags[key];
      if (!target) {
        if (spec.rest) {
          positional.push(a); // part of free text, e.g. "fix the --verbose flag"
          continue;
        }
        throw new Error(`Unknown option --${key} for "${name}". Usage: vicar ${spec.usage}`);
      }
      const [param, type] = target.split(':');
      if (type === 'bool') {
        args[param] = eq > 0 ? !/^(0|false|no)$/i.test(a.slice(eq + 1)) : true;
        continue;
      }
      let value = eq > 0 ? a.slice(eq + 1) : rest[++i];
      if (value === undefined) throw new Error(`--${key} needs a value. Usage: vicar ${spec.usage}`);
      if (value === '-') value = stdin ?? '';
      if (type === 'many') (args[param] ??= []).push(value);
      else args[param] = convert(value, type, key);
      continue;
    }
    positional.push(a);
  }
  const pos = (spec.pos ?? []).map((p) => p.split(':'));
  for (let i = 0; i < pos.length && positional.length; i++) {
    const [param, type] = pos[i];
    const value = positional.shift();
    if (type === 'int' && !/^\d+$/.test(value)) throw new Error(`"${value}" is not a number. Usage: vicar ${spec.usage}`);
    args[param] = type === 'int' ? Number(value) : value;
  }
  if (spec.rest && positional.length) {
    args[spec.rest] = positional.length === 1 && positional[0] === '-' ? stdin ?? '' : positional.join(' ');
  } else if (positional.length) {
    throw new Error(`Too many arguments for "${name}". Usage: vicar ${spec.usage}`);
  }
  for (const [p] of pos) {
    if (args[p] === '-') args[p] = (stdin ?? '').trim();
  }
  if (name === 'remember' && !['preference', 'rule', 'fact', 'note', 'playbook'].includes(args.kind)) {
    throw new Error(`remember needs the kind first: preference, rule, fact, note or playbook. Usage: vicar ${spec.usage}`);
  }
  return { command: name, tool: spec.tool, special: spec.special, args };
}

/** The command inside a plan, checked now rather than at night. */
function plannedCommand(argv, stdin) {
  const inner = argv[0] === 'vicar' || argv[0].endsWith('/vicar') ? argv.slice(1) : argv;
  if (!PLANNABLE.includes(inner[0]) && inner[0] !== 'wake') throw new Error(`A plan can run ${PLANNABLE.join(', ')} or wake, not "${inner[0] ?? ''}".`);
  const { command, tool, args } = parseCli(inner, stdin);
  return { argv: inner, ...(inner.includes('-') || inner.some((a) => a.endsWith('=-')) ? { stdin: stdin ?? '' } : {}), command, tool, args };
}

function convert(value, type, key) {
  if (type === 'int') {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) throw new Error(`--${key} needs a number`);
    return n;
  }
  if (type === 'list') return words(value, key);
  return value;
}

/** Split like a shell does: "-c 'a b'" is two words. */
function words(text, key) {
  const out = [];
  const re = /\s*((?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+)/gsy;
  let at = 0;
  for (let m; (m = re.exec(text)); at = re.lastIndex) {
    out.push(m[1].replace(/\\(.)|"((?:[^"\\]|\\.)*)"|'([^']*)'/gs, (_all, esc, dq, sq) => esc ?? sq ?? dq.replace(/\\(["\\$`])/g, '$1')));
  }
  if (text.slice(at).trim()) throw new Error(`--${key} has a quote that is not closed`);
  return out;
}

/** What is wrong with a question to the user, or null. It is heard, so it has to be short. */
function askProblem({ text, why, options }) {
  if (!text) return `there is no question. Usage: vicar ${COMMANDS.ask.usage}`;
  if (!why) return 'say with --why what depends on the answer. If nothing important does, decide it yourself and tell the user what you assumed.';
  if (text.length > 300 || why.length > 200) return 'too long. One short question of at most 300 characters, and --why of at most 200.';
  if (options.length === 1 || options.length > 4 || options.some((o) => o.length > 80)) return 'give two to four --option answers of at most 80 characters each, or none.';
  return null;
}

/**
 * Run one `vicar` invocation.
 * @param {object} ctx
 * @param {(name: string, args: object) => Promise<{ok: boolean, text: string}>} ctx.runTool
 * @param {(text: string) => string} ctx.say
 * @param {(question: {text: string, options: string[], why: string}) => {ok: boolean, text: string}} ctx.ask
 * @param {(text: string) => string} ctx.submit
 * @returns {Promise<{ok: boolean, text: string}>}
 */
export async function runCli(argv, stdin, ctx) {
  let parsed;
  try {
    parsed = parseCli(Array.isArray(argv) ? argv : [], stdin);
  } catch (err) {
    return { ok: false, text: err.message };
  }
  if (parsed.command === 'help') return { ok: true, text: cliHelp() };
  if (parsed.special === 'say') {
    const text = String(parsed.args.text ?? '').trim();
    if (!text) return { ok: false, text: 'Nothing to say. Usage: vicar say "<text>"' };
    return { ok: true, text: ctx.say(text, parsed.args.cards ?? []) };
  }
  if (parsed.special === 'ask') {
    const line = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
    const question = { text: line(parsed.args.text), why: line(parsed.args.why), options: [...new Set((parsed.args.options ?? []).map(line).filter(Boolean))] };
    const wrong = askProblem(question);
    return wrong ? { ok: false, text: `Not asked: ${wrong}` } : ctx.ask(question);
  }
  if (parsed.special === 'submit') {
    const text = String(parsed.args.text ?? '').trim();
    if (!text) return { ok: false, text: 'Nothing to submit.' };
    return { ok: true, text: ctx.submit(text) };
  }
  if (parsed.special) return { ok: false, text: `Only as part of a plan: vicar ${COMMANDS[parsed.command].usage}` };
  return ctx.runTool(parsed.tool, parsed.args);
}
