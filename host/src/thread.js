// One conversation with one coding agent: its turns, its items (messages, tool
// calls, plans, questions, subagents), what waits in its queue and its state.
// The agent itself is behind a driver (agents/*.js), which reports here what
// happens in the same words for every kind of agent. Everything that lasts is
// on disk before it counts, so a thread outlives its agent process, this host
// and Vicar.

import { EventEmitter } from 'node:events';
import { answersTo, clean, commandIn, isOwn, runOwn, withOwn } from './commands.js';
import { branchOf, changedFiles, snapshot } from './git.js';
import { runCommand } from './run.js';
import { clip, log, newId } from './util.js';

const MAX_TEXT = 400_000;
const MAX_OUTPUT = 30_000;
const FLUSH_MS = 40; // text is passed on in small bundles
const MAX_QUEUE = 20;
const MAX_RESUMES = 2;
const MAX_RUNS = 5;
const SETUP_MS = 15 * 60_000;
const LIVE_ITEMS = new Set(['running', 'pending']);

export const CONTINUE_TEXT = 'Continue where you left off. Your last turn was cut short because the app that runs you was restarted. Check what is already done before you repeat a step.';
export const LIMIT_TEXT = 'Continue where you left off. Your last turn stopped at the usage limit, which has reset now.';
export const PLAN_PREFIX = 'PLEASE IMPLEMENT THIS PLAN:\n';

/** What may be changed on a thread from outside. */
const EDITABLE = ['title', 'model', 'effort', 'mode', 'plan', 'settled', 'autoContinue', 'fast', 'system', 'systemKey'];

/** How long after its last background subagent an agent may take to go on by itself. */
const SETTLE_MS = 60_000;

export class Thread extends EventEmitter {
  /**
   * @param {object} o
   * @param {object} o.meta     what thread.json holds
   * @param {import('./store.js').Store} o.store
   * @param {(thread: Thread) => object} o.driver  makes the agent's driver
   * @param {(record: object) => void} [o.usage]   notes what a turn used
   * @param {(thread: Thread) => Promise<object[]>} [o.offers]  the agent's "/" commands while it does not run
   * @param {(thread: Thread) => Promise<object[]>} [o.models]  the models of its agent
   */
  constructor({ meta, store, driver, usage = () => {}, offers = async () => [], models = async () => [] }) {
    super();
    this.meta = { mode: 'auto', plan: false, queue: [], model: '', effort: '', titleBy: 'prompt', ...meta };
    this.store = store;
    this.makeDriver = driver;
    this.noteUsage = usage;
    this.offers = offers;
    this.models = models;
    this.driver = null;
    this.turn = null;
    this.asks = new Map(); // item id -> resolve
    this.deltas = new Map(); // item id -> { field, text }
    this.commands = []; // what its running agent offers (commands.js)
    this.runs = new Map(); // item id -> { stop }: commands of the project (run.js)
    this.left = new Set(); // ids of commands that ran on when their turn ended
    this.reactsUntil = 0; // something in the background just ended: the agent may take it up
    this.settleMs = SETTLE_MS;
    this.wasOpen = Boolean(this.meta.turnOpen || this.meta.tasks?.length);
    if (this.wasOpen || this.meta.runs?.length) this.closeStale();
  }

  get id() {
    return this.meta.id;
  }

  get items() {
    return (this.loaded ??= this.store.loadItems(this.id));
  }

  /** Nobody looks at it and nothing runs: its conversation need not stay in memory. */
  unload() {
    if (!this.turn && !this.asks.size && !this.driver && !this.runs.size) this.loaded = null;
  }

  // --- what others see --------------------------------------------------------

  get status() {
    if (this.asks.size) return 'waiting';
    return this.turn ? 'working' : 'idle';
  }

