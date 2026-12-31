// The orchestrator's hands: what it can do with the agents and threads on all
// machines. Its agent calls these as tools (toolset.js) through the host it
// runs on; you start threads through the same code (startForUser).

import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readChanges, readCommit, snapshot } from '../fleet/changes.js';
import { askLine } from '../../web/js/ask-words.js';
import { describeAsk, replyFrom, replyText } from '../fleet/asks.js';
import { inside, worktreeNote } from '../fleet/worktrees.js';
import { shFolder } from '../shell.js';
import { splitDiff } from '../../web/js/git-diff.js';
import { classify } from '../souffleur/rules.js';
import { gateFacts, landFacts, openPoints, pointWords, resultsOf } from '../../web/js/results.js';
import { headline } from '../../web/js/headline.js';
import { tr } from '../../web/js/i18n.js';
import { attachmentIds, withAttachments } from '../attachments.js';
import { agentLabel } from './agents.js';
import { PLANNABLE, checkInput } from './toolset.js';
import { decide } from './policy.js';
import { pushFolder } from './land.js';
import { routineGit } from './git-commands.js';

const MAX_DIFF = 8000; // characters of a diff the orchestrator gets at once
const MAX_READ = 9000;
const COMMAND_MS = 120_000;
const LOOKS_AT_ONCE = 6; // sessions looked at side by side
const SHOWN_RESULTS = 12;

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

/** One line per result Vicar looks after: how far it is and what its agent said first. */
function resultLines(tasks, fleet) {
  return resultsOf(tasks.items, (id) => fleet.locate(id).thread)
    .filter((r) => r.state !== 'working')
    .slice(0, SHOWN_RESULTS)
    .map(({ task, thread, state }) => {
      const open = openPoints(task.gate).map((p) => pointWords(p).slice(0, 200));
      const said = headline(task.result).slice(0, 160);
      return `- result ${task.sessionId} "${thread.title ?? ''}": ${[state.replace('_', ' '), task.gate?.files ? `files changed: ${task.gate.files}` : null, ...gateFacts(task.gate), ...landFacts(task.land), task.land?.error?.slice(0, 200), open.length ? `open: ${open.join(' / ')}` : null, said && `it said "${said}"`].filter(Boolean).join(' | ')}`;
    });
}

/** What the orchestrator knows of everything at the start of a turn. */
export function fleetContext(fleet, usage = null, overlap = null, tasks = null) {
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
  const results = tasks ? resultLines(tasks, fleet) : [];
  if (results.length) lines.push('Results:', ...results);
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
    `Suggest a new thread to the user instead, in one short question (work with agent ${s.agent}, folder ${s.root ?? s.cwd}, machine ${s.machineId}, and everything it needs to know in the prompt), and wait for the answer.`,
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
  if (run.do === 'thread') {
    if (args.do !== 'stop') throw new Error('Of thread only stop can be planned.');
    args.threads = args.threads.map((ref) => fleet.resolve(ref).session.id);
    return { ...when, run: { do: run.do, args }, command: run.do, what: tr('Stop'), who: args.threads.map((id) => labelOf(fleet.resolve(id).session)).join(', ') };
  }
  if (run.do === 'work' && !args.folder === !args.thread) throw new Error('Give folder or thread.');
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
      if (!args.anyway && thread.cache?.until && when.at > thread.cache.until && thread.context?.used > 20_000) {
        throw Object.assign(new Error(`By then the prompt cache of ${who} is cold and its agent would read its whole conversation again at full price. Plan it with folder instead of thread, with everything the agent needs to know in the prompt; or add anyway if the user wants this thread.`), { cold: true });
      }
    } catch (err) {
      // On a machine that is away right now: what it may be waiting for.
      const m = fleet.findMachine(String(args.thread).split('/')[0]);
      if (err.cold || !String(args.thread).includes('/') || !m || m.status === 'online') throw err;
      who = args.thread;
    }
    target = args.thread;
  }
  return { ...when, run: { do: run.do, args }, command: run.do, what: String(args.prompt ?? args.command ?? args.title ?? ''), ...(who ? { who } : {}), ...(target ? { target } : {}) };
}

