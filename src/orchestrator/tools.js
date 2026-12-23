// The orchestrator's hands: every capability the voice agent has over the
// herdr fleet. The orchestrator agent reaches them through its `vicar`
// command (cli.js maps each command onto one of these tools).

import { setTimeout as sleep } from 'node:timers/promises';
import { HerdrError } from '../herdr/rpc.js';
import { openPane } from '../herdr/pane.js';
import { readRecent } from '../herdr/recent.js';
import { describeQuestion } from '../herdr/question.js';
import { AGENT_KINDS, HARNESSES, checkChoice, detectHarnesses, harnessLabel, startOptions } from './harnesses.js';
import { NotInstalledError, promptAgent, readyAfterTrust, startInPane } from './launch.js';
import { tr } from '../../web/js/i18n.js';
import { attachmentIds, withAttachments } from '../attachments.js';

const KEY_PATTERN = /^(?:[a-z0-9]|enter|esc|escape|tab|space|backspace|up|down|left|right|home|end|pageup|pagedown|(?:ctrl|alt|shift)\+[a-z0-9]+)$/i;

// What a tool needs before it runs: `required` arguments, and `risk: 'confirm'`
// for those that ask the user first. Tools without an entry need neither.
const RULES = {
  read_session: { required: ['session'] },
  send_prompt: { required: ['session', 'text'] },
  send_later: { required: ['session', 'text'] },
  start_agent: { required: ['kind', 'cwd'] },
  wait_for_session: { required: ['session'] },
  answer_session: {
    required: ['session'],
    risk: 'confirm',
    // Picking an option the user just named needs no second confirmation;
    // raw keys, and answers in turns the user did not start, still do.
    userTurnOk: (input) => input.option !== undefined || input.pick !== undefined,
  },
  interrupt_session: { required: ['session'], risk: 'confirm' },
  close_session: { required: ['session'], risk: 'confirm' },
  focus_session: { required: ['session'] },
  rename_session: { required: ['session', 'name'] },
  run_command: { required: ['cwd', 'command'], risk: 'confirm' },
  remember: { required: ['kind'] },
  recall: { required: ['query'] },
  forget: { required: ['query'] },
  usage_limits: { required: [] },
};

// --- helpers ----------------------------------------------------------------

function sessionLine(s) {
  const who = [s.agent ?? 'shell', s.name ? `"${s.name}"` : null].filter(Boolean).join(' ');
  const parts = [s.id, who, s.status, `machine ${s.machine}`, `workspace ${s.workspace}`];
  if (s.cwd) parts.push(s.cwd);
  if (s.title) parts.push(`title: ${s.title.slice(0, 60)}`);
  return parts.join(' | ');
}