  summary() {
    const { turnOpen, resumes, system, tasks, owed, setup, ...meta } = this.meta;
    const open = [...this.asks.keys()].map((id) => this.items.get(id)).filter(Boolean);
    return {
      ...meta,
      proposed: meta.proposed?.asked ? null : (meta.proposed ?? null),
      answers: meta.proposed?.asked ? meta.proposed.id : null, // the plan its agent is just answering you about
      status: this.status,
      unread: this.status === 'idle' && (meta.doneAt ?? 0) > (meta.seenAt ?? 0),
      asks: open,
      agents: this.runningAgents().map((i) => ({ id: i.id, title: i.title, kind: i.kind, last: i.last, startedAt: i.at })),
      turnAt: this.turn?.at ?? null,
      turnTasks: tasks ?? [],
      running: Boolean(this.driver),
      background: this.worksOn(),
    };
  }

  /**
   * Whether ending the agent's process would end more than a process at rest:
   * a command or subagent in the background, or what the agent makes of one
   * that ended a moment ago.
   */
  worksOn() {
    if (!this.driver) return false;
    if (this.driver.background || this.left.size || this.meta.owed || this.reactsUntil > Date.now()) return true;
    return [...this.items.values()].some((i) => i.status === 'running' && !i.action && (i.background || i.type === 'subagent'));
  }

  runningAgents() {
    return this.loaded || this.driver ? [...this.items.values()].filter((i) => i.type === 'subagent' && i.status === 'running') : [];
  }

  /** The last `limit` items on one level (`parent`: inside that subagent), oldest first. */
  read({ parent = null, limit = 200, before = null } = {}) {
    const level = [...this.items.values()].filter((i) => (i.parent ?? null) === parent);
    const end = before ? Math.max(0, level.findIndex((i) => i.id === before)) : level.length;
    const start = Math.max(0, end - Math.min(Math.max(limit, 1), 1000));
    return { items: level.slice(start, end), more: start > 0 };
  }

  changed() {
    this.meta.updated = Date.now();
    this.store.saveMeta(this.meta);
    this.emit('summary');
  }

  // --- items ------------------------------------------------------------------

  /** Add an item, or change the one with this id. */
  item(patch) {
    this.flushDelta(patch.id);
    const old = this.items.get(patch.id);
    const item = { ...(old ?? { at: Date.now(), turn: this.turn?.id ?? null }), ...patch };
    if (typeof item.text === 'string') item.text = clip(item.text, MAX_TEXT);
    if (typeof item.output === 'string') item.output = clip(item.output, MAX_OUTPUT);
    if (old && LIVE_ITEMS.has(old.status) && !LIVE_ITEMS.has(item.status)) item.ms ??= Date.now() - old.at;
    for (const k of Object.keys(item)) if (item[k] === undefined) delete item[k];
    this.items.set(item.id, item);
    if (!LIVE_ITEMS.has(item.status) && 'status' in patch) {
      const ranOn = this.left.delete(item.id) || (item.background && LIVE_ITEMS.has(old?.status));
      if (ranOn && !this.turn) this.reactsUntil = Date.now() + this.settleMs;
    }
    if (!item.streaming) this.store.append(this.id, [item]);
    this.emit('items', [item]);
    if (item.type === 'plan' && item.state !== 'open' && this.meta.proposed?.id === item.id) this.meta.proposed = null;
    if (item.type === 'subagent' && old?.status !== item.status) {
      this.changed();
      this.settleLater();
    }
    return item;
  }

  /** More text for an item that is being written. */
  delta(id, field, text) {
    if (!text || !this.items.has(id)) return;
    const d = this.deltas.get(id);
    if (d && d.field !== field) this.flushDelta(id);
    const now = this.deltas.get(id);
    if (now) now.text += text;
    else this.deltas.set(id, { field, text });
    this.flushTimer ??= setTimeout(() => {
      this.flushTimer = null;
      for (const key of [...this.deltas.keys()]) this.flushDelta(key);
    }, FLUSH_MS);
  }

