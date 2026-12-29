// The orchestrator's hands: what it can do with the agents and threads on all
// machines. Its agent calls these as tools (toolset.js) through the host it
// runs on; you start threads through the same code (startForUser).

import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readChanges, readCommit } from '../fleet/changes.js';
import { describeAsk, replyFrom, replyText } from '../fleet/asks.js';
import { inside, worktreeNote } from '../fleet/worktrees.js';
import { shFolder } from '../shell.js';
import { splitDiff } from '../../web/js/git-diff.js';
import { tr } from '../../web/js/i18n.js';
import { attachmentIds, withAttachments } from '../attachments.js';
import { agentLabel } from './agents.js';
import { PLANNABLE, checkInput } from './toolset.js';
import { decide } from './policy.js';
import { isDeploying, stateOf } from './jobs.js';
import { routineGit } from './approvals.js';

const MAX_DIFF = 8000; // characters of a diff the orchestrator gets at once
const MAX_READ = 9000;
const COMMAND_MS = 120_000;

// --- helpers ----------------------------------------------------------------

function threadLine(s) {
  const parts = [s.id, s.agent, s.name ? `"${s.name}"` : null, s.status, `machine ${s.machine}`, s.cwd];
  if (s.root && s.root !== s.cwd) parts.push(`project ${s.project}`);
  if (s.branch) parts.push(`branch ${s.branch}`);
  if (s.error) parts.push(`error: ${s.error.slice(0, 120)}`);
  if (s.plan) parts.push('its plan waits for approval');
  if (s.settled) parts.push('settled');
  return parts.filter(Boolean).join(' | ');
}

/** What the orchestrator knows of everything at the start of a turn. */
export function fleetContext(fleet, usage = null, overlap = null, ultra = null) {
  const machines = fleet.list().map((m) => `${m.label} [${m.id}] ${m.status}${m.error ? ` (${m.error})` : ''}`);
  const sessions = fleet.sessions({ settled: false }).sort((a, b) => b.updated - a.updated);
  const lines = [`Machines: ${machines.join('; ') || 'none'}`];
  if (sessions.length) {
    lines.push('Threads (id | agent | title | state | machine | folder):');
    for (const s of sessions.slice(0, 60)) lines.push(`- ${threadLine(s)}`);
    if (sessions.length > 60) lines.push(`… and ${sessions.length - 60} more`);
  } else {
    lines.push('Threads: none.');
  }
  const open = fleet.asks().filter((a) => !a.role);
  if (open.length) {
    lines.push('Waiting for an answer:');
    for (const { session, item } of open.slice(0, 8)) lines.push(`- ${session.id} (${session.name}, ask ${item.id}): ${describeAsk(item).replace(/\n/g, ' | ')}`);
  }
  for (const o of overlap?.list() ?? []) lines.push(`At work in the same checkout, so they may change the same files: ${o.sessions.join(', ')} (${o.root})`);
  lines.push(...(ultra?.lines() ?? []));
  const limits = usage?.summary();
  if (limits) lines.push(limits);
  return lines.join('\n');
}

/**
 * What is new in the fleet context since `before`, or all of it when that is
 * hardly longer. Every line stands for itself, so changed ones are repeated.
 */