export function fleetContext(fleet, questions, usage = null) {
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
  const limits = usage?.summary();
  if (limits) lines.push(limits);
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

async function readTail(machine, paneId, lines = 40, agent = true) {
  return cleanTerminalText(await readRecent(machine, paneId, { agent, lines }), 4000);
}

/** Hand a prompt to an agent. `words` is what it gets; the task ledger keeps the text as the orchestrator wrote it. */
async function deliverPrompt({ text, attach }, { tasks, attachments }, { machine, s, words = text }) {
  const ids = attachmentIds(attach);
  let prompt = words;
  let files = '';
  if (ids.length) {
    if (!attachments) throw new Error('Attachments are not available here.');
    const placed = await attachments.deliver(ids, { machine, dir: s.cwd });
    prompt = withAttachments(words, placed);
    files = ` with ${placed.map((p) => p.name).join(', ')} (copied to ${placed.map((p) => p.path).join(', ')})`;
  }
  try {
    await machine.call('agent.prompt', { target: s.paneId, text: prompt });
  } catch (err) {
    if (err instanceof HerdrError && err.code === 'agent_blocked') {
      const tail = await readTail(machine, s.paneId, 30);
      throw new Error(`The agent is blocked on a dialog and cannot take a new prompt (answer it with "vicar answer" once the user decided). Screen:\n${tail}`);
    }
    throw err;
  }
  const task = tasks.create({ sessionId: s.id, sessionLabel: labelOf(s), text });
  return `Sent to ${labelOf(s)}${files}. Task ${task.id} is running in the background.`;
}

/**
 * A session at rest whose prompt cache ran out: a task there makes its agent
 * read the whole conversation again at full price, so nothing is sent and the
 * orchestrator suggests a new session. Null while the cache is warm or unknown
 * (other agents than Claude Code), or a running turn renews it anyway.
 */
function coldSession({ machine, s, attach }, cache) {
  if (s.status !== 'idle' && s.status !== 'done') return null;
  const c = cache?.get(s.id);
  if (!c || c.expiresAt > Date.now()) return null;
  const start = `start ${s.agent ?? 'default'} ${s.cwd ? `"${s.cwd}"` : '<folder>'} --machine ${machine.id} --name <task> --prompt "<task>"`;
  return [
    `NOT sent: the prompt cache of ${labelOf(s)} is cold, so its agent would first read its whole conversation again (about ${Math.max(1, Math.round(c.tokens / 1000))}k tokens) at full price.`,
    'Suggest a new session to the user instead, in one short question, and wait for the answer. If the task builds on what was said in the old session, mention that the new one does not know it.',
    `New session: ${start}, with everything the agent needs to know in the prompt.${attachmentIds(attach).length ? ' Start it without --prompt, then use send with --attach there, so it gets the files.' : ''}`,
    'Only if the user wants this session all the same: the same command again with --anyway.',
  ].join('\n');
}

/** The agent for "default": the one set in the settings, else the one this machine uses most, else the first installed. */
async function defaultKind(machine, settings, hostFor) {
  const set = settings.get().sessions?.agent;
  if (set) return set;
  const counts = new Map();
  for (const a of machine.snapshot.agents) if (AGENT_KINDS.includes(a.agent) && a.name !== 'vicar') counts.set(a.agent, (counts.get(a.agent) ?? 0) + 1);
  const used = [...counts].sort((x, y) => y[1] - x[1])[0]?.[0];
  if (used) return used;
  const found = await Promise.resolve().then(() => detectHarnesses(hostFor(machine))).catch(() => null);
  const kind = AGENT_KINDS.find((k) => found?.get(k)?.installed && found.get(k).signedIn !== false);
  if (!kind) throw new Error(`No default agent is set and none was found on ${machine.label}. Ask the user which agent to start.`);
  return kind;
}

/** What was named wins; the rest comes from the settings. A named model does not get the level meant for another one. */
function chooseModel(kind, { model, effort, args }, settings) {
  const named = { model: String(model ?? '').trim(), effort: String(effort ?? '').trim().toLowerCase() };
  checkChoice(kind, { ...named, model: named.model || settings.get().sessions?.models?.[kind] });
  const { models = {}, efforts = {} } = settings.get().sessions ?? {};
  const inArgs = args.some((a) => /^(-m|--model)(=|$)/.test(a));
  if (inArgs) return { model: '', effort: HARNESSES[kind].effort?.needsModel ? '' : named.effort };
  const chosen = { model: named.model || models[kind] || '', effort: named.effort || (named.model ? '' : efforts[kind]) || '' };
  if (HARNESSES[kind].effort?.needsModel && !chosen.model) chosen.effort = '';
  return chosen;
}

// --- tool implementations ---------------------------------------------------

const IMPL = {
  async list_sessions({ machine, include_shells }, { fleet }) {
    if (include_shells) {
      const only = machine ? fleet.findMachine(machine)?.id : null;
      const tree = fleet.tree().filter((m) => !machine || m.id === only);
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
    const text = cleanTerminalText(await readRecent(machine, s.paneId, { lines: Math.min(Math.max(lines, 10), 400) }));
    return `${sessionLine(s)}\n--- recent output ---\n${text || '(empty)'}`;
  },

  async send_prompt(args, ctx) {
    const { machine, session: s } = ctx.fleet.resolve(args.session);
    if (!args.text?.trim()) throw new Error('Prompt text is empty');
    const cold = args.anyway ? null : coldSession({ machine, s, attach: args.attach }, ctx.cache);
    if (cold) return cold;
    if (!ctx.souffleur?.covers(s.agent)) return deliverPrompt(args, ctx, { machine, s });
    // Prompt rules are on: improve the text first, in order per session.
    return ctx.souffleur.inOrder(s.id, async () => {
      const prepared = await ctx.souffleur.prepare({ text: args.text, cwd: s.cwd, place: `${machine.id}:${s.cwd}`, signal: ctx.signal });
      if (ctx.signal?.aborted) throw new Error('The user stopped this before it was sent.');
      const session = { id: s.id, label: labelOf(s) };
      if (prepared.mode === 'question') {
        ctx.souffleur.finish(prepared, { session });
        return ctx.souffleur.describe(prepared).trim();
      }
      let out;
      try {
        out = await deliverPrompt(args, ctx, { machine, s, words: prepared.text });
      } catch (err) {
        ctx.souffleur.finish(prepared, { session, error: err.message.slice(0, 300) });
        throw err;
      }
      ctx.souffleur.finish(prepared, { session });
      return out + ctx.souffleur.describe(prepared);
    });
  },

  async send_later({ session, text, anyway }, { fleet, later, cache }) {
    if (!later) throw new Error('Sending later is not available here.');
    const { machine, session: s } = fleet.resolve(session);
    const cold = anyway ? null : coldSession({ machine, s }, cache);
    if (cold) return cold;
    later.add(s.id, text, { task: true });
    return `${labelOf(s)} gets it when its current turn is over; if it is stopped at its usage limit, after the reset.`;
  },

  async start_agent({ machine: machineRef, kind: wanted, cwd, name, prompt, model, effort, placement = 'new_workspace', target, args = [] }, { fleet, tasks, souffleur, signal, settings, hostFor, onStarted, onBlocked }) {
    const machine = pickMachine(fleet, machineRef);
    const kind = wanted === 'default' ? await defaultKind(machine, settings, hostFor) : wanted;
    if (!AGENT_KINDS.includes(kind)) throw new Error(`Vicar does not support the agent kind "${kind}". Supported: ${AGENT_KINDS.join(', ')}.`);
    if (!cwd || !(cwd.startsWith('/') || cwd.startsWith('~'))) throw new Error('cwd must be an absolute path or start with ~');
    const base = sanitizeName(name) ?? sanitizeName(`${kind}-${cwd.split('/').filter(Boolean).pop() ?? 'home'}`) ?? kind;
    const agentName = uniqueName(machine, base);
    if (!agentName) throw new Error('Could not find a free session name');
    const choice = chooseModel(kind, { model, effort, args }, settings);
    let start = { args: [], env: {}, commands: [] };
    let note = '';
    try {
      start = await startOptions(kind, choice, () => hostFor(machine));
    } catch (err) {
      note = ` It runs with its own default model: the chosen one could not be set (${err.message}).`;
    }
    const env = Object.keys(start.env).length ? { env: start.env } : {};
    // With prompt rules on, the task is improved while the agent starts up.
    const preparing = prompt?.trim() && souffleur?.covers(kind) ? souffleur.prepare({ text: prompt, cwd, place: `${machine.id}:${cwd}`, signal }) : null;

    let paneId;
    if (placement === 'new_tab') {
      const ws = machine.snapshot.workspaces.find((w) => w.workspace_id === target || w.label?.toLowerCase() === String(target ?? '').toLowerCase());
      if (!ws) throw new Error(`Workspace "${target}" not found on ${machine.label}`);
      const res = await machine.call('tab.create', { workspace_id: ws.workspace_id, cwd, label: agentName, focus: false, ...env });
      paneId = res.root_pane.pane_id;
    } else if (placement === 'split') {
      const { session: s } = fleet.resolve(target);
      if (s.machineId !== machine.id) throw new Error('Split target is on a different machine');
      const res = await machine.call('pane.split', { target_pane_id: s.paneId, direction: 'right', cwd, focus: false, ...env });
      paneId = res.pane.pane_id;
    } else {
      const label = cwd.split('/').filter(Boolean).pop() || agentName;
      const res = await machine.call('workspace.create', { cwd, label, focus: false, ...env });
      paneId = res.root_pane.pane_id;
    }

    const sessionId = `${machine.id}/${paneId}`;
    let ready;
    try {
      await startInPane(machine, { name: agentName, kind, paneId, args: [...start.args, ...args] });
      if (onStarted) await machine.refresh().catch(() => {});
      onStarted?.(sessionId);
      // Started where the user asked: its "trust this folder?" question gets a yes.
      ready = await readyAfterTrust(machine, paneId, kind, cwd, { timeoutMs: 90000 });
    } catch (err) {
      if (err instanceof NotInstalledError) await machine.call('pane.close', { pane_id: paneId }).catch(() => {});
      throw err;
    }
    await machine.refresh().catch(() => {});
    const who = `${harnessLabel(kind)} as "${agentName}"`;
    if (ready === 'blocked') {
      onBlocked?.(sessionId);
      const tail = await readTail(machine, paneId, 30);
      return `Started ${who} (session ${sessionId}) but it is waiting at a startup dialog before it can take prompts:\n${tail}\nAsk the user how to answer it.`;
    }
    for (const text of start.commands) {
      await sleep(1500); // see below
      await machine.call('agent.prompt', { target: paneId, text }).catch((err) => (note += ` "${text}" did not work (${err.message}).`));
    }
    const how = note ? '' : [choice.model && `model ${choice.model}`, choice.effort && `effort ${choice.effort}`].filter(Boolean).join(', ');
    let out = `Started ${who}${how ? ` (${how})` : ''} on ${machine.label} in ${cwd} (session ${sessionId}).${note}`;
    if (prompt?.trim()) {
      await sleep(1500); // a fresh agent can look idle a moment before its input box takes text
      const prepared = await preparing;
      if (prepared && signal?.aborted) return `${out} The user stopped this before it got its task.`;
      const session = { id: sessionId, label: `${who} on ${machine.label}` };
      if (prepared?.mode === 'question') {
        souffleur.finish(prepared, { session });
        return `${out} It is idle, without a task.${souffleur.describe(prepared)} Use send for that, do not start another session.`;
      }
      try {
        // A short wait only to see the agent pick the task up.
        await promptAgent(machine, paneId, prepared?.text ?? prompt, { wait: { timeout_ms: 8000 }, timeoutMs: 20000 });
      } catch (err) {
        if (err.code !== 'timeout') {
          if (prepared) souffleur.finish(prepared, { session, error: err.message.slice(0, 300) });
          throw err;
        }
      }
      if (prepared) souffleur.finish(prepared, { session });
      const task = tasks.create({ sessionId, sessionLabel: `${kind} "${agentName}"`, text: prompt });
      out += ` Gave it the task (${task.id}); it is working in the background.`;
      if (prepared) out += souffleur.describe(prepared);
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

  async answer_session({ session, option, keys, text, pick }, { fleet, questions }) {
    if (pick !== undefined) {
      if (!questions) throw new Error('Answering by option is not available here.');
      const id = questionId(session, { fleet, questions });
      const numbers = String(pick).split(/[\s,]+/).filter(Boolean).map(Number);
      if (!numbers.length || numbers.some((n) => !Number.isInteger(n) || n < 1)) throw new Error('--pick needs option numbers, e.g. --pick "1 3".');
      const { answered, status } = await questions.answer(id, undefined, { pick: numbers.map((n) => n - 1), text: text ?? undefined });
      const next = questions.get(id);
      if (status === 'blocked' && next) return `Ticked "${answered}" and sent it. It asks something else now:\n${describeQuestion(next)}`;
      return `Ticked "${answered}" in ${id} and sent it. Its status is now ${status}.`;
    }
    if (option !== undefined) {
      if (!questions) throw new Error('Answering by option is not available here.');
      const id = questionId(session, { fleet, questions });
      const { answered, status } = await questions.answer(id, Number(option) - 1, { text: text ?? undefined });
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
    const paneId = await openPane(machine, { workspaceLabel: 'vicar-commands', cwd, tabLabel: command.slice(0, 20) });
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

  async usage_limits({ session, check }, { fleet, usage }) {
    if (!usage) throw new Error('Usage limits are not available here.');
    if (check) {
      if (!session) throw new Error('--check needs the session to read, e.g. usage local/w1:p2 --check.');
      const { session: s, machine } = fleet.resolve(session);
      await usage.check({ machine, paneId: s.paneId, session: s });
    }
    return (
      usage.summary() ||
      'Nothing known yet. Vicar reads limits when an agent shows them. If the user asks, read them with: usage <session> --check (an idle session of that agent).'
    );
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
  return tr('{who} on {machine}', { who: `${s.agent ?? tr('session')}${s.topic ?? s.name ? ` "${s.topic ?? s.name}"` : ''}`, machine: s.machine });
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
      if (input.pick !== undefined) {
        const q = ctx?.questions?.get(safe(() => questionId(input.session, ctx)));
        const choice = String(input.pick)
          .split(/[\s,]+/)
          .filter(Boolean)
          .map((n) => q?.options?.[Number(n) - 1]?.label ?? n)
          .concat(input.text ?? [])
          .join(', ');
        return { title: tr('Answer {label}: “{choice}”', { label, choice }), detail: q ? q.title : '' };
      }
      if (input.option !== undefined) {
        const q = ctx?.questions?.get(safe(() => questionId(input.session, ctx)));
        const choice = input.text ?? q?.options?.[Number(input.option) - 1]?.label ?? tr('option {n}', { n: input.option });
        return { title: tr('Answer {label}: “{choice}”', { label, choice }), detail: q ? q.title : input.summary ?? '' };
      }
      return { title: tr('Answer {label}', { label }), detail: `${input.summary ?? ''}\n${tr('Keys: {keys}', { keys: (input.keys ?? []).join(' ') })}`.trim() };
    }
    case 'interrupt_session':
      return { title: tr('Interrupt {label}', { label }), detail: tr('Stops the agent’s current turn.') };
    case 'close_session':
      return { title: tr('Close {label}', { label }), detail: tr('Ends the process in that pane.') };
    case 'run_command':
      return { title: tr('Run a command on {machine}', { machine: input.machine ?? tr('the machine') }), detail: `${input.cwd}$ ${input.command}` };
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

  /**
   * Start an agent for the user, who asked for it in the web UI: nothing to
   * confirm, and the prompt goes out as they wrote it. Throws with the reason.
   * `onStarted(sessionId)`: its pane is there; `onBlocked`: it waits at a
   * startup dialog and did not get the prompt.
   */
  startForUser(args, { onStarted, onBlocked } = {}) {
    return IMPL.start_agent(args, { ...this.ctx, souffleur: null, onStarted, onBlocked });
  }

  async run(name, input, hooks = {}) {
    if (!Object.hasOwn(IMPL, name)) return { ok: false, text: `Unknown tool ${name}` };
    const impl = IMPL[name];
    const def = RULES[name] ?? {};
    const args = input && typeof input === 'object' ? input : {};
    const missing = (def.required ?? []).filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
    if (missing.length) return { ok: false, text: `Missing required argument(s): ${missing.join(', ')}` };
    const userTurn = hooks.turnKind === 'user' && def.userTurnOk?.(args);
    if (def.risk === 'confirm' && !userTurn && this.ctx.settings.get().orchestrator.confirmDangerous) {
      const ask = describeRisk(name, args, this.ctx);
      hooks.onConfirm?.(ask);
      const approved = await this.ctx.confirm({ ...ask, spokenTitle: () => describeRisk(name, args, this.ctx).title });
      if (!approved) return { ok: false, text: 'The user declined this action. Do not retry it unless they ask again.' };
    }
    try {
      const text = await impl(args, { ...this.ctx, signal: hooks.signal });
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