  flushDelta(id) {
    const d = this.deltas.get(id);
    if (!d) return;
    this.deltas.delete(id);
    const item = this.items.get(id);
    if (!item) return;
    const max = d.field === 'output' ? MAX_OUTPUT : MAX_TEXT;
    const have = item[d.field] ?? '';
    if (have.length >= max) return;
    item[d.field] = have + d.text;
    this.emit('delta', { id, field: d.field, text: d.text });
  }

  notice(text, { level = 'info', ...more } = {}) {
    return this.item({ id: newId('n_'), type: 'notice', level, text, ...more });
  }

  // --- turns ------------------------------------------------------------------

  /**
   * Something for the agent. While it works, it waits in the queue, or goes
   * into the running turn (`steer`) where the agent can take that.
   * @returns {{ queued?: string, turn?: string, steered?: boolean }}
   */
  async send(msg, { steer = false } = {}) {
    const text = String(msg.text ?? '');
    if (!text.trim()) throw new Error('Empty message');
    const m = { id: newId('u_'), text, at: Date.now(), ...pick(msg, ['source', 'files', 'show', 'implements', 'taskId']) };
    if (this.meta.settled) this.meta.settled = false;
    // Agents run a command only as the start of a turn; inside of one it would be mere text.
    if (steer && this.turn && (await this.isCommand(text))) steer = false;
    if (this.turn && steer && this.driver?.steer && !this.asks.size) {
      const { turn } = this;
      try {
        await this.driver.steer(m);
        if (m.taskId) turn.tasks.push(m.taskId);
        this.planAnswered(m);
        this.item({ type: 'user', steered: true, ...m, turn: turn.id });
        this.changed();
        return { steered: true };
      } catch (err) {
        // Its turn was just starting or ending: the message is the next one then.
        log.info(`${this.id}: ${err.message}`);
      }
    }
    if (this.turn || this.limited()) {
      if (this.meta.queue.length >= MAX_QUEUE) throw new Error('Too many messages are waiting already');
      this.meta.queue.push(m);
      this.changed();
      this.wakeAtLimit();
      return { queued: m.id };
    }
    return { turn: this.begin(m) };
  }

  limited() {
    return (this.meta.limitedUntil ?? 0) > Date.now();
  }

  /** After the reset of a usage limit the queue goes on by itself. */
  wakeAtLimit() {
    clearTimeout(this.limitTimer);
    if (!this.limited()) return;
    this.limitTimer = setTimeout(() => {
      this.meta.limitedUntil = null;
      this.changed();
      this.drain();
    }, Math.min(this.meta.limitedUntil - Date.now() + 5000, 2 ** 31 - 1));
    this.limitTimer.unref?.();
  }

  openTurn(m = {}) {
    // Tasks that wait for a subagent in the background go on in this turn.
    const tasks = [...(this.meta.tasks ?? []), ...(m.taskId ? [m.taskId] : [])];
    this.reactsUntil = 0;
    this.turn = { id: newId('r_', 8), at: Date.now(), source: m.source ?? null, tasks, sent: false };
    Object.assign(this.meta, { turnOpen: true, error: null, lastTurnAt: this.turn.at, tasks });
    return this.turn;
  }

  /** `written`: when, if it waited in the queue. */
  begin(m, { written = m.at } = {}) {
    this.planAnswered({ ...m, at: written });
    const turn = this.openTurn(m);
    this.item({ type: 'user', ...m });
    if (this.meta.titleBy === 'prompt' && !this.meta.title) {
      this.meta.title = titleFrom(m.show ?? m.text);
      this.emit('untitled', m.show ?? m.text);
    }
    this.changed();
    this.launch(turn, m).catch((err) => this.turn === turn && this.turnEnded({ state: 'error', error: err.message, code: err.code }));
    return turn.id;
  }

  async launch(turn, m) {
    m = await this.ownCommand(m);
    if (this.turn !== turn) return;
    if (!m) return void this.turnEnded({ state: 'done' });
    const failed = this.meta.setup?.length ? await this.setUp(turn) : '';
    if (this.turn !== turn) return;
    turn.before = this.meta.via ? null : await snapshot(this.meta.cwd);
    if (this.turn !== turn) return; // stopped meanwhile
    this.driver ??= this.makeDriver(this);
    turn.sent = true;
    await this.driver.send(failed ? { ...m, text: m.text + failed } : m);
  }