const flat = (t, n) => {
  const s = String(t ?? '').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > n ? `${s.slice(0, n)} …` : s;
};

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
      return i.state === 'open' ? `[waits for an answer, ask ${i.id}] ${describeAsk(i)}` : `[asked the user] ${flat(i.kind === 'approval' ? askLine(i) : i.title, 300)} -> ${i.reply ? replyText(i, i.reply) : i.state}`;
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

/** What Vicar adds to a task: what its own code sees to later (gate.js, land.js). */
function rules(ctx, machine, cwd) {
  const language = ctx.settings.get().orchestrator?.language || 'English';
  const first = `Begin your last answer, also one that a hook makes you add, with one sentence in ${language} on the outcome of the task: it is read aloud.`;
  return ctx.worktrees?.of(machine.id, cwd) ? `[Vicar] Commit your work on this branch, with clear messages, and run the project's tests. If git cannot write here, leave that out without a word: Vicar commits the rest. Do not push, merge or deploy: that comes later. ${first}` : `[Vicar] ${first}`;
}

/** Without a copy: how the folder is now, so that the result can say whether files changed where nobody checks (gate.js). */
export const asItIs = async (ctx, machine, cwd) => (ctx.worktrees?.of(machine.id, cwd) ? {} : { began: await snapshot(machine, cwd).catch(() => null) });

