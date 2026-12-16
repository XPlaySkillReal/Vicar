// The orchestrator's hands: every capability the voice agent has over the
// herdr fleet. The orchestrator agent reaches them through its `vicar`
// command (cli.js maps each command onto one of these tools).

import { HerdrError } from '../herdr/rpc.js';
import { describeQuestion } from '../herdr/question.js';
import { AGENT_KINDS, harnessLabel } from './harnesses.js';
import { NotInstalledError, promptAgent, startInPane, waitForAgent } from './launch.js';

export { AGENT_KINDS };

const KEY_PATTERN = /^(?:[a-z0-9]|enter|esc|escape|tab|space|backspace|up|down|left|right|home|end|pageup|pagedown|(?:ctrl|alt|shift)\+[a-z0-9]+)$/i;

/** Tool metadata. `risk: 'confirm'` tools ask the user before they run. */
export const TOOL_DEFS = [
  {
    name: 'list_sessions',
    description:
      'List coding-agent sessions across all connected machines with their status (idle, working, blocked = waiting for approval/answer, done = finished and unseen, unknown). The current list is also included with every user message, so only call this to refresh.',
    input_schema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Only this machine (id or label).' },
        include_shells: { type: 'boolean', description: 'Also list plain shell panes without an agent.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_machines',
    description: 'List machines (herdr servers) Vicar is connected to, with their connection status.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_session',
    description:
      'Read the recent terminal output of a session to see what the agent did, what it is asking, or its final answer. Use before summarizing results to the user.',
    input_schema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Session id like "local/w1:p2", or a unique agent name.' },
        lines: { type: 'integer', minimum: 10, maximum: 400, description: 'How many recent lines (default 80).' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_prompt',
    description:
      'Give an agent a task or follow-up instruction (typed into its prompt and submitted). Fails if the agent is blocked on an approval dialog; use answer_session for that. Returns immediately; the agent works in the background and Vicar reports when it finishes.',
    input_schema: {
      type: 'object',
      properties: {
        session: { type: 'string' },
        text: { type: 'string', description: 'The full instruction for the agent. Be specific and self-contained.' },
      },
      required: ['session', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'start_agent',
    description:
      'Start a new coding agent on a machine in a fresh herdr workspace (default), a new tab of an existing workspace, or a split next to an existing session. Optionally give it a first task right away.',
    input_schema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Machine id or label. Optional if only one machine is online.' },
        kind: { type: 'string', enum: AGENT_KINDS, description: 'Which agent CLI to start.' },
        cwd: { type: 'string', description: 'Working directory on that machine (absolute or starting with ~).' },
        name: { type: 'string', description: 'Short unique name for the session, lowercase, e.g. "api" or "docs".' },
        prompt: { type: 'string', description: 'Optional first task for the agent.' },
        placement: { type: 'string', enum: ['new_workspace', 'new_tab', 'split'], description: 'Default new_workspace.' },
        target: {
          type: 'string',
          description: 'For new_tab: workspace label or id. For split: the session to split next to.',
        },
        args: { type: 'array', items: { type: 'string' }, description: 'Extra command-line arguments for the agent CLI.' },
      },
      required: ['kind', 'cwd'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_for_session',
    description:
      'Wait until a session stops working (idle, done or blocked), up to timeout_seconds. Only use when the user wants to wait for a result now; otherwise let the agent work in the background.',
    input_schema: {
      type: 'object',
      properties: {
        session: { type: 'string' },
        timeout_seconds: { type: 'integer', minimum: 5, maximum: 300 },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'answer_session',
    risk: 'confirm',
    // Picking an option the user just named needs no second confirmation;
    // raw keys, and answers in turns the user did not start, still do.
    userTurnOk: (input) => input.option !== undefined,
    description:
      'Answer a blocked agent\'s question or approval dialog. Prefer `option` (the number from the question\'s option list): Vicar moves to it, checks the highlight and presses Enter. Use `keys` (for example ["esc"], ["y"]) only for dialogs Vicar cannot read as a list. Only do this when the user explicitly decided.',
    input_schema: {
      type: 'object',
      properties: {
        session: { type: 'string' },
        option: { type: 'integer', minimum: 1, description: 'Number of the option to choose (1 = first).' },
        keys: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 12 },
        summary: { type: 'string', description: 'Plain-language description of what this answer does, shown to the user.' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'interrupt_session',
    risk: 'confirm',
    description: 'Interrupt an agent that is working (sends Escape, which stops the current turn in most agent CLIs).',
    input_schema: {
      type: 'object',
      properties: { session: { type: 'string' } },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'close_session',
    risk: 'confirm',
    description: 'Close a session pane and end the process running in it. Destructive.',
    input_schema: {
      type: 'object',
      properties: { session: { type: 'string' } },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'focus_session',
    description: "Bring a session to the front in the user's herdr terminal UI.",
    input_schema: {
      type: 'object',
      properties: { session: { type: 'string' } },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'rename_session',
    description: 'Give an agent session a short memorable name (lowercase letters, digits, - or _).',
    input_schema: {
      type: 'object',
      properties: { session: { type: 'string' }, name: { type: 'string' } },
      required: ['session', 'name'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_command',
    risk: 'confirm',
    description: 'Run a shell command in a new pane on a machine (for builds, tests, servers). Not for talking to agents.',
    input_schema: {
      type: 'object',
      properties: {
        machine: { type: 'string' },
        cwd: { type: 'string' },
        command: { type: 'string' },
      },
      required: ['cwd', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'remember',
    description:
      'Save something to your long-term memory when the user states a lasting preference or rule ("from now on…", "always…", "remember…"), corrects how you do something, or teaches you a procedure. Not for one-off task details, project locations (learned automatically) or secrets.',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['preference', 'rule', 'note', 'playbook'] },
        text: { type: 'string', description: 'For preference/rule/note: one short sentence phrased as an instruction to yourself.' },
        title: { type: 'string', description: 'For playbook: short name.' },
        when: { type: 'string', description: 'For playbook: when it applies.' },
        steps: { type: 'string', description: 'For playbook: numbered steps using your tools.' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall',
    description: 'Search your memory: playbook steps (by id or topic), notes, known projects and what the user asked earlier.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'forget',
    description: 'Archive a memory item the user wants gone or that turned out wrong (by id or description). Reversible.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    description: 'List tasks Vicar handed to agents recently and whether they are still running, blocked or done.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const DEF_BY_NAME = new Map(TOOL_DEFS.map((d) => [d.name, d]));

// --- helpers ----------------------------------------------------------------

function sessionLine(s) {
  const who = [s.agent ?? 'shell', s.name ? `"${s.name}"` : null].filter(Boolean).join(' ');
  const parts = [s.id, who, s.status, `machine ${s.machine}`, `workspace ${s.workspace}`];
  if (s.cwd) parts.push(s.cwd);
  if (s.title) parts.push(`title: ${s.title.slice(0, 60)}`);
  return parts.join(' | ');
}

export function fleetContext(fleet, questions) {
  const machines = fleet.list().map((m) => `${m.label} [${m.id}] ${m.status}${m.error ? ` (${m.error})` : ''}`);
  const sessions = fleet.sessions();
  const lines = [`Machines: ${machines.join('; ') || 'none'}`];
  if (sessions.length) {
    lines.push('Agent sessions (id | agent | status | machine | workspace | cwd | title):');
    for (const s of sessions.slice(0, 60)) lines.push('- ' + sessionLine(s));
    if (sessions.length > 60) lines.push(`… and ${sessions.length - 60} more`);
  } else {
    lines.push('Agent sessions: none running.');
  }
  const open = (questions?.list() ?? []).filter((q) => !q.orchestrator);
  if (open.length) {
    lines.push('Waiting for an answer:');
    for (const q of open.slice(0, 8)) lines.push(`- ${q.sessionId} (${q.label}): ${describeQuestion(q).replace(/\n/g, ' | ')}`);
  }
  return lines.join('\n');
}

/** The open question a session reference points to. */
function questionId(ref, { fleet, questions }) {
  if (questions.get(ref)) return ref;
  const { session } = fleet.resolve(ref);
  return session.id;
}

export function cleanTerminalText(text, maxChars = 7000) {
  let t = String(text ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (t.length > maxChars) t = '…' + t.slice(-maxChars);
  return t;
}

function sanitizeName(name) {
  const n = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return n || null;
}

function uniqueName(machine, base) {
  const taken = new Set(machine.snapshot.agents.map((a) => a.name).filter(Boolean));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const n = `${base.slice(0, 29)}-${i}`;
    if (!taken.has(n)) return n;
  }
  return null;
}

function pickMachine(fleet, ref) {
  if (ref) {
    const m = fleet.findMachine(ref);
    if (!m) throw new Error(`Unknown machine "${ref}". Known: ${fleet.list().map((x) => x.label).join(', ')}`);
    if (m.status !== 'online') throw new Error(`${m.label} is ${m.status}${m.error ? `: ${m.error}` : ''}`);
    return m;
  }
  const online = fleet.list().filter((m) => m.status === 'online');
  if (online.length === 1) return online[0];
  throw new Error(`Specify a machine: ${online.map((m) => m.label).join(', ') || 'none online'}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readTail(machine, paneId, lines = 40, isAgent = true) {
  try {
    const res = isAgent
      ? await machine.call('agent.read', { target: paneId, source: 'recent_unwrapped', lines })
      : await machine.call('pane.read', { pane_id: paneId, source: 'recent_unwrapped', lines });
    return cleanTerminalText(res.read?.text ?? '', 4000);
  } catch {
    return '';
  }
}

// --- tool implementations ---------------------------------------------------

const IMPL = {
  async list_sessions({ machine, include_shells }, { fleet }) {
    if (include_shells) {
      const tree = fleet.tree().filter((m) => !machine || m.id === machine || m.label.toLowerCase() === String(machine).toLowerCase());
      const lines = [];
      for (const m of tree) {
        lines.push(`${m.label} [${m.id}] ${m.status}`);
        for (const w of m.workspaces) {
          for (const p of w.panes) lines.push(`- ${p.id} | ${p.agent ?? 'shell'}${p.name ? ` "${p.name}"` : ''} | ${p.status} | workspace ${w.label} | ${p.cwd ?? ''}`);
        }
      }
      return lines.join('\n') || 'No machines.';
    }
    let sessions = fleet.sessions();
    if (machine) {
      const m = fleet.findMachine(machine);
      sessions = sessions.filter((s) => s.machineId === m?.id);
    }
    return sessions.length ? sessions.map(sessionLine).join('\n') : 'No agent sessions running.';
  },

  async list_machines(_args, { fleet }) {
    return fleet
      .list()
      .map((m) => `${m.label} [${m.id}] ${m.kind} ${m.status}${m.info.version ? ` herdr ${m.info.version}` : ''}${m.error ? ` - ${m.error}` : ''}`)
      .join('\n');
  },

  async read_session({ session, lines = 80 }, { fleet }) {
    const { machine, session: s } = fleet.resolve(session);
    const res = await machine.call('agent.read', { target: s.paneId, source: 'recent_unwrapped', lines: Math.min(Math.max(lines, 10), 400) });
    const text = cleanTerminalText(res.read?.text ?? '');
    return `${sessionLine(s)}\n--- recent output ---\n${text || '(empty)'}`;
  },

  async send_prompt({ session, text }, { fleet, tasks }) {
    const { machine, session: s } = fleet.resolve(session);
    if (!text?.trim()) throw new Error('Prompt text is empty');
    try {
      await machine.call('agent.prompt', { target: s.paneId, text });
    } catch (err) {
      if (err instanceof HerdrError && err.code === 'agent_blocked') {
        const tail = await readTail(machine, s.paneId, 30);
        throw new Error(`The agent is blocked on a dialog and cannot take a new prompt (answer it with "vicar answer" once the user decided). Screen:\n${tail}`);
      }
      throw err;
    }
    const task = tasks.create({ sessionId: s.id, sessionLabel: labelOf(s), text });
    return `Sent to ${labelOf(s)}. Task ${task.id} is running in the background.`;
  },

  async start_agent({ machine: machineRef, kind, cwd, name, prompt, placement = 'new_workspace', target, args = [] }, { fleet, tasks }) {
    const machine = pickMachine(fleet, machineRef);
    if (!AGENT_KINDS.includes(kind)) throw new Error(`Vicar does not support the agent kind "${kind}". Supported: ${AGENT_KINDS.join(', ')}.`);
    if (!cwd || !(cwd.startsWith('/') || cwd.startsWith('~'))) throw new Error('cwd must be an absolute path or start with ~');
    const base = sanitizeName(name) ?? sanitizeName(`${kind}-${cwd.split('/').filter(Boolean).pop() ?? 'home'}`) ?? kind;
    const agentName = uniqueName(machine, base);
    if (!agentName) throw new Error('Could not find a free session name');

    let paneId;
    if (placement === 'new_tab') {
      const ws = machine.snapshot.workspaces.find((w) => w.workspace_id === target || w.label?.toLowerCase() === String(target ?? '').toLowerCase());
      if (!ws) throw new Error(`Workspace "${target}" not found on ${machine.label}`);
      const res = await machine.call('tab.create', { workspace_id: ws.workspace_id, cwd, label: agentName, focus: false });
      paneId = res.root_pane.pane_id;
    } else if (placement === 'split') {
      const { session: s } = fleet.resolve(target);
      if (s.machineId !== machine.id) throw new Error('Split target is on a different machine');
      const res = await machine.call('pane.split', { target_pane_id: s.paneId, direction: 'right', cwd, focus: false });
      paneId = res.pane.pane_id;
    } else {
      const label = cwd.split('/').filter(Boolean).pop() || agentName;
      const res = await machine.call('workspace.create', { cwd, label, focus: false });
      paneId = res.root_pane.pane_id;
    }

    let ready;
    try {
      await startInPane(machine, { name: agentName, kind, paneId, args });
      ready = await waitForAgent(machine, paneId, kind, { timeoutMs: 90000 });
    } catch (err) {
      if (err instanceof NotInstalledError) await machine.call('pane.close', { pane_id: paneId }).catch(() => {});
      throw err;
    }
    await machine.refresh().catch(() => {});
    const sessionId = `${machine.id}/${paneId}`;
    const who = `${harnessLabel(kind)} as "${agentName}"`;
    if (ready === 'blocked') {
      const tail = await readTail(machine, paneId, 30);
      return `Started ${who} (session ${sessionId}) but it is waiting at a startup dialog before it can take prompts:\n${tail}\nAsk the user how to answer it.`;
    }
    let out = `Started ${who} on ${machine.label} in ${cwd} (session ${sessionId}).`;
    if (prompt?.trim()) {
      await sleep(1500); // a fresh agent can look idle a moment before its input box takes text
      try {
        // A short wait only to see the agent pick the task up.
        await promptAgent(machine, paneId, prompt, { wait: { timeout_ms: 8000 }, timeoutMs: 20000 });
      } catch (err) {
        if (err.code !== 'timeout') throw err;
      }
      const task = tasks.create({ sessionId, sessionLabel: `${kind} "${agentName}"`, text: prompt });
      out += ` Gave it the task (${task.id}); it is working in the background.`;
    }
    return out;
  },

  async wait_for_session({ session, timeout_seconds = 60 }, { fleet }) {
    const { machine, session: s } = fleet.resolve(session);
    const timeoutMs = Math.min(Math.max(timeout_seconds, 5), 300) * 1000;
    let status;
    try {
      const res = await machine.call('agent.wait', { target: s.paneId, timeout_ms: timeoutMs }, { timeoutMs: timeoutMs + 5000 });
      status = res.agent?.agent_status ?? res.agent_status ?? 'settled';
    } catch (err) {
      if (err.code === 'timeout') status = 'still working (timed out)';
      else throw err;
    }
    const tail = await readTail(machine, s.paneId, 40);
    return `Status: ${status}\n--- recent output ---\n${tail}`;
  },

  async answer_session({ session, option, keys }, { fleet, questions }) {
    if (option !== undefined) {
      if (!questions) throw new Error('Answering by option is not available here.');
      const id = questionId(session, { fleet, questions });
      const { answered, status } = await questions.answer(id, Number(option) - 1);
      const next = questions.get(id);
      if (status === 'blocked' && next) return `Chose "${answered}". It asks something else now:\n${describeQuestion(next)}`;
      return `Chose "${answered}" in ${id}. Its status is now ${status}.`;
    }
    if (!keys?.length) throw new Error('Give the option number to choose (or keys to press).');
    const { machine, session: s } = fleet.resolve(session);
    const bad = keys.filter((k) => !KEY_PATTERN.test(k));
    if (bad.length) throw new Error(`Unsupported keys: ${bad.join(', ')}`);
    await machine.call('agent.send_keys', { target: s.paneId, keys: keys.map((k) => k.toLowerCase()) });
    await sleep(600);
    const tail = await readTail(machine, s.paneId, 20);
    return `Sent ${keys.join(' ')} to ${labelOf(s)}.\n--- screen now ---\n${tail}`;
  },

  async interrupt_session({ session }, { fleet }) {
    const { machine, session: s } = fleet.resolve(session);
    await machine.call('agent.send_keys', { target: s.paneId, keys: ['esc'] });
    return `Interrupted ${labelOf(s)}.`;
  },

  async close_session({ session }, { fleet }) {
    const { machine, session: s } = fleet.resolve(session);
    await machine.call('pane.close', { pane_id: s.paneId });
    await machine.refresh().catch(() => {});
    return `Closed ${labelOf(s)}.`;
  },

  async focus_session({ session }, { fleet }) {
    const { machine, session: s } = fleet.resolve(session);
    await machine.call('agent.focus', { target: s.paneId });
    return `Focused ${labelOf(s)} in herdr.`;
  },

  async rename_session({ session, name }, { fleet }) {
    const { machine, session: s } = fleet.resolve(session);
    const clean = sanitizeName(name);
    if (!clean) throw new Error('Names must start with a letter and use a-z, 0-9, - or _');
    await machine.call('agent.rename', { target: s.paneId, name: clean });
    await machine.refresh().catch(() => {});
    return `Renamed ${s.id} to "${clean}".`;
  },

  async run_command({ machine: machineRef, cwd, command }, { fleet }) {
    const machine = pickMachine(fleet, machineRef);
    let ws = machine.snapshot.workspaces.find((w) => w.label === 'vicar-commands');
    let paneId;
    if (ws) {
      const res = await machine.call('tab.create', { workspace_id: ws.workspace_id, cwd, label: command.slice(0, 20), focus: false });
      paneId = res.root_pane.pane_id;
    } else {
      const res = await machine.call('workspace.create', { cwd, label: 'vicar-commands', focus: false });
      paneId = res.root_pane.pane_id;
    }
    await sleep(500);
    await machine.call('pane.send_input', { pane_id: paneId, text: command, keys: ['enter'] });
    await sleep(1500);
    const tail = await readTail(machine, paneId, 30, false);
    return `Running in ${machine.id}/${paneId} (workspace vicar-commands).\n--- output so far ---\n${tail}`;
  },

  async remember({ kind, text, title, when, steps }, { memory }) {
    if (!memory) throw new Error('Memory is not available');
    const res = memory.add({ kind, text, title, when, steps, actor: 'live' });
    if (res.error) throw new Error(res.error);
    return `Saved (${res.item.id}).`;
  },

  async recall({ query }, { memory }) {
    if (!memory) throw new Error('Memory is not available');
    return memory.recall(query);
  },

  async forget({ query }, { memory }) {
    if (!memory) throw new Error('Memory is not available');
    const res = memory.forget(query);
    if (res.error) throw new Error(res.error);
    return `Archived: ${res.item.text ?? res.item.title}`;
  },

  async list_tasks(_args, { tasks }) {
    const items = tasks.recent(20);
    if (!items.length) return 'No tasks yet.';
    return items
      .map((t) => `${t.id} | ${t.state} | ${t.sessionLabel} (${t.sessionId}) | ${new Date(t.createdAt).toISOString().slice(11, 16)} | ${t.text.slice(0, 120)}`)
      .join('\n');
  },
};

function labelOf(s) {
  return `${s.agent ?? 'session'}${s.name ? ` "${s.name}"` : ''} on ${s.machine}`;
}

/** Plain-language confirmation text for risky tools. */
function describeRisk(name, input, ctx) {
  const fleet = ctx.fleet;
  let label = input.session;
  try {
    if (input.session) label = labelOf(fleet.resolve(input.session).session);
  } catch {
    /* keep raw */
  }
  switch (name) {
    case 'answer_session': {
      if (input.option !== undefined) {
        const q = ctx?.questions?.get(safe(() => questionId(input.session, ctx)));
        const choice = q?.options?.[Number(input.option) - 1]?.label ?? `option ${input.option}`;
        return { title: `Answer ${label}: “${choice}”`, detail: q ? q.title : input.summary ?? '' };
      }
      return { title: `Answer ${label}`, detail: `${input.summary ?? ''}\nKeys: ${(input.keys ?? []).join(' ')}`.trim() };
    }
    case 'interrupt_session':
      return { title: `Interrupt ${label}`, detail: 'Stops the agent’s current turn.' };
    case 'close_session':
      return { title: `Close ${label}`, detail: 'Ends the process in that pane.' };
    case 'run_command':
      return { title: `Run a command on ${input.machine ?? 'the machine'}`, detail: `${input.cwd}$ ${input.command}` };
    default:
      return { title: name, detail: JSON.stringify(input) };
  }
}

export class ToolRunner {
  /**
   * @param {object} ctx { fleet, tasks, settings, confirm: async ({title, detail}) => boolean }
   */
  constructor(ctx) {
    this.ctx = ctx;
  }

  definitions() {
    return TOOL_DEFS.map(({ risk, userTurnOk, ...def }) => def);
  }

  async run(name, input, hooks = {}) {
    const def = DEF_BY_NAME.get(name);
    const impl = IMPL[name];
    if (!def || !impl) return { ok: false, text: `Unknown tool ${name}` };
    const args = input && typeof input === 'object' ? input : {};
    const missing = (def.input_schema.required ?? []).filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
    if (missing.length) return { ok: false, text: `Missing required argument(s): ${missing.join(', ')}` };
    const userTurn = hooks.turnKind === 'user' && def.userTurnOk?.(args);
    if (def.risk === 'confirm' && !userTurn && this.ctx.settings.get().orchestrator.confirmDangerous) {
      const ask = describeRisk(name, args, this.ctx);
      hooks.onConfirm?.(ask);
      const approved = await this.ctx.confirm(ask);
      if (!approved) return { ok: false, text: 'The user declined this action. Do not retry it unless they ask again.' };
    }
    try {
      const text = await impl(args, this.ctx);
      return { ok: true, text: String(text) };
    } catch (err) {
      return { ok: false, text: `Error: ${err.message}` };
    }
  }
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}