  // --- "/" commands ---------------------------------------------------------------

  setCommands(list) {
    this.commands = clean(list);
    this.emit('commands', this.commands);
  }

  /** Everything "/" offers here. An agent with a job of Vicar's own gets its messages as they are. */
  async listCommands() {
    if (this.meta.toolkit) return [];
    return withOwn(this.driver && this.commands.length ? this.commands : await this.offers(this));
  }

  async isCommand(text) {
    const c = commandIn(text);
    return Boolean(c) && (await this.listCommands()).some((x) => answersTo(x, c.name));
  }

  /** Carries it out if it is one of Vicar's own; gives what is left for the agent. */
  async ownCommand(m) {
    const c = commandIn(m.text);
    if (!c || !isOwn(c.name)) return m;
    const known = (await this.listCommands()).find((x) => answersTo(x, c.name));
    return known?.own ? runOwn(this, c, m, () => this.models(this)) : m;
  }

  /** The agent starts over with nothing in its context. What was said stays to be read. */
  cleared() {
    Object.assign(this.meta, { context: null, cache: null, todos: null });
    this.item({ id: newId('n_'), type: 'compaction', cleared: true });
    this.changed();
  }

  // --- commands of the project --------------------------------------------------

  /**
   * Run one next to the agent: { name, command, dir, url? }. Its output is a
   * step of its own in the conversation. Gives { id, done }.
   */
  startRun({ name, command, dir, url }, { turn = null } = {}) {
    if (this.runs.size >= MAX_RUNS) throw new Error('Too many commands are running in this thread already');
    const id = newId('x_');
    let output = '';
    this.item({ id, type: 'tool', kind: 'command', action: true, title: name, detail: command, url, status: 'running', output: '', turn });
    const run = runCommand({ command, dir: dir ?? this.meta.cwd, via: this.meta.via }, (text) => {
      if (!this.runs.has(id)) return;
      output = (output + text).slice(-MAX_OUTPUT);
      this.delta(id, 'output', text);
    });
    this.runs.set(id, run);
    this.noteRuns();
    const done = run.done.then(({ code }) => {
      if (!this.runs.delete(id)) return { code, output, stopped: true };
      // While it ran the first part of a long output was shown; what counts is its end.
      this.item({ id, status: run.stopped ? 'stopped' : code === 0 ? 'done' : 'error', code, output });
      this.noteRuns();
      return { code, output, stopped: Boolean(run.stopped) };
    });
    return { id, done };
  }

  noteRuns() {
    this.meta.runs = [...this.runs.keys()].map((id) => this.items.get(id)).map(({ id, title, url, at }) => ({ id, title, url, at }));
    this.changed();
  }

  stopRun(id) {
    const run = this.runs.get(id);
    if (!run) return false;
    run.stopped = true;
    run.stop();
    return true;
  }

  /** What a new copy of the project needs before the agent starts. Gives what the agent has to know of a failure. */
  async setUp(turn) {
    for (const s of this.meta.setup) {
      const { id, done } = this.startRun(s, { turn: turn.id });
      turn.run = id;
      const timer = setTimeout(() => this.stopRun(id), SETUP_MS);
      const { code, output, stopped } = await done;
      clearTimeout(timer);
      turn.run = null;
      if (this.turn !== turn) return ''; // you stopped it: the next message sets it up anew
      if (code === 0 && !stopped) continue;
      this.meta.setup = null;
      return `\n\n[Vicar ran the project's setup in this copy before you started, and it ${stopped ? 'was stopped' : `failed with exit code ${code}`}: ${s.command}\nThe end of its output:\n${output.slice(-2000)}]`;
    }
    this.meta.setup = null;
    this.changed();
    return '';
  }