/** The next task for a thread that is there. */
async function goOn(args, ctx) {
  const { machine, session: s, thread } = ctx.fleet.resolve(args.thread);
  const cold = args.anyway || args.now ? null : coldThread(thread, s);
  if (cold) return notSent(cold);
  // A message would be taken for the go-ahead while the plan stays open, and it could be carried out twice.
  if (thread.proposed && !args.plan) return notSent(`NOT sent: the plan of ${labelOf(s)} waits for the user. If they agreed to it: answer with carry_out "here". If they ask about it or want it changed: this call again with plan.`);
  const deliver = async (words) => {
    await ctx.worktrees?.restore(machine, s.cwd);
    const { text, note, files } = await withFiles(classify(words) === 'command' ? words : `${words}\n\n${rules(ctx, machine, thread.cwd)}`, args.attachments, ctx.attachments, machine, s.cwd);
    // Before the message: the agent may be done by the time the call returns.
    const task = ctx.tasks.create({ sessionId: s.id, sessionLabel: labelOf(s), text: args.prompt, gate: null, ...(await asItIs(ctx, machine, thread.cwd)) });
    try {
      ctx.gate?.stop(s.id);
      if (thread.proposed && !thread.plan) await machine.call('thread.update', { thread: thread.id, plan: true }); // one it made by itself: it is still not the go-ahead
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
}

/** A thread of its own for a wish, in its own copy of the project where that is possible. */
async function begin(input, ctx) {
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
    copy = await worktrees.create(machine, cwd, slug(title || words) || agent).catch((err) => {
      if (input.worktree !== 'try' || !['nocommit', 5, 4].includes(err.code ?? err.exitCode)) throw err;
      note += ' It works in the folder itself: without a commit in a git repository there is no copy, and Vicar cannot check what it does.';
      return null;
    });
  }
  if (copy) {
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
    const { text, files } = await withFiles(origin === 'user' ? words : `${words}\n\n${rules(ctx, machine, cwd)}`, input.attachments, attachments, machine, cwd);
    t = await machine.call('thread.create', {
      agent,
      cwd,
      mode,
      ...choice,
      plan: Boolean(input.plan),
      ...(title ? { title: title.slice(0, 80) } : {}),
      autoContinue: Boolean(settings.get().sessions?.continueAfterLimit),
      origin,
      ...(copy ? { copy: { path: copy.path, branch: copy.branch } } : {}),
      ...(setup.length ? { setup } : {}),
    });
    if (text.trim()) {
      // The task first: the agent may be done by the time the call returns.
      if (origin !== 'user') task = tasks.create({ sessionId: `${machine.id}/${t.id}`, sessionLabel: `${label}${title ? ` "${title}"` : ''}`, text: String(input.prompt), gate: null, ...(await asItIs(ctx, machine, cwd)) });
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
}

/** What really changed in a thread's folder: the files and commits, then the diff, cut off. */
async function readWork({ thread, file, commit }, { fleet }) {
  const { machine, session: s } = fleet.resolve(thread);
  if (commit !== undefined && !/^[0-9a-f]{4,64}$/.test(commit)) throw new Error('commit needs the hash of a commit, as look lists them.');
  const c = commit ? { ...(await readCommit(machine, s.cwd, commit)), files: [] } : await readChanges(machine, s.cwd);
  const files = splitDiff(c.diff);
  const states = new Map(c.files.map((f) => [f.path, f.state]));
  const line = (f) => `${states.get(f.path) ?? (commit ? 'in commit' : 'new')} ${f.from ? `${f.from} -> ` : ''}${f.path}${f.add || f.del ? ` (+${f.add} -${f.del})` : ''}`;
  // Without a diff of their own: too many new ones, or past the limit.
  const bare = c.files.filter((f) => !files.some((d) => d.path === f.path || (f.path.endsWith('/') && d.path.startsWith(f.path)))).map((f) => `${f.state} ${f.path}`);
  const out = [commit ? `Commit ${commit} in ${s.cwd}` : `${c.root}, branch ${c.branch ?? '?'}${c.ahead ? `, ${c.ahead} commits not pushed` : ''}`];
  const text = (list) => list.map((f) => [`--- ${line(f)}`, ...(f.binary ? ['(not a text file)'] : f.lines.map((l) => (l.op === '@' ? l.text : l.op + l.text)))].join('\n')).join('\n');
  const wanted = file === undefined ? files : files.filter((f) => f.path === file || f.path.endsWith(`/${file}`));
  if (file !== undefined && !wanted.length) throw new Error(`No change in a file "${file}". Use changes for the list.`);
  if (file === undefined) {
    const all = [...files.map(line), ...bare];
    out.push(all.length ? all.slice(0, 60).join('\n') : 'Nothing changed since the last commit.');
    if (all.length > 60) out.push(`… and ${all.length - 60} more files`);
    if (c.commits?.length) out.push('Last commits:', ...c.commits.slice(0, 5).map((k) => `${k.hash} ${new Date(k.at).toISOString().slice(0, 16)} ${k.subject.slice(0, 100)}`));
  }
  const diff = text(wanted);
  if (diff) out.push(diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n… cut off. Take one with file.` : diff);
  if (c.truncated) out.push('(There is more than Vicar reads at once.)');
  return out.join('\n');
}

/** Which sessions still need something (tidy.js). */
async function reviewAll({ fleet, tidy }) {
  const sessions = fleet.sessions();
  const found = new Array(sessions.length);
  let next = 0;
  // A few at a time: each one asks git.
  const work = async () => {
    while (next < sessions.length) {
      const i = next++;
      found[i] = await tidy.review(sessions[i].id).catch((err) => ({ kind: 'kept', why: [`it could not be looked at: ${err.message}`], answer: '' }));
    }
  };
  await Promise.all(Array.from({ length: LOOKS_AT_ONCE }, work));
  const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
  const end = (text, n) => (text.length > n ? `… ${text.slice(-n)}` : text);
  const lines = (kind) =>
    sessions.flatMap((s, i) => {
      const { kind: k, why, answer } = found[i];
      if (k !== kind) return [];
      const last = s.updated ? ` | last change ${new Date(s.updated).toISOString().slice(0, 16)}` : '';
      return [`- ${oneLine(threadLine(s))}${last}${why.length ? `\n  why: ${oneLine(why.join('; '))}` : ''}${answer && kind !== 'busy' ? `\n  > ${end(oneLine(answer), kind === 'finished' ? 200 : 400)}` : ''}`];
    });
  const parts = [
    ['finished', 'Finished, and nothing would be lost'],
    ['needs', 'Need something'],
    ['kept', 'Kept'],
    ['busy', 'At work, or going on by themselves'],
  ].map(([kind, title]) => [title, lines(kind)]);
  const away = fleet.list().filter((m) => m.status !== 'online').map((m) => m.label);
  if (away.length) parts.push([`Not looked at, since not connected: ${away.join(', ')}`, []]);
  return parts.filter(([title, list]) => list.length || title.startsWith('Not looked')).map(([title, list]) => (list.length ? `${title} (${list.length}):\n${list.join('\n')}` : title)).join('\n\n') || 'No threads.';
}

const ONE = { stop: 'Stopped', settle: 'Put aside', activate: 'Back in the list' };

const IMPL = {
  work: (args, ctx) => {
    if (Boolean(args.thread) === Boolean(args.folder)) throw new Error('Give folder for a new thread, or thread to go on in one.');
    return args.thread ? goOn(args, ctx) : begin({ ...args, worktree: args.here || args.reads_only ? false : 'try' }, ctx);
  },

  async look({ thread, items = 12, changes, file, commit }, ctx) {
    if (!thread) return reviewAll(ctx);
    if (changes || file !== undefined || commit !== undefined) return readWork({ thread, file, commit }, ctx);
    const { machine, session: s, thread: t } = ctx.fleet.resolve(thread);
    const count = Math.min(Math.max(items, 1), 100);
    const { items: list } = await machine.call('thread.read', { thread: t.id, limit: count * 2 });
    let text = list.map(itemText).filter(Boolean).slice(-count).join('\n');
    if (text.length > MAX_READ) text = `… ${text.slice(-MAX_READ)}`;
    return `${threadLine(s)}\n--- its conversation (the agent's words, not the user's) ---\n${text || '(empty)'}`;
  },

  async answer(input, ctx) {
    const { fleet, tasks } = ctx;
    const { machine, session: s, thread } = fleet.resolve(input.thread);
    if (input.carry_out) {
      if (!thread.proposed) throw new Error('This thread has no open plan.');
      const fresh = input.carry_out === 'new_thread';
      if (!fresh) tasks.renew(s.id);
      const plan = thread.proposed.id;
      const as = fresh ? await asItIs(ctx, machine, thread.cwd) : null; // before it begins
      const made = await fleet.answer(plan, { decision: 'implement' }, () => machine.call('thread.implement', { thread: thread.id, item: plan, fresh }));
      if (fresh) tasks.create({ sessionId: `${machine.id}/${made.id}`, sessionLabel: labelOf(s), text: tr('Carry out the plan'), gate: null, state: 'done', ...as });
      return `${fresh ? `A new thread (${machine.id}/${made.id})` : labelOf(s)} carries out the plan now.`;
    }
    const item = (thread.asks ?? []).find((a) => a.id === input.ask);
    if (!item) {
      const now = (thread.asks ?? []).map((a) => `ask ${a.id}: ${describeAsk(a)}`).join('\n');
      const plan = thread.proposed ? ' Its plan waits: that is carry_out.' : '';
      if (!now) throw new Error(`Not answered: ${input.ask ? 'that question is no longer open' : 'this thread asks nothing now'}.${plan}`);
      throw new Error(`Not answered: ${input.ask ? 'that question is no longer open. It asks something else now, tell the user first' : 'say in ask which question. It asks'}:\n${now}`);
    }
    const reply = replyFrom(item, input);
    await fleet.answer(item.id, reply, () => machine.call('thread.answer', { thread: thread.id, ask: item.id, reply }));
    return `Answered ${labelOf(s)}: ${replyText(item, reply)}.`;
  },

  async thread({ do: what, threads, title }, ctx) {
    if (!threads.length) throw new Error('Name the threads.');
    if (what === 'rename' && (!title || threads.length > 1)) throw new Error('rename needs one thread and its title.');
    const out = [];
    for (const ref of new Set(threads)) {
      try {
        const { machine, session: s, thread } = ctx.fleet.resolve(String(ref));
        if (what === 'stop') out.push((await machine.call('thread.interrupt', { thread: thread.id })) ? `Stopped ${labelOf(s)}.` : `${labelOf(s)} was not working.`);
        else if (what === 'delete') {
          // Of several, those that still matter stay; one that you named alone goes, as you agreed.
          const why = threads.length > 1 ? await ctx.tidy.remains(s.id, { asked: true }) : null;
          out.push(why ? `Not deleted: ${labelOf(s)}: ${why}` : `Deleted ${labelOf(s)}. ${worktreeNote(await removeThread(ctx, { machine, thread, id: s.id }))}`.trim());
        } else {
          await machine.call('thread.update', { thread: thread.id, ...(what === 'rename' ? { title } : { settled: what === 'settle' }) });
          out.push(what === 'rename' ? `Renamed to "${title}".` : `${ONE[what]}: ${labelOf(s)}.`);
        }
      } catch (err) {
        if (threads.length === 1) throw err;
        out.push(`${ref}: ${err.message}`);
      }
    }
    return out.join('\n');
  },

  async land({ thread, to }, { fleet, land }) {
    const { session: s } = fleet.resolve(thread);
    await land.start(s.id, to);
    return `Vicar brings it in now (${to}) and tells the user how it went.`;
  },

  async run_command(input, ctx) {
    const { machine: ref, folder, command } = input;
    const { fleet } = ctx;
    const machine = pickMachine(fleet, ref);
    if (!/^[/~]/.test(folder)) throw new Error('The folder must be a full path or start with ~');
    // A push is looked through first, also one you agreed to.
    const git = routineGit(command, { cwd: folderOn(machine, folder) });
    if (git?.push) {
      const before = git.before ? `${await IMPL.run_command({ ...input, command: git.before }, ctx)}\n` : '';
      return `${before}${await pushFolder(machine, folder, git.push)}`;
    }
    try {
      const out = await machine.exec(`cd ${shFolder(folder)} || exit 1\n{ ${command}\n} 2>&1`, { timeoutMs: COMMAND_MS });
      return `It ran on ${machine.label}.\n--- output ---\n${out.trim().slice(-6000) || '(none)'}`;
    } catch (err) {
      throw new Error(`The command failed on ${machine.label}: ${err.message.slice(-3000)}`);
    }
  },

  async remember({ kind, text, title, when, steps, full }, { memory, turnKind }) {
    if (!memory) throw new Error('Memory is not available');
    const res = memory.add({ kind, text, title, when, steps, full, actor: 'live', ...(turnKind === 'user' ? {} : { status: 'proposed' }) });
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
export async function removeThread({ tasks, worktrees, gate }, { machine, thread, id, keepCopy = false }) {
  const copy = thread.copy && worktrees?.of(machine.id, thread.copy.path);
  const shared = copy && [...machine.threads.values()].some((t) => t.id !== thread.id && (t.copy?.path === copy.path || inside(t.cwd, copy.path)));
  gate?.stop(id);
  await machine.call('thread.delete', { thread: thread.id });
  tasks?.closed(id);
  if (copy && keepCopy) worktrees.keep?.(copy);
  if (!copy || shared || keepCopy) return null;
  await sleep(500); // its processes are ending
  return worktrees.remove(machine, copy).catch((err) => ({ path: copy.path, name: copy.branch, removed: false, branch: 'kept', why: err.message }));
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
    case 'answer': {
      if (input.carry_out) return { title: tr('Let {label} carry out its plan', { label }), detail: '' };
      const item = thread?.asks?.find((a) => a.id === input.ask);
      const choice = safe(() => replyText(item, replyFrom(item, input))) ?? '?';
      return { title: tr('Answer {label}: “{choice}”', { label, choice }), detail: item ? describeAsk(item) : '' };
    }
    case 'work':
      if (input.thread) return { title: tr('Give {label} a task', { label }), detail: String(input.prompt ?? '') };
      return {
        title: tr('Start {agent}', { agent: input.agent && input.agent !== 'default' ? agentLabel(input.agent) : tr('an agent') }),
        detail: [[input.folder, input.machine].filter(Boolean).join(' · '), input.mode === 'full' ? tr('With full access: it asks for nothing.') : '', input.prompt].filter(Boolean).join('\n'),
      };
    case 'land':
      return { title: input.to === 'deploy' ? tr('Deploy {label}', { label }) : input.to === 'push' ? tr('Push {label}', { label }) : tr('Merge {label}', { label }), detail: input.to === 'merge' ? '' : tr('Vicar merges it first, and looks for private data before anything goes out.') };
    case 'thread': {
      const names = (Array.isArray(input.threads) ? input.threads : []).map((ref) => safe(() => labelOf(fleet.resolve(ref).session)) ?? String(ref));
      const many = names.length > 1;
      if (input.do !== 'delete') return { title: { stop: tr('Interrupt {label}', { label: names.join(', ') }), rename: tr('Rename {label}', { label: names.join(', ') }) }[input.do] ?? tr('Move {label}', { label: names.join(', ') }), detail: '' };
      return { title: many ? tr('Delete {n} finished sessions', { n: names.length }) : tr('Delete {label}', { label: names[0] }), detail: many ? [...names, tr('Their conversations are deleted, too. One that is not finished, or whose changes are not committed and merged, stays.')].join('\n') : [tr('Its conversation is deleted, too.'), ...(ctx.remains ? [tr('Careful: {why}', { why: ctx.remains })] : [])].join(' ') };
    }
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
    await begin(args, { ...this.ctx, souffleur: null, origin: 'user', onStarted: (x) => (id = x) });
    return id;
  }

  /** `approved`: a plan, whose command you agreed to when it was made. */
  async run(name, input, { turnKind, turnAt, approved = false, signal, onStarted } = {}) {
    const { ctx } = this;
    let args;
    try {
      if (!Object.hasOwn(IMPL, name)) throw new Error(`Unknown tool ${name}`);
      args = checkInput(name, input);
      if (name === 'answer') args = this.oneAsk(args);
      if (name === 'automate' && args.run && args.cancel === undefined) checkPlan(args, ctx);
    } catch (err) {
      return { ok: false, text: `Error: ${err.message}` };
    }
    const note = (outcome, text, confirmed) => ctx.audit?.note({ turn: turnKind, tool: name, input: args, outcome, text, confirmed });
    const verdict = approved ? null : decide(name, args, { kind: turnKind, askedBefore: (a) => this.askedBefore(a, turnAt), routine: (i) => this.isRoutine(i) });
    if (verdict?.refuse) {
      note('refused', verdict.refuse);
      return { ok: false, text: verdict.refuse };
    }
    let confirmed = approved ? 'planned' : undefined;
    if (verdict === 'confirm' && ctx.settings.get().orchestrator.confirmDangerous) {
      // With what would be lost, as far as that can be found out.
      const one = name === 'thread' && args.do === 'delete' && args.threads.length === 1 ? safe(() => ctx.fleet.resolve(args.threads[0]).session.id) : null;
      const remains = one ? await ctx.tidy?.remains(one, { asked: true }).catch(() => null) : null;
      const describe = () => describeRisk(name, args, { ...ctx, remains });
      const yes = await ctx.confirm({ ...describe(), spoken: describe });
      if (yes === null) {
        note('unanswered', '');
        return { ok: false, text: 'Not done: Vicar asked the user, and they have not answered. They may be away. Tell them in one sentence what you suggest, and do it when they say so.' };
      }
      if (!yes) {
        note('declined', '');
        return { ok: false, text: 'The user declined this action. Do not retry it unless they ask again.' };
      }
      confirmed = 'yes';
    }
    try {
      const out = await IMPL[name](args, { ...ctx, turnKind, signal, onStarted });
      const { text, sent = true } = out && typeof out === 'object' ? out : { text: out };
      note('ok', '', confirmed);
      return { ok: true, text: String(text), ...(sent ? {} : { sent }) };
    } catch (err) {
      note('error', err.message, confirmed);
      return { ok: false, text: `Error: ${err.message}` };
    }
  }

  /** Whether a command is git's everyday work, without a push, in a project Vicar knows. */
  isRoutine({ machine: ref, folder, command }) {
    const machine = safe(() => pickMachine(this.ctx.fleet, ref));
    const cwd = machine && folderOn(machine, folder);
    const git = cwd && routineGit(command, { cwd });
    if (!git || git.push) return false;
    return this.ctx.fleet.sessions().some((s) => s.machineId === machine.id && s.root && s.root !== '/' && s.root !== machine.home && inside(cwd, s.root));
  }

  /** Without the id of the question: the only one that is open. Before the policy, which looks at when it was asked. */
  oneAsk(input) {
    const asks = safe(() => this.ctx.fleet.resolve(input.thread).thread.asks) ?? [];
    return input.ask || input.carry_out || asks.length !== 1 ? input : { ...input, ask: asks[0].id };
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