export function contextChanges(before, now) {
  const [old, lines] = [before, now].map((t) => t.split('\n'));
  const known = new Set(old);
  const out = [];
  let head = null;
  for (const l of lines) {
    if (/:$/.test(l) && !l.startsWith('- ')) head = l;
    else if (!known.has(l)) {
      if (head && l.startsWith('- ')) out.push(head);
      if (l.startsWith('- ')) head = null;
      out.push(l);
    }
  }
  // "- <id> | …" is a session, "- <id> (…" an open question.
  const ids = (list, mark) => list.map((l) => new RegExp(`^- (\\S+) ${mark}`).exec(l)?.[1]).filter(Boolean);
  const gone = (mark) => ids(old, mark).filter((id) => !ids(lines, mark).includes(id));
  const [closed, settled] = [gone('\\|'), gone('\\(')];
  if (closed.length) out.push(`Closed: ${closed.join(', ')}`);
  if (settled.length) out.push(`No longer waiting: ${settled.join(', ')}`);
  const text = `Changed since the last snapshot:\n${out.join('\n')}`;
  return text.length < now.length * 0.8 ? text : now;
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

/** The agent for "default": the one set in the settings, else the one this machine uses most, else the first installed. */
export async function defaultAgent(machine, settings) {
  const set = settings.get().sessions?.agent;
  const agents = await machine.agents();
  const able = (id) => agents.find((a) => a.id === id && a.installed && a.signedIn !== false);
  if (set && able(set)) return set;
  const counts = new Map();
  for (const t of machine.threads.values()) if (!t.role && able(t.agent)) counts.set(t.agent, (counts.get(t.agent) ?? 0) + 1);
  const used = [...counts].sort((x, y) => y[1] - x[1])[0]?.[0];
  const kind = used ?? agents.find((a) => able(a.id))?.id;
  if (!kind) throw new Error(tr('No coding agent is ready on {machine}. Install one there and sign in.', { machine: machine.label }));
  return kind;
}

/** What was named wins; the rest comes from the settings. A named model does not get the level meant for another one. */
function chooseModel(agent, { model, effort }, settings) {
  const { models = {}, efforts = {} } = settings.get().sessions ?? {};
  const named = String(model ?? '').trim();
  return { model: named || models[agent] || '', effort: String(effort ?? '').trim() || (named ? '' : efforts[agent]) || '' };
}

/** Prompt text with the attached files copied next to the agent, and what to say about them. */
async function withFiles(text, ids, attachments, machine, cwd) {
  const list = attachmentIds(ids);
  if (!list.length) return { text, note: '', files: undefined };
  if (!attachments) throw new Error('Attachments are not available here.');
  const placed = await attachments.deliver(list, { machine, dir: cwd });
  return { text: withAttachments(text, placed), note: ` with ${placed.map((p) => p.name).join(', ')}`, files: placed.map(({ id, name, type }) => ({ id, name, type })) };
}

/**
 * A thread at rest whose prompt cache ran out: a task there makes its agent
 * read the whole conversation again at full price, so nothing is sent and the
 * orchestrator suggests a new thread. Null while the cache is warm or unknown.
 */
function coldThread(thread, s) {
  const c = thread.cache;
  if (thread.status !== 'idle' || !c?.until || c.until > Date.now() || !(thread.context?.used > 20_000)) return null;
  return [
    `NOT sent: the prompt cache of ${labelOf(s)} is cold, so its agent would first read its whole conversation again (about ${Math.round(thread.context.used / 1000)}k tokens) at full price.`,
    'Suggest a new thread to the user instead, in one short question, and wait for the answer. If the task builds on what was said there, mention that the new one does not know it.',
    `New thread: start_thread with agent ${s.agent}, folder ${s.cwd}, machine ${s.machineId}, and everything the agent needs to know in the prompt.`,
    'Only if the user wants this thread all the same: the same call again with anyway.',
  ].join('\n');
}

/** An automation's conditions and what it runs, checked as far as they can be now. Throws with what is wrong. */
export function checkPlan(input, { plans, fleet }) {
  if (!plans) throw new Error('Planning is not available here.');
  const run = input.run ?? {};
  const own = run.do === 'say' || run.do === 'wake';
  if (!own && !PLANNABLE.includes(run.do)) throw new Error(`An automation can run ${PLANNABLE.join(', ')}, say or wake, not "${run.do ?? ''}".`);
  if (own && !String(run.text ?? '').trim()) throw new Error(`run.text is missing for ${run.do}.`);
  const when = plans.conditions(input);
  if (own) return { ...when, run: { do: run.do, text: run.text }, command: run.do, what: run.text };
  const args = checkInput(run.do, run.args);
  let who = null;
  let target = null; // the thread a message goes to, for what is planned after it
  if (args.folder !== undefined) {
    if (!/^[/~]/.test(args.folder)) throw new Error('The folder must be a full path or start with ~');
    const m = args.machine ? fleet.findMachine(args.machine) : (when.online && fleet.get(when.online.id)) || (fleet.list().length === 1 ? fleet.list()[0] : null);
    if (!m) throw new Error(`Say in args on which machine it runs then: ${fleet.list().map((x) => x.label).join(', ')}`);
    args.machine = m.id;
    who = m.label;
  } else {
    try {
      const { session: s, thread } = fleet.resolve(args.thread);
      [args.thread, who] = [s.id, labelOf(s)];
      if (run.do === 'send_message' && !args.anyway && thread.cache?.until && when.at > thread.cache.until && thread.context?.used > 20_000) {
        throw Object.assign(new Error(`By then the prompt cache of ${who} is cold and its agent would read its whole conversation again at full price. Plan start_thread in the same folder instead, with everything it needs to know in the prompt; or add anyway if the user wants this thread.`), { cold: true });
      }
    } catch (err) {
      // On a machine that is away right now: what it may be waiting for.
      const m = fleet.findMachine(String(args.thread).split('/')[0]);
      if (err.cold || !String(args.thread).includes('/') || !m || m.status === 'online') throw err;
      who = args.thread;
    }
    if (run.do === 'send_message') target = args.thread;
  }
  return { ...when, run: { do: run.do, args }, command: run.do, what: String(args.prompt ?? args.command ?? args.title ?? ''), ...(who ? { who } : {}), ...(target ? { target } : {}) };
}

const flat = (t, n) => {
  const s = String(t ?? '').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > n ? `${s.slice(0, n)} …` : s;
};

/** The last turn that is over in these items. */
const lastEnd = (items) => items.findLast((i) => i.type === 'turn')?.turn ?? null;

/** One entry of a conversation, for the orchestrator to read. */
export function itemText(i) {
  switch (i.type) {
    case 'user':
      return `[asked] ${flat(i.show ?? i.text, 1500)}`;
    case 'text':
      return i.hidden ? '' : `[agent] ${flat(i.text, 4000)}`;
    case 'tool':
      return `[${i.kind}] ${flat(i.kind === 'command' ? (i.detail ?? i.title) : i.title, 300)}${i.status === 'error' ? ` -> failed: ${flat(i.output, 500)}` : i.status === 'running' ? ' (running)' : i.kind === 'command' && i.output ? ` -> ${flat(i.output.slice(-400), 400)}` : ''}`;
    case 'subagent':
      return `[subagent] ${i.title}: ${i.status}${i.result ? `, reported: ${flat(i.result, 600)}` : ''}`;
    case 'plan':
      return `[plan, ${i.state}] ${flat(i.text, 4000)}`;
    case 'ask':
      return i.state === 'open' ? `[waits for an answer, ask ${i.id}] ${describeAsk(i)}` : `[asked the user] ${flat(i.title || i.detail, 300)} -> ${i.reply ? replyText(i, i.reply) : i.state}`;
    case 'changes':
      return `[changed files] ${i.files.slice(0, 20).map((f) => `${f.path} (+${f.add} -${f.del})`).join(', ')}${i.count > 20 ? ` and ${i.count - 20} more` : ''}`;
    case 'todos':
      return `[to do] ${i.list.map((t) => `${t.status === 'done' ? 'x' : t.status === 'running' ? '>' : '-'} ${t.text}`).join('; ')}`;
    case 'notice':
      return `[${i.level}] ${flat(i.text, 500)}`;
    default:
      return '';
  }
}

// --- tool implementations ---------------------------------------------------

const IMPL = {
  async list_threads({ machine, settled }, { fleet }) {
    let sessions = fleet.sessions({ settled: Boolean(settled) });
    if (machine) {
      const m = fleet.findMachine(machine);
      sessions = sessions.filter((s) => s.machineId === m?.id);
    }
    return sessions.length ? sessions.map(threadLine).join('\n') : 'No threads.';
  },

  async read_thread({ thread, items = 12 }, { fleet, onSeen }) {
    const { machine, session: s, thread: t } = fleet.resolve(thread);
    const { items: list } = await machine.call('thread.read', { thread: t.id, limit: Math.min(Math.max(items, 1), 100) * 2 });
    onSeen?.(lastEnd(list));
    const texts = list.map(itemText).filter(Boolean).slice(-items);
    let text = texts.join('\n');
    if (text.length > MAX_READ) text = `… ${text.slice(-MAX_READ)}`;
    return `${threadLine(s)}\n--- its conversation (the agent's words, not the user's) ---\n${text || '(empty)'}`;
  },

  async thread_changes({ thread, diff, file, commit }, { fleet }) {
    const { machine, session: s } = fleet.resolve(thread);
    if (commit !== undefined && !/^[0-9a-f]{4,64}$/.test(commit)) throw new Error('commit needs the hash of a commit, as thread_changes lists them.');
    const c = commit ? { ...(await readCommit(machine, s.cwd, commit)), files: [] } : await readChanges(machine, s.cwd);
    const files = splitDiff(c.diff);
    const states = new Map(c.files.map((f) => [f.path, f.state]));
    const line = (f) => `${states.get(f.path) ?? (commit ? 'in commit' : 'new')} ${f.from ? `${f.from} -> ` : ''}${f.path}${f.add || f.del ? ` (+${f.add} -${f.del})` : ''}`;
    // Without a diff of their own: too many new ones, or past the limit.
    const bare = c.files.filter((f) => !files.some((d) => d.path === f.path || (f.path.endsWith('/') && d.path.startsWith(f.path)))).map((f) => `${f.state} ${f.path}`);
    const out = [commit ? `Commit ${commit} in ${s.cwd}` : `${c.root}, branch ${c.branch ?? '?'}${c.ahead ? `, ${c.ahead} commits not pushed` : ''}`];
    if (file !== undefined || diff) {
      const wanted = file === undefined ? files : files.filter((f) => f.path === file || f.path.endsWith(`/${file}`));
      if (!wanted.length) throw new Error(file === undefined ? 'There is no diff to show.' : `No change in a file "${file}". Call thread_changes without file for the list.`);
      const text = wanted.map((f) => [`--- ${line(f)}`, ...(f.binary ? ['(not a text file)'] : f.lines.map((l) => (l.op === '@' ? l.text : l.op + l.text)))].join('\n')).join('\n');
      out.push(text.length > MAX_DIFF ? `${text.slice(0, MAX_DIFF)}\n… cut off. Look at one file with file.` : text);
    } else {
      const all = [...files.map(line), ...bare];
      out.push(all.length ? all.slice(0, 60).join('\n') : 'Nothing changed since the last commit.');
      if (all.length > 60) out.push(`… and ${all.length - 60} more files`);
      if (c.commits?.length) out.push('Last commits:', ...c.commits.slice(0, 5).map((k) => `${k.hash} ${new Date(k.at).toISOString().slice(0, 16)} ${k.subject.slice(0, 100)}`));
    }
    if (c.truncated) out.push('(There is more than Vicar reads at once.)');
    return out.join('\n');
  },

  async send_message(args, ctx) {
    const { machine, session: s, thread } = ctx.fleet.resolve(args.thread);
    const cold = args.anyway || args.now ? null : coldThread(thread, s);
    if (cold) return notSent(cold);
    const deliver = async (words) => {
      await ctx.worktrees?.restore(machine, s.cwd);
      const { text, note, files } = await withFiles(words, args.attachments, ctx.attachments, machine, s.cwd);
      // Before the message: the agent may be done by the time the call returns.
      const task = ctx.tasks.create({ sessionId: s.id, sessionLabel: labelOf(s), text: args.prompt });
      try {
        const res = await machine.call('thread.send', { thread: thread.id, text, show: args.prompt, files, source: 'orchestrator', steer: Boolean(args.now), taskId: task.id });
        if (res.queued) return `${labelOf(s)} gets it${note} when its current turn is over${thread.limitedUntil > Date.now() ? ' and its usage limit has reset' : ''}. Task ${task.id}.`;
        if (res.steered) return `${labelOf(s)} got it${note} into its running turn. Task ${task.id}.`;
        return `Sent to ${labelOf(s)}${note}. Task ${task.id} is running in the background.`;
      } catch (err) {
        ctx.tasks.drop(task.id);
        throw err;
      }
    };
    if (!ctx.souffleur?.covers(s.agent)) return deliver(args.prompt);
    // Prompt rules are on: improve the text first, in order per thread.
    return ctx.souffleur.inOrder(s.id, async () => {
      const prepared = await ctx.souffleur.prepare({ text: args.prompt, cwd: s.cwd, project: s.root, place: `${machine.id}:${s.cwd}`, signal: ctx.signal });
      if (ctx.signal?.aborted) throw new Error('The user stopped this before it was sent.');
      const session = { id: s.id, label: labelOf(s) };
      if (prepared.mode === 'question') {
        ctx.souffleur.finish(prepared, { session });
        return notSent(ctx.souffleur.describe(prepared).trim());
      }
      try {
        const out = await deliver(prepared.text);
        ctx.souffleur.finish(prepared, { session });
        return out + ctx.souffleur.describe(prepared);
      } catch (err) {
        ctx.souffleur.finish(prepared, { session, error: err.message.slice(0, 300) });
        throw err;
      }
    });
  },

  async start_thread(input, ctx) {
    const { fleet, settings, souffleur, signal, worktrees, actions, attachments, tasks } = ctx;
    const machine = pickMachine(fleet, input.machine);
    let cwd = String(input.folder ?? '').trim();
    if (!/^[/~]/.test(cwd)) throw new Error('The folder must be a full path or start with ~');
    const agent = !input.agent || input.agent === 'default' ? await defaultAgent(machine, settings) : input.agent;
    const label = agentLabel(agent);
    const info = (await machine.agents()).find((a) => a.id === agent);
    if (!info?.installed) throw new Error(tr('{agent} is not installed on {machine}.', { agent: label, machine: machine.label }));
    if (info.signedIn === false) throw new Error(tr('{agent} is not signed in on {machine}. Sign in there with: {command}', { agent: label, machine: machine.label, command: info.login }));
    const choice = chooseModel(agent, input, settings);
    const wanted = input.mode || settings.get().sessions?.mode || 'auto';
    const mode = info.modes.includes(wanted) ? wanted : info.modes.includes('auto') ? 'auto' : info.modes[0];
    const title = String(input.title ?? '').trim();
    let note = mode !== wanted && input.mode ? ` The permission mode "${wanted}" is not possible there, it runs with "${mode}".` : '';

    let words = String(input.prompt ?? '');
    let prepared = null;
    if (words.trim() && souffleur?.covers(agent)) {
      prepared = await souffleur.prepare({ text: words, cwd, project: fleet.projectOf?.(machine.id, cwd) ?? cwd, place: `${machine.id}:${cwd}`, signal });
      if (signal?.aborted) throw new Error('The user stopped this before it was started.');
      if (prepared.mode === 'question') {
        souffleur.finish(prepared, { session: { id: '', label } });
        return notSent(souffleur.describe(prepared).trim());
      }
      words = prepared.text;
    }

    let copy = null;
    let setup = [];
    if (input.worktree) {
      if (!worktrees) throw new Error('Copies of a project are not available here.');
      copy = await worktrees.create(machine, cwd, slug(title || words) || agent);
      cwd = copy.cwd;
      note += ` It works in a copy of the project (git worktree ${copy.path}, branch ${copy.branch}).`;
      if (copy.dirty) note += ' Changes in the project that are not committed are not in that copy.';
      const first = await actions?.forCopy(machine, cwd);
      setup = first?.setup ?? [];
      note += first?.note ?? '';
    }
    let t;
    let task = null;
    const origin = ctx.origin ?? 'orchestrator';
    try {
      const { text, files } = await withFiles(words, input.attachments, attachments, machine, cwd);
      t = await machine.call('thread.create', {
        agent,
        cwd,
        mode,
        ...choice,
        plan: Boolean(input.plan),
        ...(title ? { title: title.slice(0, 80) } : {}),
        autoContinue: ctx.autoContinue ?? Boolean(settings.get().sessions?.continueAfterLimit),
        origin,
        ...(copy ? { copy: { path: copy.path, branch: copy.branch } } : {}),
        ...(setup.length ? { setup } : {}),
      });
      if (text.trim()) {
        // The task first: the agent may be done by the time the call returns.
        if (origin !== 'user') task = tasks.create({ sessionId: `${machine.id}/${t.id}`, sessionLabel: `${label}${title ? ` "${title}"` : ''}`, text: String(input.prompt) });
        await machine.call('thread.send', { thread: t.id, text, files, show: String(input.prompt), source: origin, ...(task ? { taskId: task.id } : {}) });
        t = await machine.call('thread.get', { thread: t.id });
      }
    } catch (err) {
      if (task) tasks.drop(task.id);
      if (t) await machine.call('thread.delete', { thread: t.id }).catch(() => {});
      if (copy) await worktrees.remove(machine, copy).catch(() => {});
      throw err;
    }
    const id = `${machine.id}/${t.id}`;
    ctx.onStarted?.(id);
    if (prepared) souffleur.finish(prepared, { session: { id, label: `${label} "${t.title}"` } });
    const how = [choice.model && `model ${choice.model}`, choice.effort && `effort ${choice.effort}`, input.plan && 'planning first'].filter(Boolean).join(', ');
    let out = `Started ${label} "${t.title ?? label}"${how ? ` (${how})` : ''} on ${machine.label} in ${cwd} (thread ${id}).${note}`;
    if (task) out += ` Gave it the task (${task.id}); it is working in the background.`;
    return out + (prepared ? souffleur.describe(prepared) : '');
  },

  async wait_for_thread({ thread, seconds = 60 }, { fleet, signal, onSeen }) {
    const { machine, session: s } = fleet.resolve(thread);
    const until = Date.now() + Math.min(Math.max(seconds, 5), 300) * 1000;
    const now = () => fleet.sessions().find((x) => x.id === s.id);
    const status = () => now()?.status;
    while (status() === 'working' && Date.now() < until && !signal?.aborted) await sleep(250);
    const { items } = await machine.call('thread.read', { thread: s.threadId, limit: 12 });
    onSeen?.(lastEnd(items));
    return `State: ${status() === 'working' ? 'still working (time is up)' : status()}${now()?.plan ? ', its plan waits for approval (implement_plan)' : ''}\n--- its last entries ---\n${flat(items.map(itemText).filter(Boolean).join('\n').slice(-4000), 4000)}`;
  },

  async answer_thread(input, { fleet }) {
    const { machine, session: s, thread } = fleet.resolve(input.thread);
    const item = (thread.asks ?? []).find((a) => a.id === input.ask);
    if (!item) {
      const now = (thread.asks ?? []).map((a) => `ask ${a.id}: ${describeAsk(a)}`).join('\n');
      throw new Error(`Not answered: that question is no longer open.${now ? ` It asks something else now, tell the user first:\n${now}` : ''}`);
    }
    const reply = replyFrom(item, input);
    await machine.call('thread.answer', { thread: thread.id, ask: item.id, reply });
    return `Answered ${labelOf(s)}: ${replyText(item, reply)}.`;
  },

  async implement_plan({ thread, new_thread }, { fleet, tasks }) {
    const { machine, session: s, thread: t } = fleet.resolve(thread);
    const { items } = await machine.call('thread.read', { thread: t.id, limit: 200 });
    const plan = items.findLast((i) => i.type === 'plan' && i.state === 'open');
    if (!plan) throw new Error('This thread has no open plan.');
    const task = tasks.create({ sessionId: s.id, sessionLabel: labelOf(s), text: tr('Carry out the plan') });
    try {
      const made = await machine.call('thread.implement', { thread: t.id, item: plan.id, fresh: Boolean(new_thread), taskId: task.id });
      if (new_thread) tasks.moved(task.id, `${machine.id}/${made.id}`);
      return `${new_thread ? `A new thread (${machine.id}/${made.id})` : labelOf(s)} carries out the plan now. Task ${task.id}.`;
    } catch (err) {
      tasks.drop(task.id);
      throw err;
    }
  },

  async interrupt_thread({ thread }, { fleet }) {
    const { machine, session: s } = fleet.resolve(thread);
    return (await machine.call('thread.interrupt', { thread: s.threadId })) ? `Stopped ${labelOf(s)}.` : `${labelOf(s)} was not working.`;
  },

  async settle_thread({ thread, settled = true }, { fleet }) {
    const { machine, session: s } = fleet.resolve(thread);
    await machine.call('thread.update', { thread: s.threadId, settled });
    return `${labelOf(s)} is ${settled ? 'settled' : 'back in the list'}.`;
  },

  async delete_thread({ thread }, ctx) {
    const { machine, session: s, thread: t } = ctx.fleet.resolve(thread);
    return `Deleted ${labelOf(s)}. ${worktreeNote(await removeThread(ctx, { machine, thread: t, id: s.id }))}`.trim();
  },

  async rename_thread({ thread, title }, { fleet }) {
    const { machine, session: s } = fleet.resolve(thread);
    await machine.call('thread.update', { thread: s.threadId, title });
    return `Renamed to "${title}".`;
  },

  async run_command(input, ctx) {
    const { machine: ref, folder, command } = input;
    const { fleet, ultra } = ctx;
    const machine = pickMachine(fleet, ref);
    if (!/^[/~]/.test(folder)) throw new Error('The folder must be a full path or start with ~');
    // With Ultra on Vicar pushes itself, after a look at what goes out.
    const git = ultra?.enabled && ctx.turnKind === 'user' ? routineGit(command, { cwd: folderOn(machine, folder) }) : null;
    if (git?.push) {
      const before = git.before ? `${await IMPL.run_command({ ...input, command: git.before }, ctx)}\n` : '';
      return `${before}${await ultra.pushFolder(machine, folder, git.push, ctx.confirm)}`;
    }
    try {
      const out = await machine.exec(`cd ${shFolder(folder)} || exit 1\n{ ${command}\n} 2>&1`, { timeoutMs: COMMAND_MS });
      return `It ran on ${machine.label}.\n--- output ---\n${out.trim().slice(-6000) || '(none)'}`;
    } catch (err) {
      throw new Error(`The command failed on ${machine.label}: ${err.message.slice(-3000)}`);
    }
  },

  async remember({ kind, text, title, when, steps }, { memory, turnKind }) {
    if (!memory) throw new Error('Memory is not available');
    const res = memory.add({ kind, text, title, when, steps, actor: 'live', ...(turnKind === 'user' ? {} : { status: 'proposed' }) });
    if (res.error) throw new Error(res.error);
    // Learned from an agent's words, or against something pinned: the user decides.
    if (res.item.status === 'proposed') return `Proposed (${res.item.id}): it counts once the user approves it in Vicar under Memory.`;
    return `Saved (${res.item.id}).`;
  },

  async recall({ query, from }, { memory, notes }) {
    if (!memory) throw new Error('Memory is not available');
    const note = notes?.open(query, from);
    if (note) return note;
    const found = memory.recall(query);
    const pages = notes?.search(query) ?? [];
    return pages.length ? [...pages, ...(/^Nothing relevant/.test(found) ? [] : [found])].join('\n') : found;
  },

  async write_note({ title, text, replace }, { notes, turnKind }) {
    if (!notes) throw new Error('Notes are not available here.');
    // Read again much later, it must not pass for something the user said.
    const n = notes.write(title, turnKind === 'user' ? text : `*${tr('Noted from what an agent reported, not from you:')}*\n\n${text}`, { replace });
    const near = n.created ? notes.similar(n.title) : null;
    return `${n.created ? 'New note' : 'Updated'}: "${n.title}" (${n.size} characters).${near ? ` There is also "${near}": link it, or keep one of the two.` : ''}`;
  },

  async automate(input, ctx) {
    const { plans } = ctx;
    if (!plans) throw new Error('Planning is not available here.');
    if (input.cancel !== undefined) {
      if (!plans.remove(input.cancel)) throw new Error(`No plan ${input.cancel}. Call automate without anything for the list.`);
      return `Plan ${input.cancel} is off.`;
    }
    if (!input.run) {
      if (Object.keys(input).length) throw new Error('Say in run what to do then.');
      return plans.list().map((p) => `${p.id} | ${plans.when(p)} | ${p.command}${p.who ? ` ${p.who}` : ''}: ${p.what.slice(0, 100)}`).join('\n') || 'No plans.';
    }
    const p = plans.add(checkPlan(input, ctx));
    return `Planned (${p.id}): ${plans.when(p)}.`;
  },

  async job(input, ctx) {
    const { ultra, fleet } = ctx;
    const user = ctx.turnKind === 'user';
    const { id, title, goal, criteria, assumptions, folder, machine: ref, items, merge, push, deploy, need, answer, stop } = input;
    if (need !== undefined) {
      if (!user) throw new Error('Only the user can decide that, in a message of theirs.');
      if (answer === undefined) throw new Error('answer is missing.');
      const found = ultra.jobs.findNeed(need);
      if (!found) throw new Error('That is no longer open.');
      ultra.heard(ctx.turnText, { job: found.job });
      if (!(await ultra.answer(need, answer))) throw new Error(`Give one of these as the answer: ${found.need.options.join(' / ')}`);
      return `Decided: ${answer}.`;
    }
    if (!id) {
      if (!goal && !items) return ultra.lines().join('\n') || 'No jobs.';
      if (!user) throw new Error('A new job needs a request of the user.');
      const machine = pickMachine(fleet, ref);
      const cwd = String(folder ?? '').trim();
      if (!/^[/~]/.test(cwd)) throw new Error('folder must be a full path or start with ~');
      const full = (await machine.exec(`cd ${shFolder(cwd)} 2>/dev/null || exit 3; pwd -P`).catch(() => {
        throw new Error(`There is no folder ${cwd} on ${machine.label}.`);
      })).replace(/\n$/, '');
      const granted = Boolean(merge) && wantsMerge(ctx.turnText);
      const no = forbidden(ctx.turnText);
      const hold = { merge: merge === false || no.merge, push: push === false || no.push, deploy: deploy === false }; // your words about it: Jobs.create
      const job = ultra.jobs.create({ title, goal, criteria, assumptions, machineId: machine.id, cwd: full, root: fleet.projectOf?.(machine.id, full) ?? full, items, request: ctx.turnText, merge: granted, hold });
      ultra.soon();
      return `Job ${job.id} "${job.title}" is set up with ${job.items.length} item${job.items.length > 1 ? 's' : ''}. Vicar starts the agents and checks what they do. ${hold.merge ? 'At the end the user is asked about the merge.' : `When everything is checked, Vicar merges it by itself${hold.push ? ' and does not push' : ' and pushes, if the project has a remote'}.`} ${job.hold.deploy ? 'It is not deployed.' : 'After that it is deployed the way the project has for it, or the user is asked.'}`;
    }
    const job = ultra.jobs.get(id);
    if (!job) throw new Error(`There is no job ${id}.`);
    if (stop) {
      if (!user) throw new Error('Only the user can end a job. Ask them with ask_user and the id of the job.');
      return (await ultra.stopJob(id)) ? `Job "${job.title}" is stopped. What its agents did is still there.` : 'It is over already.';
    }
    if (goal || criteria || folder || ref || title) throw new Error('Goal and criteria of a job stay as they are. Add items, or stop it and make a new one when the user wants something else.');
    // Holding back is always fine; letting go again takes the user's own words.
    const back = [merge === false ? 'merge' : null, push === false ? 'push' : null, deploy === false ? 'deploy' : null].filter(Boolean);
    const go = user ? [merge && wantsMerge(ctx.turnText) ? 'merge' : null, push && wantsPush(ctx.turnText) ? 'push' : null, deploy && wantsDeploy(ctx.turnText) ? 'deploy' : null].filter(Boolean) : [];
    if (items || assumptions || back.length || go.length) {
      if (job.over) throw new Error('This job is over.');
      // What is added now would never be merged, and the old state would go live.
      if (job.merged && items) throw new Error('Not added: this job is merged already. More work, also a fix, is a new job; it takes a request of the user.');
      if (items && ultra.finishing.has(job)) throw new Error('Not added: the job is being finished and merged right now. Look at it again in a moment; once it is merged, more work is a new job.');
      if (isDeploying(job) && back.includes('deploy')) throw new Error('Too late: it is being deployed right now. Ending the job stops the command.');
      job.hold ??= {};
      if (user) ultra.heard(ctx.turnText, { job });
      for (const k of back) Object.assign(job.hold, { [k]: true }), (job.grant[k] = false);
      for (const k of go) job.hold[k] = false;
      if (go.includes('deploy')) job.said = null;
      if (go.includes('merge')) job.grant.merge = true;
      if (items) {
        ultra.jobs.add(job, items);
        job.asked = false;
      }
      if (assumptions) job.assumptions = [...new Set([...job.assumptions, ...assumptions.map((a) => String(a).replace(/\s+/g, ' ').trim().slice(0, 300))])].filter(Boolean).slice(-20);
      ultra.jobs.save();
      ultra.soon();
      return 'Noted.';
    }
    return [`${job.id} "${job.title}": ${stateOf(job)}`, `Goal: ${job.goal}`, `Criteria: ${job.criteria.join('; ')}`, ...job.items.map((i) => `${i.id} "${i.title}" ${i.state}, thread ${i.thread ?? 'none yet'}, sent back ${i.rounds} times${i.evidence?.findings?.length ? `\n  found: ${i.evidence.findings.map((f) => flat(f.text, 500)).join(' | ')}` : ''}`), ...job.needs.map((n) => `The user has to decide (${n.id}): ${n.title}`)].join('\n');
  },

  async verify_job({ job: id }, { ultra }) {
    const job = ultra.jobs.get(id);
    if (!job || job.over) throw new Error(`There is no open job ${id}.`);
    if (job.merged) throw new Error('It was checked and is merged already. To have it looked at again, make a new job.');
    return ultra.recheck(job) ? 'It is checked once more; Vicar tells you.' : 'Nothing in it is finished yet; Vicar checks it by itself when it is.';
  },

  async finish_job({ job: id, summary, deploy, health }, { ultra }) {
    const job = ultra.jobs.get(id);
    if (!job) throw new Error(`There is no job ${id}.`);
    if (deploy || health) job.hint = { command: deploy?.trim().slice(0, 1000), health: health?.trim().slice(0, 1000) }; // only ever offered to the user
    return ultra.finish(job, summary);
  },

  async forget({ query }, { memory, notes }) {
    if (notes?.remove(query)) return `Deleted the note "${query}" (a copy stays in the trash folder).`;
    if (!memory) throw new Error('Memory is not available');
    const res = memory.forget(query);
    if (res.error) throw new Error(res.error);
    return `Archived: ${res.item.text ?? res.item.title}`;
  },

  async usage_limits({ refresh }, { usage }) {
    if (!usage) throw new Error('Usage limits are not available here.');
    if (refresh) await usage.refresh();
    return usage.summary({ all: true }) || 'Nothing known yet.';
  },

  async list_tasks({ find, days }, { tasks, history }) {
    if (find !== undefined || days !== undefined) {
      if (!history) throw new Error('Earlier tasks are not kept here.');
      const { items, more } = history.find({ type: 'task', query: find ?? '', since: days ? Date.now() - days * 86_400_000 : 0, limit: 20 });
      const short = (t, n) => String(t ?? '').replace(/\s+/g, ' ').slice(0, n);
      return `${items.map((t) => `${new Date(t.at).toISOString().slice(0, 16)} | ${t.state} | ${t.label}${t.cwd ? ` in ${t.cwd}` : ''} | ${short(t.text, 200)}${t.result ? `\n  answer: ${short(t.result, 300)}` : ''}`).join('\n') || 'No such task.'}${more ? '\n… there are more; use more words or fewer days.' : ''}`;
    }
    const items = tasks.recent(20);
    if (!items.length) return 'No tasks yet.';
    return items
      .map((t) => `${t.id} | ${t.state} | ${t.sessionLabel} (${t.sessionId}) | ${new Date(t.createdAt).toISOString().slice(11, 16)} | ${t.text.slice(0, 120)}`)
      .join('\n');
  },
};

/** Delete a thread, what waits for it and the copy of the project it had, if nothing is lost with that. */
export async function removeThread({ tasks, worktrees }, { machine, thread, id, keepCopy = false }) {
  const copy = thread.copy && worktrees?.of(machine.id, thread.copy.path);
  const shared = copy && [...machine.threads.values()].some((t) => t.id !== thread.id && (t.copy?.path === copy.path || inside(t.cwd, copy.path)));
  await machine.call('thread.delete', { thread: thread.id });
  tasks?.closed(id);
  if (copy && keepCopy) worktrees.keep?.(copy);
  if (!copy || shared || keepCopy) return null;
  await sleep(500); // its processes are ending
  return worktrees.remove(machine, copy).catch((err) => ({ path: copy.path, name: copy.branch, removed: false, branch: 'kept', why: err.message }));
}

const MERGE = /\bmerg(?:e|en|ed|ing|st|t)\b|\bgemerg[etd]+\b|\bzusammenf(?:ü|ue)hr/;
const PUSH = /\b(?:ge)?push(?:e|en|es|ed|ing|st|t)?\b/;
const NOT = /\b(?:not|don'?t|never|without|no|nicht|kein\w*|ohne|nie|niemals)\b/;
/** "without asking" forbids nothing. */
const plainWords = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/\bohne (?:\w+ )?(?:zu fragen|nachzufragen|(?:nach|rück)fragen?)\b|\bwithout asking\b|\bdon'?t ask\b|\bnicht (?:nach)?fragen\b/g, ' ');

/** Whether you do not want that, in one part of what you said: "fix it, but do not push". */
const forbids = (re, text) => plainWords(text).split(/[.,;!?\n]|\b(?:und|and|aber|but)\b/).some((part) => re.test(part) && NOT.test(part));
/** Whether you ask for that now. "Can you push it?" does, "did you push it?" does not. */
const asksFor = (re, text) => {
  const t = plainWords(text);
  return re.test(t) && !NOT.test(t) && (!t.includes('?') || /^\W*(?:\w+\W+){0,3}(?:kannst|könntest|würdest|can|could|would) (?:du|you)\b/.test(t));
};
export const wantsPush = (text) => asksFor(PUSH, text);
export const forbidden = (text) => ({ merge: forbids(MERGE, text), push: forbids(PUSH, text) });

// Two sets of words: what lifts a "no" of yours is narrow, what counts for one
// is wide, with every form of the verb ("soll nicht gedeployt werden").
const DEPLOY = /\b(?:re)?deploy\w*/;
const GO_LIVE = /\bausliefer\w*|\bausrollen\b|\broll(?:ing)? (?:\w+ )?out\b|\bveröffentlich\w*|\bpublish\w*|\breleas(?:e|ing)\b(?! notes)|\b(?:go|going|put|take|bring)\b.*\blive\b|\blive (?:gehen|bringen|stellen|schalten|nehmen|setzen)\b|\bto production\b|\bin produktion (?:bringen|nehmen|geben|stellen)\b/;
const ANY_DEPLOY = /deploy/;
const ANY_LIVE = new RegExp(
  [
    GO_LIVE.source,
    /\baus(?:ge|zu)?(?:liefer|roll)\w*/, // ausgeliefert, auszurollen
    /\broll(?:ed|s|ing)?[ -]?(?:\w+ )?out\b|\brollouts?\b/,
    /\b(?:ge)?releas(?:e|es|ed|en|ing|t|ter?)\b(?! notes)|\bgepublish\w*/,
    /\b(?:goes|went|gone|taken|brought|made|be)\b.*\blive\b/,
    /\blive ?(?:zu ?)?(?:ge(?:gangen|bracht|stellt|schaltet|nommen|setzt|ht)|gehen|bringen|stellen|schalten|nehmen|setzen)\b/,
    /\b(?:in(?:to)?|to|on|auf) (?:die |der )?(?:production|produktion|prod)\b|\bproduktiv (?:ge|zu |setz|schalt|nehm)\w*/,
  ]
    .map((p) => p.source ?? p)
    .join('|'),
);
// The "no" after the verb: "rolle das noch nicht aus", "ausgeliefert wird es nicht".
const LIVE_NOT = /\b(?:veröffentliche?|release|publishe?|(?:liefere?|rolle?)(?=.*\baus\b))(?: (?:das|dies\w*|es|sie|ihn|die|den|bitte|noch|mal|jetzt|erstmal|auf keinen fall))* (?:nicht|nie|niemals|nichts)\b|\b(?:ausgeliefert|ausgerollt|veröffentlicht|gereleas\w+) (?:wird|werden|soll\w*|darf|dürfen)\b.*\b(?:nicht|nichts|nie|niemals|später)\b/;
const NOT_DEPLOY = new RegExp(`${NOT.source}|\\b(?:avoid|skip|leave|wait|later|hold off|refrain|warte|später|verzichte\\w*)\\b|\\bich\\b.*\\bselb(?:st|er)\\b|\\bmyself\\b|\\bnichts\\b|\\b(?:cannot|dont|neither|nor|nothing|nobody|weder|niemand|keinesfalls)\\b|\\b(?:must|should|shall|need)n'?t\\b|\\b(?:can|won|is|are)'t\\b`);
/**
 * Whether you do not want it deployed. In doubt, yes: also at the end of a list
 * ("do not push, merge or deploy"), and in any part of what you said. "Do not
 * ask before you deploy" and "do not forget to deploy" forbid nothing.
 */
export function forbidsDeploy(text) {
  return plainWords(text)
    .replace(/(^|\s)--?[a-z][\w-]*/g, ' ') // the options of a command
    .replace(/\bdo not ask\b|\bno need to ask\b|\b(?:do not|don't) forget\b|\bnicht vergessen\b|\bvergiss nicht\b|\bwithout (?:a |any )?(?:question|confirmation)s?\b/g, ' ')
    .split(/[.;!?\n]|\b(?:aber|but|then|dann|danach|afterwards)\b/)
    .some((part) => {
      const pieces = part.split(',');
      const about = (p) => ANY_DEPLOY.test(p) || ANY_LIVE.test(p);
      const negated = (p) => /\bnicht live\b/.test(p) || LIVE_NOT.test(p) || (ANY_DEPLOY.test(p) && NOT_DEPLOY.test(p)) || [...p.matchAll(new RegExp(ANY_LIVE, 'g'))].some((m) => NOT_DEPLOY.test(p.slice(0, m.index)));
      return pieces.some((p, i) => negated(p) || (about(p) && pieces.slice(0, i).some((q) => NOT_DEPLOY.test(q) && /\b(?:ge)?push|merg|commit|delet|lösch|restart|\bneu ?start/.test(q))));
    });
}
/** "Das kann jetzt gedeployt werden" asks for it, "es wurde gedeployt" only tells. */
const LET_GO = /\b(?:soll|kann|darf|muss|can|may|should|must)\b.*(?:\b(?:ge(?:re)?deploy\w*|ausgeliefert|ausgerollt|veröffentlicht) werden\b|\bbe (?:released|rolled out)\b)/;
export const wantsDeploy = (text) => (asksFor(DEPLOY, text) || asksFor(GO_LIVE, text) || asksFor(LET_GO, text)) && !forbidsDeploy(text);

/** Whether these words of the user ask for a merge, whatever Vicar thinks of the result. */
export function wantsMerge(text) {
  const t = String(text ?? '').toLowerCase();
  if (!/\bmerg(?:e|en|ed|ing|st|t)\b|\bgemerg[et]+\b|\bzusammenf(?:ü|ue)hr/.test(t)) return false;
  return !/\b(?:not|don't|dont|never|without|no|nicht|kein\w*|ohne|nie|noch)\b|\?/.test(t);
}

/** A folder as a full path there, without "~" and "..". */
const folderOn = (machine, folder) => {
  const full = path.posix.normalize(String(folder ?? '').trim().replace(/^~(?=\/|$)/, machine.home ?? '~')).replace(/(.)\/$/, '$1');
  return full.startsWith('/') ? full : null;
};

const slug = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');

/** What a tool says when the agent did not get its task. */
const notSent = (text) => ({ text, sent: false });

function labelOf(s) {
  return tr('{who} on {machine}', { who: `${agentLabel(s.agent)}${s.name ? ` "${s.name}"` : ''}`, machine: s.machine });
}

/** Plain-language confirmation text for risky tools. */
function describeRisk(name, input, ctx) {
  const { fleet } = ctx;
  let label = input.thread;
  let thread = null;
  try {
    if (input.thread) {
      const found = fleet.resolve(input.thread);
      [label, thread] = [labelOf(found.session), found.thread];
    }
  } catch {
    /* keep raw */
  }
  switch (name) {
    case 'answer_thread': {
      const item = thread?.asks?.find((a) => a.id === input.ask);
      const choice = safe(() => replyText(item, replyFrom(item, input))) ?? '?';
      return { title: tr('Answer {label}: “{choice}”', { label, choice }), detail: item ? describeAsk(item) : '' };
    }
    case 'send_message':
      return { title: tr('Give {label} a task', { label }), detail: String(input.prompt ?? '') };
    case 'implement_plan':
      return { title: tr('Let {label} carry out its plan', { label }), detail: '' };
    case 'start_thread':
      return {
        title: tr('Start {agent}', { agent: input.agent && input.agent !== 'default' ? agentLabel(input.agent) : tr('an agent') }),
        detail: [[input.folder, input.machine].filter(Boolean).join(' · '), input.mode === 'full' ? tr('With full access: it asks for nothing.') : '', input.prompt].filter(Boolean).join('\n'),
      };
    case 'interrupt_thread':
      return { title: tr('Interrupt {label}', { label }), detail: tr('Stops the agent’s current turn.') };
    case 'delete_thread':
      return { title: tr('Delete {label}', { label }), detail: tr('Its conversation is deleted, too.') };
    case 'automate': {
      const p = checkPlan(input, ctx);
      return { title: tr('Plan “{command}”, {when}', { command: tr(p.command), when: ctx.plans.when(p) }), detail: [p.who, p.what].filter(Boolean).join('\n') };
    }
    case 'run_command':
      return { title: tr('Run a command on {machine}', { machine: input.machine ?? tr('the machine') }), detail: `${input.folder}$ ${input.command}` };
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
   * Start a thread for the user, who asked for it in the UI: nothing to
   * confirm, and the prompt goes out as they wrote it. Resolves with its id.
   */
  async startForUser(args) {
    let id = null;
    await IMPL.start_thread(args, { ...this.ctx, souffleur: null, origin: 'user', onStarted: (x) => (id = x) });
    return id;
  }

  /** A thread for a job of Ultra (supervisor.js): its prompt goes out as it is, and it goes on by itself after a usage limit. */
  async startForJob(args) {
    let id = null;
    await IMPL.start_thread(args, { ...this.ctx, souffleur: null, autoContinue: true, onStarted: (x) => (id = x) });
    return id;
  }

  async run(name, input, hooks = {}) {
    let args;
    try {
      if (!Object.hasOwn(IMPL, name)) throw new Error(`Unknown tool ${name}`);
      args = checkInput(name, input);
      if (name === 'automate' && args.run && args.cancel === undefined) checkPlan(args, this.ctx);
    } catch (err) {
      return { ok: false, text: `Error: ${err.message}` };
    }
    const turn = { kind: hooks.turnKind, askedBefore: (a) => this.askedBefore(a, hooks.turnAt), reports: (ref) => this.isAbout(ref, hooks.sessions), ultra: Boolean(this.ctx.ultra?.enabled), routine: (i) => this.isRoutine(i, hooks.turnText), job: hooks.job ? this.ctx.ultra?.context(hooks.job) : null };
    const note = (outcome, text, confirmed) => this.ctx.audit?.note({ turn: turn.kind, tool: name, input: args, outcome, text, confirmed });
    // `approved`: a plan, whose command you agreed to when it was made.
    const verdict = hooks.approved ? null : decide(name, args, turn);
    if (verdict?.refuse) {
      note('refused', verdict.refuse);
      return { ok: false, text: verdict.refuse };
    }
    let confirmed = hooks.approved ? 'planned' : undefined;
    if (verdict === 'confirm' && turn.job) {
      // Nobody may be there right now: it waits as a decision about that job.
      const ask = describeRisk(name, args, this.ctx);
      note('asked', '');
      return { ok: true, text: this.ctx.ultra.propose(turn.job.id, { tool: name, args, ...ask }) };
    }
    if (verdict === 'confirm' && this.ctx.settings.get().orchestrator.confirmDangerous) {
      const ask = describeRisk(name, args, this.ctx);
      const approved = await this.ctx.confirm({ ...ask, spoken: () => describeRisk(name, args, this.ctx) });
      if (approved === null) {
        note('unanswered', '');
        return { ok: false, text: 'Not done: Vicar asked the user, and they have not answered. They may be away. Tell them in one sentence what you suggest, and do it when they say so.' };
      }
      if (!approved) {
        note('declined', '');
        return { ok: false, text: 'The user declined this action. Do not retry it unless they ask again.' };
      }
      confirmed = 'yes';
    }
    try {
      const out = await IMPL[name](args, { ...this.ctx, turnKind: turn.kind, turnText: hooks.turnText ?? '', signal: hooks.signal, onStarted: hooks.onStarted, onSeen: hooks.onSeen });
      const { text, sent = true } = out && typeof out === 'object' ? out : { text: out };
      note('ok', '', confirmed);
      return { ok: true, text: String(text), ...(sent ? {} : { sent }) };
    } catch (err) {
      note('error', err.message, confirmed);
      return { ok: false, text: `Error: ${err.message}` };
    }
  }

  /**
   * Whether a command is git's everyday work in a project Vicar knows. A merge
   * or a push only when the user's own words ask for it: this turn may have
   * begun with something else, and what a push takes along nobody checked yet.
   */
  isRoutine({ machine: ref, folder, command }, words) {
    const machine = safe(() => pickMachine(this.ctx.fleet, ref));
    const cwd = machine && folderOn(machine, folder);
    const git = cwd && routineGit(command, { cwd });
    if (!git?.only || (git.push && !wantsPush(words)) || (git.merge && !wantsMerge(words) && !asksFor(MERGE, words))) return false;
    const known = [...this.ctx.fleet.sessions().filter((s) => s.machineId === machine.id).map((s) => s.root), ...(this.ctx.ultra?.jobs.items ?? []).filter((j) => j.machineId === machine.id).map((j) => j.root)];
    return known.some((root) => root && root !== '/' && root !== machine.home && inside(cwd, root));
  }

  /**
   * Whether `ref` is the one thread the event of this turn is about. With
   * reports of several in it, one agent's words could steer another.
   */
  isAbout(ref, sessions = []) {
    const id = safe(() => this.ctx.fleet.resolve(String(ref)).session.id);
    return Boolean(id) && sessions.length > 0 && sessions.every((s) => s === id);
  }

  /** Whether an agent already asked this when the user spoke: only then can they have meant it. */
  askedBefore(input, turnAt) {
    const item = safe(() => this.ctx.fleet.resolve(input.thread).thread.asks.find((a) => a.id === input.ask));
    return !item || !turnAt || item.at <= turnAt;
  }
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}