  /** The agent started working without a message of yours, e.g. when a background task ended. */
  turnStarted() {
    if (this.turn) return;
    const turn = this.openTurn();
    turn.sent = true;
    if (!this.meta.via) snapshot(this.meta.cwd).then((s) => (turn.before = s), () => {});
    this.changed();
  }

  /** @param {{ state: 'done'|'interrupted'|'error', error?: string, code?: string, until?: number }} end */
  async turnEnded({ state = 'done', error = null, code = null, until = null } = {}) {
    const { turn } = this;
    if (!turn) return;
    this.turn = null;
    if (turn.run) this.stopRun(turn.run);
    // Not every agent says that a command goes on without it: one that has not ended does.
    const ranOn = this.driver ? [...this.items.values()].filter((i) => i.type === 'tool' && i.kind === 'command' && !i.action && i.status === 'running').map((i) => i.id) : [];
    this.closeItems(state === 'done' ? 'done' : 'stopped');
    for (const id of ranOn) this.left.add(id);
    for (const id of [...this.asks.keys()]) this.withdraw(id);
    const now = Date.now();
    // With subagents still at work in the background the answer is only an
    // interim one: the agent goes on by itself when they are done.
    const more = state === 'done' && Boolean(this.driver) && this.runningAgents().length > 0;
    if (!more) this.meta.tasks = [];
    this.meta.owed = more; // its real end is still to be told
    const asked = more ? null : this.planAgain();
    const plan = asked ?? this.items.get(turn.plan);
    Object.assign(this.meta, { turnOpen: false, doneAt: now, lastState: state, error: state === 'error' ? (error ?? 'The agent stopped with an error') : null });
    if (state === 'done') this.meta.resumes = 0;
    if (state === 'error') this.notice(this.meta.error, { level: 'error', code, turn: turn.id });
    if (code === 'limit') {
      this.meta.limitedUntil = until > now ? until : now + 15 * 60_000;
      if (this.meta.autoContinue && !this.meta.queue.some((q) => q.source === 'limit')) this.meta.queue.unshift({ id: newId('u_'), text: LIMIT_TEXT, source: 'limit', at: now });
      this.wakeAtLimit();
    }
    this.item({ id: `${turn.id}-end`, type: 'turn', turn: turn.id, state, ms: now - turn.at });
    this.changed();
    this.emit('ended', { state, turn: turn.id, source: turn.source, tasks: more ? [] : turn.tasks, error: this.meta.error, code, more, ...(plan?.state === 'open' ? { plan: { id: plan.id, text: plan.text, ...(asked ? { asked: true } : {}) } } : {}) });
    this.noteChanges(turn).catch((err) => log.debug(`${this.id}: ${err.message}`));
    // Stopped by you or by an error: what waits stays until you send it or a turn ends well.
    if (state === 'done') this.drain();
  }

  async noteChanges(turn) {
    if (!turn.before) return;
    const [after, branch] = [await snapshot(this.meta.cwd), await branchOf(this.meta.cwd)];
    if (branch !== (this.meta.branch ?? null)) {
      this.meta.branch = branch;
      this.changed();
    }
    if (!after || after.tree === turn.before.tree || after.root !== turn.before.root) return;
    const files = await changedFiles(after.root, turn.before.tree, after.tree);
    if (files.length) this.item({ id: `${turn.id}-files`, type: 'changes', turn: turn.id, root: after.root, from: turn.before.tree, to: after.tree, files: files.slice(0, 500), count: files.length });
  }

  /** The next message from the queue, if the agent is free. Gives its turn. */
  drain({ id = null } = {}) {
    if (this.turn || (this.limited() && !id)) return false;
    const at = id ? this.meta.queue.findIndex((q) => q.id === id) : 0;
    const [m] = at < 0 ? [] : this.meta.queue.splice(at, 1);
    if (!m) return false;
    if (id) this.meta.limitedUntil = null;
    return this.begin({ ...m, at: Date.now() }, { written: m.at });
  }

  /** Send a waiting message now: into the running turn, or as the next one. */
  async sendQueued(id) {
    if (!this.turn) return this.drain({ id });
    const m = this.meta.queue.find((q) => q.id === id);
    if (!m) return false;
    if (!this.driver?.steer) throw new Error('This agent takes a message only between its turns');
    if (await this.isCommand(m.text)) throw new Error('A command runs between two turns. It is sent when the agent is done.');
    if (!this.turn || !this.meta.queue.includes(m)) return this.drain({ id });
    this.meta.queue = this.meta.queue.filter((q) => q !== m);
    await this.send(m, { steer: true });
    this.changed();
    return true;
  }

  unqueue(id) {
    const before = this.meta.queue.length;
    this.meta.queue = this.meta.queue.filter((q) => q.id !== id);
    if (this.meta.queue.length === before) return false;
    this.changed();
    return true;
  }

  async interrupt() {
    if (!this.turn) return false;
    const { turn } = this;
    for (const id of [...this.asks.keys()]) this.withdraw(id);
    if (this.driver && turn.sent) await this.driver.interrupt().catch((err) => log.warn(`${this.id}: stopping failed: ${err.message}`));
    else await this.turnEnded({ state: 'interrupted' });
    // An agent that does not answer to that is ended; its session goes on with the next message.
    setTimeout(() => {
      if (this.turn !== turn) return;
      this.closeDriver();
      this.turnEnded({ state: 'interrupted' });
    }, 8000).unref?.();
    return true;
  }

  // --- plans ------------------------------------------------------------------

  /** The agent's proposed plan. It stops there; you decide in the thread. */
  proposePlan(text, more = {}) {
    for (const i of this.items.values()) if (i.type === 'plan' && i.state === 'open') this.item({ id: i.id, state: 'replaced' });
    const plan = this.item({ id: newId('p_'), type: 'plan', text, state: 'open', ...more });
    this.meta.proposed = { id: plan.id, at: Date.now() };
    if (this.turn) this.turn.plan = plan.id;
    this.changed();
    return plan;
  }

  /**
   * Something you wrote after its plan is your answer to it: it no longer waits.
   * While the thread only plans it is no go-ahead, but a question or a wish:
   * the plan waits again after that turn, unless a new one replaced it.
   */
  planAnswered({ at, source }) {
    const { proposed, plan } = this.meta;
    if (proposed && at > proposed.at && !['restart', 'limit'].includes(source)) this.meta.proposed = plan ? { ...proposed, asked: true } : null;
  }

  /** The answer about its plan is there: the plan waits again. Gives it, or null when you asked nothing. */
  planAgain() {
    const { proposed } = this.meta;
    if (!proposed?.asked) return null;
    this.meta.proposed = { id: proposed.id, at: proposed.at };
    return this.items.get(proposed.id) ?? null;
  }

  planText(id) {
    const plan = this.items.get(id);
    if (plan?.type !== 'plan') throw new Error('That plan is gone');
    if (plan.state !== 'open') throw new Error('That plan is no longer open');
    return plan;
  }

  async implement(id, taskId) {
    const plan = this.planText(id);
    this.update({ plan: false });
    this.item({ id, state: 'implemented' }); // at once: a second tap must not start it again
    try {
      return await this.send({ text: PLAN_PREFIX + plan.text, implements: id, taskId });
    } catch (err) {
      this.item({ id, state: 'open' });
      this.meta.proposed = { id, at: Date.now() };
      this.changed();
      throw err;
    }
  }

  // --- questions and approvals --------------------------------------------------

  /** Ask you something; resolves with your answer, or null when it was taken back. */
  ask(item, signal = null) {
    const id = item.id ?? newId('q_');
    this.item({ type: 'ask', state: 'open', ...item, id });
    return new Promise((resolve) => {
      this.asks.set(id, resolve);
      if (signal?.aborted) this.withdraw(id);
      else signal?.addEventListener('abort', () => this.withdraw(id), { once: true });
      this.changed();
      if (this.asks.has(id)) this.emit('ask', this.items.get(id));
    });
  }

  /**
   * @param {object} reply  approval: { decision: 'allow'|'always'|'deny', message? }
   *                        question: { answers: { [question]: string | string[] } }
   */
  answer(id, reply) {
    const resolve = this.asks.get(id);
    if (!resolve) throw Object.assign(new Error('This question is no longer open'), { code: 'gone' });
    const item = this.items.get(id);
    const clean = item.kind === 'approval' ? checkDecision(item, reply) : checkAnswers(item, reply);
    this.asks.delete(id);
    this.item({ id, state: 'answered', reply: clean });
    this.changed();
    resolve(clean);
  }

  withdraw(id) {
    const resolve = this.asks.get(id);
    if (!resolve) return;
    this.asks.delete(id);
    this.item({ id, state: 'withdrawn' });
    this.changed();
    resolve(null);
  }

  // --- what the driver tells ------------------------------------------------------

  session(id) {
    if (!id || this.meta.session === id) return;
    this.meta.session = id;
    this.changed();
  }

  context(used, max) {
    if (!used || (this.meta.context?.used === used && this.meta.context?.max === max)) return;
    this.meta.context = { used, max: max || this.meta.context?.max || null };
    this.emit('summary');
  }

  used(record) {
    const u = (this.meta.usage ??= { tokens: 0, cost: 0 });
    u.tokens += (record.input ?? 0) + (record.output ?? 0) + (record.cacheRead ?? 0) + (record.cacheWrite ?? 0);
    u.cost += record.cost ?? 0;
    this.noteUsage({ at: Date.now(), thread: this.id, agent: this.meta.agent, cwd: this.meta.cwd, ...record });
  }

  /** Until when the provider keeps this conversation in its prompt cache. */
  cachedFor(ms) {
    this.meta.cache = { until: Date.now() + ms };
  }

  titled(title) {
    if (this.meta.titleBy === 'user' || !title?.trim()) return;
    Object.assign(this.meta, { title: title.trim().slice(0, 80), titleBy: 'agent' });
    this.changed();
  }

  todos(list) {
    this.meta.todos = list.length ? { done: list.filter((t) => t.status === 'done').length, total: list.length, now: list.find((t) => t.status === 'running')?.text ?? null } : null;
    this.item({ id: `${this.turn?.id ?? 'r'}-todos`, type: 'todos', list });
    this.changed();
  }

  /** The agent's process is gone. */
  exited(error = null) {
    this.driver = null;
    this.left.clear();
    this.closeItems('stopped');
    if (this.turn) this.turnEnded(error ? { state: 'error', error } : { state: 'interrupted' });
    else this.release();
    this.emit('summary');
  }

  /** Its subagents are done, and it says nothing about it: then that was the end. */
  settleLater() {
    clearTimeout(this.settleTimer);
    if (this.turn || !this.meta.owed || this.runningAgents().length) return;
    this.settleTimer = setTimeout(() => this.runningAgents().length || this.release(), this.settleMs);
    this.settleTimer.unref?.();
  }

  /** The agent will not go on by itself any more: what waited for that is over. */
  release() {
    const { tasks = [], owed } = this.meta;
    if (this.turn || !(owed || tasks.length)) return;
    clearTimeout(this.settleTimer);
    Object.assign(this.meta, { tasks: [], owed: false, ...(owed ? { doneAt: Date.now() } : {}) });
    const plan = this.planAgain();
    this.changed();
    this.emit('ended', { state: 'done', turn: null, source: null, tasks, error: null, code: null, more: false, ...(plan ? { plan: { id: plan.id, text: plan.text, asked: true } } : {}) });
  }

  // --- changes from outside ---------------------------------------------------------

  update(patch) {
    const p = pick(patch, EDITABLE);
    if (typeof p.title === 'string') Object.assign(p, { title: p.title.trim().slice(0, 80), titleBy: 'user' });
    if (p.title === '') throw new Error('A thread needs a title');
    Object.assign(this.meta, p);
    this.changed();
    // Its instructions are given when it starts: the next message starts it anew.
    if ('system' in p && !this.turn) this.closeDriver();
    const live = pick(p, ['model', 'effort', 'mode', 'plan', 'fast']);
    if (Object.keys(live).length) Promise.resolve(this.driver?.configure?.(live)).catch((err) => this.notice(err.message, { level: 'warn' }));
  }

  seen() {
    if ((this.meta.doneAt ?? 0) <= (this.meta.seenAt ?? 0)) return;
    this.meta.seenAt = Date.now();
    this.changed();
  }

  closeDriver() {
    const { driver } = this;
    this.driver = null;
    this.left.clear();
    driver?.close();
    this.closeItems('stopped');
    this.release();
  }

  /** End everything; the conversation stays on disk. */
  stop() {
    clearTimeout(this.limitTimer);
    clearTimeout(this.flushTimer);
    clearTimeout(this.settleTimer);
    this.meta.owed = false; // ended with it, not by itself
    const runs = [...this.runs];
    this.runs.clear();
    for (const [, run] of runs) run.stop();
    this.meta.runs = [];
    this.closeDriver();
  }

  /** Items that were being written or ran when it ended. */
  closeItems(status) {
    for (const i of this.items.values()) {
      const background = i.action ? this.runs.has(i.id) : i.background && this.driver;
      if (i.streaming || (LIVE_ITEMS.has(i.status) && !background)) this.item({ id: i.id, streaming: undefined, ...(LIVE_ITEMS.has(i.status) ? { status } : {}) });
    }
  }

  // --- after a restart of the host ----------------------------------------------------

  closeStale() {
    this.meta.turnOpen = false;
    this.meta.runs = [];
    this.closeItems('stopped');
    for (const i of this.items.values()) if (i.type === 'ask' && i.state === 'open') this.item({ id: i.id, state: 'withdrawn' });
    this.store.saveMeta(this.meta);
  }

  /** A turn the restart cut off goes on, unless that is what keeps failing. */
  resume() {
    if (this.wasOpen && this.meta.session) {
      this.meta.resumes = (this.meta.resumes ?? 0) + 1;
      if (this.meta.resumes <= MAX_RESUMES) return void this.begin({ id: newId('u_'), text: CONTINUE_TEXT, source: 'restart', at: Date.now() });
      this.notice('This turn was cut off by several restarts in a row. Send a message to go on.', { level: 'warn' });
    }
    if (this.wasOpen) {
      Object.assign(this.meta, { tasks: [], lastState: 'interrupted' });
      this.planAgain();
      this.changed();
    }
    this.wakeAtLimit();
  }
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

/** The first line of a prompt, short enough for the list. */
export function titleFrom(text) {
  const line = String(text ?? '').replace(/^\s*(?:[/$@][\w:.-]+\s+)?/, '').split('\n').find((l) => l.trim())?.replace(/^[#>*\-\s]+/, '').trim() ?? '';
  return line.length > 60 ? `${line.slice(0, 58).replace(/\s+\S*$/, '')} …` : line || 'New thread';
}

function checkDecision(item, reply) {
  const decision = reply?.decision;
  if (!['allow', 'always', 'deny'].includes(decision) || (decision === 'always' && !item.always)) throw new Error('Allow or deny?');
  const message = String(reply.message ?? '').trim().slice(0, 10000);
  return { decision, ...(message ? { message } : {}) };
}

function checkAnswers(item, reply) {
  const answers = {};
  for (const q of item.questions ?? []) {
    const a = reply?.answers?.[q.question];
    const list = (Array.isArray(a) ? a : [a]).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 10000));
    if (!list.length) throw new Error(`An answer is missing: ${q.question}`);
    answers[q.question] = q.multi ? list : list[0];
  }
  return { answers };
}
