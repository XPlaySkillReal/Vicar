// Ultra: carries jobs through to a checked result by itself. The orchestrator
// agent thinks (it takes a request apart, answers agents, judges the outcome);
// what may happen, when something counts as done and how often it is tried
// again is decided here, by code.
//
// Every minute, and whenever something happens, it compares what the jobs say
// with what the threads really do (look). Events only make it look sooner, so
// nothing depends on having seen one: a restart, a usage limit or switching
// Ultra off in the middle loses nothing. Looking costs no model call.
//
//   waiting -> working -> checking -> passed        an item
//                ^___________|  what the check found goes back to its agent
//                             \-> gave_up  after MAX_ROUNDS rounds and one last
//                                          attempt: it rests, unmerged, until
//                                          you say so (pickUp)
//
// Nobody free to review is no round and no question: the item rests as
// "checking" with `awaits` and is checked once a usage limit has reset or a
// reviewer is signed in.
//
// What was checked it merges and pushes by itself. Before that it looks for
// private data and for commits nobody checked (fleet/autopush.js): then you
// decide, or nothing goes out at all. Last, it deploys it (deploy.js).
//
// A decision that is yours becomes a "need" of the job (jobs.js) and waits
// for as long as it takes; whatever does not depend on it goes on.

import { EventEmitter } from 'node:events';
import { chainOf, criteriaOf, describeState, isDeploying, leftOut, line, publicJob, stateOf, tipsOf } from './jobs.js';
import { askedOfYou, judge, pathsOf, reallyInside } from './approvals.js';
import { snapshot } from './verify.js';
import { Tidy } from './tidy.js';
import { Deployer, isHeld } from './deploy.js';
import { RETRIES, Scope } from './scope.js';
import { preparePush, pushPrepared, pushTarget } from '../fleet/autopush.js';
import { quoted } from './prompt.js';
import { aboutDeploy, noToDeploying, wantsDeploy } from './words.js';
import { describeAsk } from '../fleet/asks.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';
import { zonedNow } from '../../web/js/clock.js';

const log = logger('ultra');
const TIMES = {
  tick: 60_000,
  soon: 400,
  stall: 5 * 60_000, // no new step
  command: 15 * 60_000, // no new step while a command runs
  silence: 10 * 60_000, // after you wrote in a thread
  settle: 30_000, // after a turn, until the host has noted what it changed
  retry: 2 * 60_000, // after an error, then twice that
  course: 10 * 60_000, // of work, then the orchestrator looks whether it is on the right way
  again: 20 * 60_000, // and again after that
  tidy: 10 * 60_000, // between two looks for finished sessions
  patience: 30 * 60_000, // for the orchestrator to look at something, then it goes on without it
};
const AT_ONCE = 3;
const MAX_ROUNDS = 3; // that defects go back; after them one last attempt with another way, then it rests
const MAX_RETRIES = 2;
const MAX_WAKES = 3;
const FULL = 90; // percent of a usage limit after which nothing new starts

const RULES = `Rules for this work:
- Stay in this folder. Change only what the task needs.
- Commit your work on the branch you are on, with clear messages. Do not switch branches.
- Do not push and do not merge into other branches: that happens without you once your work is checked, so do not ask for it either.
- Do not publish, deploy, delete data, change systems outside of this folder or send messages to anybody. If the task seems to need that, say so in your answer.
- What you commit may become public: no credentials, no addresses, names or paths of this computer, also not in commit messages and examples.
- Do not weaken, skip or delete tests to make them pass.
- Run the project's tests before you say that you are done.
- Say plainly in your answer what is not done or uncertain.`;

const listed = (evidence) => quoted((evidence?.findings ?? []).map((f, i) => `${i + 1}. ${f.text}`).join('\n'));

export class Supervisor extends EventEmitter {
  /**
   * @param {object} o
   * @param {(session: string) => boolean} [o.watched]  whether you have that thread open right now
   * @param {(session: object, item: object) => void} [o.tell]  an ask that is yours after all
   */
  constructor({ settings, fleet, jobs, tasks, runner, verifier, worktrees, actions, usage = null, audit = null, watched = () => false, tell = () => {}, planned, wanted, times = {} }) {
    super();
    Object.assign(this, { settings, fleet, jobs, tasks, runner, verifier, worktrees, actions, usage, audit, watched, tell });
    this.times = { ...TIMES, ...times };
    this.orchestrator = null; // set by app.js
    this.seen = new Map(); // thread -> { sig, at, wakes }: its last sign of life
    this.checks = new Map(); // "job item" -> AbortController of a check that runs
    this.flying = new Set(); // wakes that wait in the orchestrator's queue
    this.starting = new Set(); // items whose thread is being made
    this.handing = new Set(); // items whose next turn is being given to an agent right now
    this.answering = new Set(); // asks that are being answered
    this.deciding = new Set(); // jobs with a decision of yours being carried out: nothing else happens to them
    this.finishing = new Set();
    this.active = false;
    this.scope = new Scope(this);
    this.tidy = new Tidy({ ultra: this, planned, wanted, wait: times.tidyWait });
    this.deployer = new Deployer({ ultra: this, times });
    jobs.on('change', () => this.emit('change'));
  }

  get enabled() {
    return this.settings.get().orchestrator?.ultra === true;
  }

  begin() {
    this.active = true;
    this.switched();
    this.settings.onChange?.((_v, patch) => patch.orchestrator?.ultra !== undefined && this.switched());
    this.fleet.on('machine-online', () => this.soon());
    this.fleet.on('gone', () => this.soon());
    this.timer = setInterval(() => this.look(), this.times.tick);
    this.timer.unref?.();
    this.tidyTimer = setInterval(() => this.tidyUp(), this.times.tidy);
    this.tidyTimer.unref?.();
  }

  stop() {
    this.active = false;
    clearInterval(this.timer);
    clearInterval(this.tidyTimer);
    clearTimeout(this.soonTimer);
    this.deployer.stop();
    for (const c of this.checks.values()) c.abort();
  }

  /** You flipped the switch. */
  switched() {
    if (this.enabled && !this.jobs.since) {
      this.jobs.since = Date.now();
      this.jobs.save();
    } else if (!this.enabled && this.jobs.since) {
      this.jobs.since = null;
      this.jobs.asked = []; // what you ask for when it is on again counts
      this.jobs.save();
      for (const c of this.checks.values()) c.abort();
    }
    this.tidyUp();
    this.emit('change');
    // What it kept from you is yours again.
    if (!this.enabled) for (const { session, item, role } of this.fleet.asks()) if (!role && this.jobs.ofThread(session.id)) this.tell(session, item);
    this.soon();
  }

  soon() {
    if (!this.active || this.soonTimer) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      this.look();
    }, this.times.soon);
    this.soonTimer.unref?.();
  }

  /** Compare and act. One at a time; asked for meanwhile, once more after it. */
  look() {
    // A deployment that began is followed to its end, also when Ultra is switched off meanwhile.
    if (!this.active || !(this.enabled || this.deployer.busy())) return Promise.resolve();
    if (this.looking) return ((this.again = true), this.looking);
    this.looking = (async () => {
      do {
        this.again = false;
        for (const job of this.jobs.open()) if (isDeploying(job)) await this.deployer.go(job).catch((err) => log.warn(`${job.title}: ${err.message}`));
        if (!this.enabled) break;
        this.verifier.sweep();
        for (const a of this.fleet.asks()) if (!a.role && a.item.kind === 'approval' && this.keeps(a.session, a.item)) await this.allow(a.session, a.item);
        for (const job of this.jobs.open()) await this.step(job).catch((err) => log.warn(`${job.title}: ${err.message}`));
        await this.adopt().catch((err) => log.warn(err.message));
        this.deliver();
      } while (this.again && this.active && this.enabled);
    })().finally(() => (this.looking = null));
    return this.looking;
  }

  /** Finished sessions go after a while; what went is said. */
  tidyUp() {
    if (!this.active) return Promise.resolve();
    this.tidying ??= this.tidy
      .run()
      .then((gone) => {
        if (gone.length) this.emit('progress', { text: tr('Tidied up: {n} finished sessions deleted that nothing had happened in for a while ({titles}).', { n: gone.length, titles: gone.map((t) => line(t, 60)).join(', ') }) });
      })
      .catch((err) => log.warn(err.message))
      .finally(() => (this.tidying = null));
    return this.tidying;
  }

  /** How it goes, for you, without a question in it. `spoken`: worth hearing. */
  progress(text, { spoken = false } = {}) {
    this.emit('progress', { text, spoken });
  }

  // --- a job ------------------------------------------------------------------------

  async step(job) {
    if (isDeploying(job)) return; // looked at already
    // Once it is merged its items are done: what went live or is about to is that merge, nothing newer.
    for (const item of job.merged ? [] : [...job.items]) {
      if (!this.enabled || job.over || this.deciding.has(job)) return;
      await this.stepItem(job, item).catch((err) => log.warn(`${job.title}, ${item.title}: ${err.message}`));
    }
    if (job.over || this.deciding.has(job) || job.needs.length || !job.items.some((i) => i.state !== 'stopped')) return;
    if (!job.merged && !job.items.every((i) => i.state === 'passed' || i.state === 'stopped')) return;
    await this.allPassed(job);
  }

  needs(job, item) {
    return job.needs.some((n) => n.item === item.id && n.kind !== 'tool' && n.kind !== 'ask');
  }

  set(job, item, patch) {
    Object.assign(item, patch.state && patch.state !== 'checking' ? { awaits: null } : {}, patch);
    job.updatedAt = Date.now();
    if (job.over) this.jobs.close(job); // stopped while a thread was being made for it
    this.jobs.save();
  }

  async stepItem(job, item) {
    if (item.handing) return void (await this.recover(job, item));
    if (item.state === 'stopped' || item.state === 'gave_up' || this.needs(job, item)) return;
    if (this.yours(job, item)) return;
    if (item.state === 'waiting') return this.start(job, item);
    const machine = this.fleet.get(job.machineId);
    if (machine?.status !== 'online') return;
    const thread = machine.threads.get(item.thread?.slice(machine.id.length + 1));
    if (!thread) return void this.jobs.need(job, { kind: 'gone', item: item.id, title: tr('The thread of “{title}” is gone. What now?', { title: item.title }), options: [tr('Start it again'), tr('Stop the job')] });
    if (thread.status === 'waiting') return this.asks(job, item, machine, thread);
    if (thread.status === 'working') {
      if (item.state !== 'working') this.set(job, item, { state: 'working', evidence: null });
      this.checks.get(`${job.id} ${item.id}`)?.abort();
      return this.watch(job, item, machine, thread);
    }
    // At rest. Something in its queue, or its limit: it goes on by itself.
    if (thread.agents?.length) return;
    if (thread.limitedUntil > Date.now() || (thread.queue?.length && thread.lastState === 'done')) return;
    if (item.state === 'working') return this.rested(job, item, machine, thread);
    // It went on after it was checked, faster than Vicar looked.
    if (item.state === 'passed' && item.doneAt !== undefined && thread.doneAt !== item.doneAt) return this.set(job, item, { state: 'checking', evidence: null });
    if (item.state !== 'checking' || item.checkAt > Date.now() || job.needs.some((n) => n.kind === 'checks')) return;
    if (item.awaits) {
      const busy = await this.verifier.busy(item);
      if (busy && busy.until !== item.awaits.until) this.set(job, item, { awaits: busy });
      if (busy) return;
    }
    if (!item.found) return this.check(job, item);
    // What a check found while you were in that thread, if it still is as it was.
    const { found } = item;
    this.set(job, item, { found: null });
    if (await this.verifier.holds(job, { ...item, evidence: found })) await this.checked(job, item, found);
  }

  /** A thread of yours that you are at right now: hands off. */
  yours(job, item) {
    return job.source === 'thread' && (this.watched(item.thread) || this.recently(item.thread));
  }

  // --- starting ---------------------------------------------------------------------

  atWork() {
    return this.jobs.open().filter((j) => j.source === 'user').flatMap((j) => j.items.filter((i) => (i.state === 'working' || i.state === 'checking') && !i.awaits && !this.needs(j, i))).length + this.starting.size;
  }

  async start(job, item) {
    const key = `${job.id} ${item.id}`;
    const before = item.after ? job.items.find((i) => i.id === item.after) : null;
    if (this.starting.has(key) || (before && before.state !== 'passed') || (item.merges && !item.merges.every((id) => job.items.find((i) => i.id === id)?.state === 'passed'))) return;
    if (item.retryAt > Date.now() || this.atWork() >= AT_ONCE) return;
    const machine = this.fleet.get(job.machineId);
    if (machine?.status !== 'online') return;
    // Cut off by a restart between making the thread and noting it down.
    const made = item.startedAt && this.fleet.sessions().find((s) => s.machineId === machine.id && s.name === item.title && !this.jobs.items.some((j) => j.items.some((i) => i.threads.includes(s.id))) && machine.threads.get(s.threadId)?.created >= item.startedAt);
    this.starting.add(key);
    try {
      if (made) return this.set(job, item, { state: 'working', thread: made.id, threads: [...item.threads, made.id], cwd: made.cwd, mark: null, base: item.base ?? this.worktrees.of(machine.id, made.cwd)?.base ?? null });
      let cwd = job.cwd;
      let own = false;
      let base = null;
      if (before) {
        const old = machine.threads.get(before.thread?.slice(machine.id.length + 1));
        cwd = old?.cwd ?? before.cwd ?? job.cwd;
        base = item.base ?? before.base;
      } else {
        const now = await snapshot(machine, job.cwd);
        own = Boolean(now?.head);
        if (job.target === undefined) job.base ??= now?.head; // the project before the job
        if (!own) {
          // No repository, or nothing committed yet: right in the folder, one after the other.
          if (job.items.some((i) => i !== item && ['working', 'checking', 'needs_you'].includes(i.state))) return;
          base = now?.tree ?? null;
        }
      }
      // Where it is pushed to is noted before any agent could change it.
      if (job.target === undefined) job.target = own ? ((await pushTarget(machine, job.cwd).catch(() => null))?.key ?? null) : null;
      const agent = item.agent ?? 'default';
      if (this.usage?.full(machine.id, item.agent || this.settings.get().sessions?.agent || 'claude', FULL)) return;
      this.set(job, item, { startedAt: Date.now() });
      const id = await this.runner.startForJob({ agent, folder: cwd, machine: machine.id, title: item.title, worktree: own, prompt: this.promptFor(job, item) });
      const at = this.fleet.locate(id).thread?.cwd ?? cwd;
      this.set(job, item, { state: 'working', thread: id, threads: [...item.threads, id], cwd: at, base: base ?? this.worktrees.of(machine.id, at)?.base ?? null, startedAt: null, mark: null });
      this.note('start', { job: job.id, item: item.title, thread: id });
    } catch (err) {
      const retries = (item.retries ?? 0) + 1;
      this.set(job, item, { startedAt: null, retries, retryAt: Date.now() + this.times.retry * retries });
      if (retries > MAX_RETRIES) this.stuck(job, item, tr('“{title}” could not be started', { title: item.title }), err.message);
    } finally {
      this.starting.delete(key);
    }
  }

  promptFor(job, item, findings = null, { last = false } = {}) {
    const criteria = item.kind === 'work' && item.criteria.length ? item.criteria : criteriaOf(job, item);
    const parts = [
      item.prompt,
      job.items.length > 1 && item.kind === 'work' ? `This is one part of a larger job: ${job.goal}\nOther parts are done by other agents; do only yours.` : null,
      item.after && item.kind === 'work' ? 'It builds on what is already committed on this branch.' : null,
      criteria.length ? `It is done when:\n${criteria.map((c) => `- ${c}`).join('\n')}` : null,
      job.notes.length ? `Decided by the user meanwhile: ${job.notes.join('; ')}` : null,
      findings ? `Another agent already worked on this here; its work is in this folder. A check found that this is still wrong:\n${findings}\nLook for the cause yourself instead of repeating what was tried.` : null,
      last ? 'Sending it back several times did not put it right, so this is the last attempt. Do not patch what is there once more: find out why those attempts failed, then take a different approach, and undo what was built on the wrong one.' : null,
      RULES,
    ];
    return parts.filter(Boolean).join('\n\n');
  }

  // --- while it works ---------------------------------------------------------------

  /** No new step for long, or the same thing failing again and again. */
  async watch(job, item, machine, thread) {
    const { items } = await machine.call('thread.read', { thread: thread.id, limit: 24 });
    const last = items.at(-1);
    const sig = [last?.id, last?.status, (last?.text ?? last?.output ?? '').length, thread.agents?.map((a) => a.last).join('|')].join(':');
    const known = this.seen.get(item.thread);
    if (known?.sig !== sig) this.seen.set(item.thread, { sig, at: Date.now(), wakes: known?.wakes ?? 0, moves: (known?.moves ?? 0) + 1 });
    const now = this.seen.get(item.thread);
    if (now.moves > 3 && now.wakes) Object.assign(now, { wakes: 0, moves: 0 }); // it goes on again
    const command = items.some((i) => i.type === 'tool' && i.kind === 'command' && i.status === 'running');
    // The same step failed three times lately, also with other steps in between.
    const tools = items.filter((i) => i.type === 'tool').slice(-9);
    const newest = tools.at(-1);
    const failing = newest?.status === 'error' ? tools.filter((i) => i.status === 'error' && i.title === newest.title && i.detail === newest.detail).slice(-3) : [];
    const loop = failing.length === 3;
    if (!loop && Date.now() - now.at < (command ? this.times.command : this.times.stall)) return this.course(job, item, thread, items);
    if (now.loop === failing[2]?.id && loop) return; // told already
    Object.assign(now, { at: Date.now(), wakes: now.wakes + 1, moves: 0, loop: loop ? failing[2].id : null });
    if (now.wakes > MAX_WAKES) return this.stuck(job, item, tr('“{title}” does not get anywhere', { title: item.title }), '');
    const what = loop ? `fails with the same step again and again: ${line(failing[0].title, 200)}` : `has not taken a new step for ${Math.round((command ? this.times.command : this.times.stall) / 60_000)} minutes${command ? ' while a command runs' : ''}`;
    this.jobs.wake(job, `stall:${item.id}:${Date.now()}`, `[Vicar event] The agent of "${item.title}" (thread ${item.thread}) ${what}. Read the thread and get it going: send_message with now for a hint, or interrupt_thread and then send_message with another way. If only the user can solve it, ask_user with job ${job.id}.`, tr('{title}: no progress, looking into it', { title: item.title }));
  }

  /** It works, but on the right thing? Looked at now and then, while it is cheap to turn round. */
  course(job, item, thread, items) {
    const began = thread.turnAt ?? 0;
    const seen = (item.lookedAt ?? 0) > began;
    if (!began || Date.now() - (seen ? item.lookedAt : began) < (seen ? this.times.again : this.times.course)) return;
    if (!this.orchestrator?.canReport() || job.wakes.some((w) => w.key.endsWith(`:${item.id}`) || w.key.startsWith(`stall:${item.id}:`))) return;
    const steps = items.filter((i) => (i.type === 'text' || i.type === 'tool') && (i.text || i.title)).slice(-12).map((i) => `- ${line(i.type === 'text' ? i.text : `${i.title}${i.detail ? `: ${i.detail}` : ''}${i.status === 'error' ? ' (failed)' : ''}`, 240)}`);
    if (!steps.length) return; // nothing to judge yet: its turn has begun, but it is only just starting up
    this.set(job, item, { lookedAt: Date.now() });
    this.jobs.wake(job, `course:${item.id}`, `[Vicar event] The agent of "${item.title}" (thread ${item.thread}) has been working for ${Math.round((Date.now() - began) / 60_000)} minutes. Its task: ${line(item.prompt, 600)}\nIts last steps:\n${quoted(steps.join('\n'))}\nIs it on the right way: the task, all of it, and nothing nobody asked for? If so, leave it alone and write one line for the user: how far it is. If not, correct it now with send_message.`, tr('{title}: how is it going?', { title: item.title }));
  }

  /** Its turn is over. */
  async rested(job, item, machine, thread) {
    if (item.mark !== undefined && (thread.doneAt ?? null) === item.mark) {
      // Not begun yet, or cut off by a restart of the host with nothing to go on from.
      const known = this.seen.get(item.thread);
      if (known?.sig !== 'rest') return void this.seen.set(item.thread, { sig: 'rest', at: Date.now(), wakes: 0 });
      if (Date.now() - known.at < this.times.retry) return;
    }
    if (thread.lastState === 'interrupted') {
      if (item.halted) return this.send(job, item, 'Go on where you left off.', { halted: false });
      if (this.recently(item.thread)) return; // you are at it
      return void this.jobs.need(job, { kind: 'halted', item: item.id, title: tr('“{title}” was stopped. How does it go on?', { title: item.title }), options: [tr('Let it go on'), tr('Stop the job')] });
    }
    if (thread.lastState === 'error') {
      const retries = item.retries ?? 0;
      if (retries >= MAX_RETRIES) return this.stuck(job, item, tr('“{title}” stopped with an error', { title: item.title }), thread.error ?? '');
      if (!item.retryAt) return this.set(job, item, { retryAt: Date.now() + this.times.retry * (retries + 1) });
      if (item.retryAt > Date.now()) return;
      return this.send(job, item, 'Go on where you left off. Your last turn stopped with an error. Check what is already done before you repeat a step.', { retries: retries + 1, retryAt: null });
    }
    // A plan waits for a yes: within a job that is the orchestrator's to give.
    if (thread.plan || thread.proposed) {
      const { items } = await machine.call('thread.read', { thread: thread.id, limit: 60 });
      const plan = items.findLast((i) => i.type === 'plan' && i.state === 'open');
      if (plan && item.plan !== plan.id) {
        this.set(job, item, { plan: plan.id });
        return this.jobs.wake(job, `plan:${plan.id}`, `[Vicar event] The agent of "${item.title}" (thread ${item.thread}) proposes a plan:\n${quoted(plan.text.slice(0, 6000))}\nIf it stays within the job, have it carried out with implement_plan; else send_message with what to change.`, tr('{title}: proposes a plan', { title: item.title }));
      }
      if (plan) return this.unattended(job, item, `plan:${plan.id}`, tr('“{title}” waits for a yes to its plan', { title: item.title }));
    }
    this.set(job, item, { state: 'checking', retries: 0, retryAt: null, mark: undefined });
    this.check(job, item);
  }

  /** The orchestrator had its chance and did nothing about it. */
  unattended(job, item, key, title) {
    if (job.wakes.some((w) => w.key === key)) return;
    this.askStuck(job, item, title, '');
  }

  recently(thread) {
    return Date.now() - (this.jobs.touched[thread] ?? 0) < this.times.silence;
  }

  /** A message to the agent of an item, as its next turn. */
  async send(job, item, text, patch = {}) {
    const { machine, thread } = this.fleet.locate(item.thread);
    if (!thread) return;
    await this.worktrees.restore?.(machine, thread.cwd);
    const task = this.tasks.create({ sessionId: item.thread, sessionLabel: item.title, text });
    this.seen.delete(item.thread);
    try {
      await this.handOver(job, item, (note) => {
        note({ thread: item.thread, turn: thread.lastTurnAt ?? null, task: task.id, patch: { ...patch, mark: thread.doneAt ?? null } });
        return machine.call('thread.send', { thread: thread.id, text, source: 'orchestrator', taskId: task.id });
      });
    } catch (err) {
      if (!item.handing) this.tasks.drop(task.id);
      throw err;
    }
  }

  /**
   * Give an item's next turn to an agent. `give(note)` calls note() with what
   * is about to happen (item.handing in jobs.js) before the message goes out:
   * the agent goes on without Vicar, so what is only saved afterwards, the
   * round above all, would be lost with a restart in between.
   */
  async handOver(job, item, give) {
    if (item.handing) {
      if (await this.recover(job, item)) return; // it had arrived
      if (item.handing) throw new Error('It is not known yet whether its last message arrived.');
    }
    this.handing.add(item);
    try {
      await give((handing) => this.set(job, item, { handing, threads: [...new Set([...item.threads, handing.thread])] }));
      await this.handed(job, item);
    } catch (err) {
      this.handing.delete(item);
      // An error does not say that nothing arrived: the connection may have broken after it.
      if (!item.handing || !(await this.recover(job, item))) throw err;
    } finally {
      this.handing.delete(item);
    }
  }

  /** Its agent has it: now it counts. */
  async handed(job, item) {
    const { thread: id, patch } = item.handing;
    const before = item.thread;
    this.set(job, item, { ...patch, state: 'working', evidence: null, thread: id, handing: null, ...(before && before !== id ? { left: { ...item.left, [before]: Date.now() } } : {}) });
    if (before === id) return;
    const { machine, thread } = this.fleet.locate(id);
    // You stopped the job in the meantime.
    if (job.over) return void (await machine?.call('thread.interrupt', { thread: id.slice(machine.id.length + 1) }).catch(() => {}));
    const old = this.fleet.locate(before ?? '');
    if (old.thread && thread?.id !== old.thread.id && job.source === 'user') old.machine.call('thread.update', { thread: old.thread.id, settled: true }).catch(() => {});
  }

  /** Cut off while handing over: its host knows whether the message arrived. True if it did; until the host says so, it stays open. */
  async recover(job, item) {
    const machine = this.fleet.get(job.machineId);
    if (this.handing.has(item) || machine?.status !== 'online') return false;
    this.handing.add(item);
    try {
      const { thread: id, turn, task } = item.handing;
      const { threads } = await machine.call('hello');
      const t = threads.find((x) => `${machine.id}/${x.id}` === id);
      const arrived = t && (t.status !== 'idle' || (t.lastTurnAt ?? null) !== turn || t.queue?.some((q) => !task || q.taskId === task));
      if (arrived) await this.handed(job, item);
      else {
        this.set(job, item, { handing: null });
        // Made for this and never given anything.
        if (t && id !== item.thread) await machine.call('thread.delete', { thread: t.id }).catch(() => {});
      }
      this.soon();
      return Boolean(arrived);
    } catch (err) {
      log.warn(`${job.title}, ${item.title}: ${err.message}`);
      return false;
    } finally {
      this.handing.delete(item);
    }
  }

  /** One fresh agent it tries by itself, then you decide. */
  async stuck(job, item, title, detail) {
    if (job.source !== 'user' || !item.thread || item.revived) return this.askStuck(job, item, title, detail);
    this.set(job, item, { revived: true });
    this.progress(tr('{title}. A fresh agent takes over.', { title }), { spoken: true });
    return this.revive(job, item);
  }

  async revive(job, item) {
    this.set(job, item, { retries: 0, retryAt: null, plan: null });
    this.seen.delete(item.thread);
    if (!item.thread) return;
    const { machine, thread } = this.fleet.locate(item.thread);
    if (thread && thread.status !== 'idle') await machine.call('thread.interrupt', { thread: thread.id });
    return this.fresh(job, item, quoted('The agent before you got stuck.'));
  }

  askStuck(job, item, title, detail) {
    this.jobs.need(job, { kind: 'stuck', item: item.id, title: `${title}. ${tr('How does it go on?')}`, detail, options: [tr('Try again with a fresh agent'), tr('Leave it out'), tr('Stop the job')], retry: 0 });
  }

  // --- checking ---------------------------------------------------------------------

  check(job, item) {
    const key = `${job.id} ${item.id}`;
    if (this.checks.has(key) || this.checks.size >= AT_ONCE) return; // asked again when one is over
    const abort = new AbortController();
    this.checks.set(key, abort);
    const ended = () => this.fleet.locate(item.thread).thread?.doneAt ?? null;
    const turn = ended();
    this.runs = this.verifier
      .verify(job, item, { signal: abort.signal })
      .then((r) => {
        if (abort.signal.aborted || job.over || item.state !== 'checking') return;
        // A whole turn went by meanwhile, too short to be seen at work: this result is about neither state.
        if (ended() !== turn) return;
        return this.checked(job, item, r);
      })
      .catch((err) => {
        if (abort.signal.aborted || job.over) return;
        log.warn(`${job.title}, ${item.title}: ${err.message}`);
        const troubles = (item.troubles ?? 0) + 1;
        this.set(job, item, { troubles, checkAt: Date.now() + this.times.retry });
        if (troubles >= 2) this.jobs.need(job, { kind: 'review', item: item.id, title: tr('“{title}” could not be checked. What now?', { title: item.title }), detail: err.message, options: [tr('Try again'), tr('Go on without an independent review'), tr('Stop the job')], retry: 0 });
      })
      .finally(() => {
        this.checks.delete(key);
        this.soon();
      });
  }

  async checked(job, item, r) {
    if (r.moved) {
      // Something writes there without being the agent: a server, you, a watcher.
      const moves = (item.moves ?? 0) + 1;
      this.set(job, item, { moves, checkAt: Date.now() + this.times.settle });
      if (moves >= 3) this.jobs.need(job, { kind: 'review', item: item.id, title: tr('“{title}” could not be checked. What now?', { title: item.title }), detail: tr('Its files keep changing during the check.'), options: [tr('Try again'), tr('Go on without an independent review'), tr('Stop the job')], retry: 0 });
      return;
    }
    if (r.busy) {
      // Nobody's fault: no round, no question. Said once, looked at again with every tick.
      const told = Boolean(item.awaits);
      this.set(job, item, { awaits: r.busy, troubles: 0 });
      if (!told && !r.busy.until) this.progress(tr('“{title}”: nobody can review it, since neither Claude Code nor Codex is installed and signed in there. It is checked by itself as soon as one is.', { title: item.title }));
      else if (!told) this.progress(tr('“{title}”: every reviewer is at its usage limit. It is checked by itself after the reset ({when}).', { title: item.title, when: this.clock(r.busy.until) }));
      return;
    }
    if (item.awaits) this.set(job, item, { awaits: null });
    if (r.wait) {
      const { project, commands, suggested } = r.wait;
      return void this.jobs.need(job, {
        kind: 'checks',
        item: item.id,
        title: tr('May Vicar run the project’s checks to test the results?'),
        detail: commands.join('\n'),
        options: [tr('Allow'), tr('Without a test run')],
        data: { project, commands, suggested },
      });
    }
    const { thread } = this.fleet.locate(item.thread);
    this.note('check', { job: job.id, item: item.title, ok: r.ok, level: r.level, findings: r.findings.map((f) => f.key), notes: r.notes.filter((n) => n.startsWith('flaky:')) });
    for (const n of r.notes) if (n.startsWith('flaky:')) this.progress(tr('“{title}”: the check {name} failed once and passed when it was run again. It is unreliable; the work did not go back for it.', { title: item.title, name: n.slice(6) }));
    if (r.ok) {
      job.asked = false;
      this.set(job, item, { state: 'passed', evidence: r, troubles: 0, moves: 0, doneAt: thread?.doneAt });
      const all = job.items.filter((i) => i.state !== 'stopped');
      const n = all.filter((i) => i.state === 'passed').length;
      // The last one needs no word of its own: the result follows.
      if (job.source === 'user' && n < all.length) this.progress(tr('“{title}” is checked, {n} of {total} parts are done.', { title: item.title, n, total: all.length }), { spoken: true });
      return;
    }
    if (this.yours(job, item)) return this.set(job, item, { found: r });
    // It goes back to its agent. The same thing again, or a cold cache: somebody new looks at it.
    // The rounds are kept with the item and only you begin them anew (pickUp), so
    // neither a restart nor whatever the orchestrator tries makes more of them.
    if (item.rounds > MAX_ROUNDS) return this.giveUp(job, item, r, thread);
    const rounds = item.rounds + 1;
    const final = rounds > MAX_ROUNDS;
    const again = r.findings.some((f) => item.last?.includes(f.key));
    const last = r.findings.map((f) => f.key);
    const cold = thread?.cache?.until <= Date.now() && thread.context?.used > 20_000;
    const findings = listed(r);
    const patch = { rounds, last, troubles: 0 };
    if (final || again || cold) await this.fresh(job, item, findings, { last: final, patch });
    else await this.send(job, item, `An independent check of your work found that it is not done yet:\n${findings}\n\nFix the causes, not the symptoms, and check the fix yourself before you answer, with the project's tests where there are any. If a point is wrong, prove it. The rules from the beginning still hold.`, patch);
    if (final) this.progress(tr('“{title}”: still defects after {n} rounds. A fresh agent tries once more, another way.', { title: item.title, n: MAX_ROUNDS }));
    else this.progress(tr('“{title}”: the check found {n} defects, it goes back (round {round}).', { title: item.title, n: r.findings.length, round: rounds }));
  }

  /** Enough tried. It rests as it is, unmerged, and you hear of it once. */
  giveUp(job, item, r, thread) {
    this.set(job, item, { state: 'gave_up', gaveUpAt: Date.now(), evidence: r, doneAt: thread?.doneAt });
    this.note('gave_up', { job: job.id, item: item.title, rounds: item.rounds, findings: r.findings.map((f) => f.key) });
    this.emit('gave_up', {
      job,
      item,
      text: [
        tr('“{title}” still has defects after {n} rounds. I stopped it; nothing of it is merged.', { title: item.title, n: item.rounds }),
        r.findings.map((f) => `- ${line(f.text, 300)}`).join('\n'),
        tr('Its work is kept. Say “try it again” when it should go on.'),
      ].join('\n\n'),
    });
  }

  /** You decide about what rests with defects: new rounds with a fresh agent, or good enough. Gives how many items that was for. */
  async pickUp(ref, { accept = false } = {}) {
    const job = this.jobs.get(ref);
    if (!this.enabled || !job || job.over || this.deciding.has(job)) return 0;
    this.deciding.add(job);
    try {
      await this.looking;
      const items = job.items.filter((i) => i.state === 'gave_up');
      this.note('decided', { job: job.id, need: 'gave_up', answer: accept ? 'accept' : 'again', items: items.map((i) => i.title) });
      for (const item of items) {
        if (accept) await this.accept(job, item);
        else await this.fresh(job, item, listed(item.evidence), { patch: { rounds: 0, last: null } });
      }
      return items.length;
    } finally {
      this.deciding.delete(job);
      this.soon();
    }
  }

  /** The item that rests with defects in this thread, or in the one that took over from it. */
  resting(session) {
    if (this.enabled) for (const job of this.jobs.open()) for (const item of job.items) if (item.state === 'gave_up' && item.threads.includes(session)) return { job, item };
    return null;
  }

  /** Something is written to a thread; `yours`: by you, or because you said so. Where an item rests, its answer is checked, without new rounds. */
  wrote(session, { yours = true } = {}) {
    if (!this.enabled || !yours) return;
    const found = this.resting(session);
    if (!found) return this.jobs.reopen(session);
    const { job, item } = found;
    // One of your own threads is looked at anew, like after any turn of yours.
    if (job.source === 'thread') return this.jobs.end(job, 'stopped'), this.jobs.reopen(session);
    const { thread } = this.fleet.locate(session);
    this.seen.delete(session);
    this.set(job, item, { state: 'working', thread: session, evidence: null, mark: thread?.doneAt ?? null });
  }

  /** You do without a review where nobody can do it. Gives how many items that was for. */
  unreviewed(ref) {
    const job = this.jobs.get(ref);
    const items = this.enabled && job && !job.over ? job.items.filter((i) => i.awaits) : [];
    for (const item of items) this.set(job, item, { awaits: null, noReviewer: true });
    if (items.length) this.note('decided', { job: job.id, need: 'review', answer: 'without', items: items.map((i) => i.title) });
    this.soon();
    return items.length;
  }

  /** A moment on your clock: "16:40", with the day when it is not today. */
  clock(ms) {
    const zone = this.settings.get().ui?.zone;
    const at = zonedNow(zone, new Date(ms));
    const time = `${String(Math.floor(at.minutes / 60)).padStart(2, '0')}:${String(at.minutes % 60).padStart(2, '0')}`;
    return at.day === zonedNow(zone).day ? time : `${at.day} ${time}`;
  }

  /** A new agent takes over in the same folder. */
  async fresh(job, item, findings, { last = false, patch = {} } = {}) {
    const { thread } = this.fleet.locate(item.thread);
    const cwd = thread?.cwd ?? item.cwd ?? job.cwd;
    const args = { agent: item.agent ?? thread?.agent ?? 'default', folder: cwd, machine: job.machineId, title: item.title, prompt: this.promptFor(job, item, findings, { last }) };
    await this.handOver(job, item, (note) => this.runner.startForJob(args, { onMade: (id) => note({ thread: id, turn: null, patch: { ...patch, cwd, mark: null, retries: 0, retryAt: null } }) }));
  }

  // --- the end of a job ---------------------------------------------------------------

  /** Tips with something to merge: [{ item, copy }]. */
  results(job) {
    return tipsOf(job)
      .map((item) => ({ item, copy: job.source === 'user' ? this.worktrees.of(job.machineId, item.cwd ?? '') : null }))
      .filter(({ item, copy }) => copy && item.evidence?.stamp?.head && item.evidence.stamp.head !== copy.base);
  }

  async allPassed(job) {
    if (job.merged) return this.finish(job, ''); // cut off in between, or you decided
    const results = this.results(job);
    if (results.length > 1) {
      // Each part is fine on its own; whether they are together is another question.
      const [first, ...others] = results;
      this.jobs.add(job, [{ title: tr('Bring it together'), kind: 'integrate', after: first.item.id, merges: others.map((o) => o.item.id), prompt: `Merge these branches into the branch you are on, one after the other: ${others.map((o) => o.copy.branch).join(', ')}. Solve conflicts so that what each of them does still works, and fix what only breaks through the combination. The whole job: ${job.goal}` }]);
      this.progress(tr('“{title}”: all parts are checked. Now they are brought together.', { title: job.title }), { spoken: true });
      return this.soon();
    }
    if (job.source === 'thread') return this.done(job);
    if (job.asked) {
      // It was told and did not finish the job: then without its words.
      if (job.wakes.length) return;
      return this.finish(job, '');
    }
    job.asked = true;
    this.jobs.wake(job, 'ready', this.readyText(job), tr('{title}: checked', { title: job.title }));
  }

  readyText(job) {
    const about = job.items.filter((i) => i.state === 'passed').map((i) => {
      const e = i.evidence ?? {};
      return `- ${i.title} (thread ${i.thread}): ${e.accepted ? 'accepted by the user with open defects' : 'checked'}, ${e.files === null ? 'no git' : e.files ? `${e.files} files changed` : 'NO files changed'}, ${e.checks?.length ? `${e.checks.length} checks passed` : 'no test run'}, ${e.reviewers?.length ? `reviewed by ${e.reviewers.map((r) => r.agent).join(' and ')}` : 'not reviewed'}${(e.notes ?? []).filter((n) => n.startsWith('remark:')).map((n) => `. The reviewer remarks: ${line(n.slice(7), 400)}`).join('')}`;
    });
    const without = leftOut(job);
    return `[Vicar event] All parts of job ${job.id} "${job.title}"${without.length ? ' that the user did not leave out' : ''} are checked:\n${about.join('\n')}\n${without.length ? `Left out by the user, so not finished and not in the result: ${without.map((t) => `"${t}"`).join(', ')}. Say so in the summary, and do not add them again by yourself.\n` : ''}Compare with what the user asked for: ${job.goal.slice(0, 1500)}\nWhere no files changed, read the agent's answer first: it is the result, and nobody has judged it. Is something missing, add items to the job. Else call finish_job with the summary for the user: outcome first, then what changed and what is open. Not in it: whether it is merged, pushed or deployed, and the assumptions. Vicar does and adds that after your summary. Only if an assumption turned out wrong, say so.`;
  }

  /** For the tool finish_job, and by itself when the orchestrator cannot. Gives what happened, in words for the orchestrator. */
  async finish(job, summary) {
    // Asked for by the orchestrator, by your yes and by the clock: one at a time, or two merges meet.
    if (this.finishing.has(job)) return 'It is being finished right now. Say nothing more.';
    this.finishing.add(job);
    try {
      return await this.complete(job, summary);
    } finally {
      this.finishing.delete(job);
      this.deployer.release(job);
    }
  }

  async complete(job, summary) {
    if (isDeploying(job)) return 'It is checked, merged and being deployed right now. Vicar tells the user how that ends; say nothing more.';
    if (summary) job.summary = String(summary).trim().slice(0, 4000);
    if (job.over) return 'This job is over already.';
    const occupied = (root) => {
      if (this.deployer.claim(job, root)) return null;
      this.jobs.save();
      return 'Another job of this project is being merged or deployed right now; Vicar goes on with this one by itself after it. Say nothing more.';
    };
    if (job.merged && !job.needs.length) {
      // cut off in between, or you decided
      if (!job.pushed && !job.hold?.push && this.deployer.inWay(job, job.merged.root)) return 'Merged, not pushed yet: another job is being deployed from this project; Vicar goes on by itself after it. Say nothing more.';
      return occupied(job.merged.root) ?? this.push(job);
    }
    const open = job.items.filter((i) => i.state !== 'passed' && i.state !== 'stopped');
    if (open.length || !job.items.some((i) => i.state === 'passed')) return `Not finished: ${open.map((i) => `"${i.title}" is ${i.state}`).join(', ') || 'nothing in it is done'}. Only what Vicar checked can be finished.`;
    if (job.needs.length) return `Not finished: the user has to decide first: ${job.needs.map((n) => n.title).join('; ')}`;
    for (const item of tipsOf(job)) {
      if (await this.verifier.holds(job, item)) continue;
      this.set(job, item, { state: 'checking', evidence: null });
      job.asked = false;
      this.soon();
      return `Not finished: "${item.title}" changed after it was checked. It is being checked again.`;
    }
    const results = this.results(job);
    if (results.length > 1) return 'Not finished: Vicar brings the parts together first.';
    if (!results.length) {
      this.done(job);
      return 'Finished. Vicar tells the user with your summary; say nothing more.';
    }
    const [{ item, copy }] = results;
    if (this.deployer.inWay(job, copy.root)) return 'Everything is checked. Another job is being deployed from this project; Vicar merges this one by itself after it. Say nothing more.';
    if (!this.mayMerge(job, item)) {
      this.jobs.need(job, { kind: 'merge', title: tr('“{title}” is done and checked. Merge it into {branch}?', { title: job.title, branch: copy.from ?? '?' }), detail: [job.summary, this.proof(item)].filter(Boolean).join('\n\n'), options: [tr('Merge'), tr('Leave it on its branch')] });
      this.jobs.save();
      return 'Everything is checked. The merge needs a yes; Vicar has asked the user with your summary. Say nothing more.';
    }
    // From here to the end of the merge no other job begins to deploy from that folder.
    const first = occupied(copy.root) ?? (await this.beforePush(job, item, copy));
    if (first) return first;
    if (!this.enabled) return 'Not finished: Ultra is off. It goes on when the user switches it on again.';
    return this.merge(job, item, copy);
  }

  /** By itself only what was really checked, all of it, and not when you said otherwise. */
  mayMerge(job, item) {
    return job.grant.merge || (!job.hold?.merge && this.trusted(job, item));
  }

  /** Checked in full, every part of it: no defect you let pass, and read by a reviewer unless only texts changed. */
  trusted(job, item) {
    const parts = new Set([item, ...job.items.filter((i) => i.state !== 'stopped')]);
    return [...parts].every(({ state, evidence: e }) => state === 'passed' && e?.ok === true && !e.accepted && (e.level === 'light' || e.reviewers?.length > 0));
  }

  /**
   * Before the merge: afterwards something private would be in the history of
   * your own branch. Gives words for the orchestrator when it does not go on.
   */
  async beforePush(job, item, copy) {
    if (job.hold?.push || !copy.from) return null;
    const machine = this.fleet.get(job.machineId);
    const p = await preparePush(machine, copy.root, { head: item.evidence.stamp.head, branch: copy.from, only: true }).catch((err) => {
      log.warn(`${job.title}: ${err.message}`);
      return null; // looked at once more before it is pushed
    });
    if (p?.state === 'behind' && (job.updates ?? 0) < MAX_ROUNDS) return this.catchUp(job, item, { from: `${p.remote}/${p.branch}`, target: p.there });
    if (!p?.findings?.length) return null;
    this.note('private', { job: job.id, findings: p.findings });
    this.jobs.need(job, { kind: 'private', title: tr('“{title}” is checked, but something in it looks private. It was neither merged nor pushed. What now?', { title: job.title }), detail: p.findings.join('\n'), options: [tr('Merge it, but do not push'), tr('Leave it on its branch'), tr('Look again')], retry: 2 });
    return `Not merged: something in it looks private: ${p.findings.join('; ')}. The user is asked. Say nothing more.`;
  }

  /** The project got new commits: they come into the copy, conflicts are solved there, and it is checked anew. */
  catchUp(job, item, { from, target }) {
    job.updates = (job.updates ?? 0) + 1;
    const [made] = this.jobs.add(job, [{ title: tr('Up to date with {branch}', { branch: from }), kind: 'update', after: item.id, prompt: `The branch ${from} got new commits meanwhile. Merge it into the branch you are on. Solve conflicts so that both sides still work, and fix what breaks through the combination. The job this branch is for: ${job.goal}` }]);
    Object.assign(made, { target, base: target });
    job.asked = false;
    this.jobs.save();
    this.progress(tr('“{title}”: {branch} has new commits. They are brought in, then it is checked once more.', { title: job.title, branch: from }));
    this.soon();
    return 'The project has new commits. They are merged into the copy first, then everything is checked once more.';
  }

  async merge(job, item, copy) {
    const machine = this.fleet.get(job.machineId);
    const r = await this.worktrees.merge(machine, copy, { head: item.evidence.stamp.head, message: `${job.title}\n\nMerge branch '${copy.branch}'` });
    this.note('merge', { job: job.id, branch: copy.branch, into: copy.from, ...(r.merged ? { commit: r.merged.slice(0, 12) } : { why: r.why }) });
    if (r.merged) {
      const { evidence } = item;
      // `before`: the project before the job. Not the state before this merge: you may have merged a part of it by hand already.
      job.merged = { into: copy.from, commit: r.merged, head: evidence.stamp.head, before: job.base ?? copy.base, ...(r.byHand ? { since: copy.base } : {}), root: copy.root, trusted: this.trusted(job, item), without: leftOut(job), at: Date.now() };
      this.jobs.save();
      return this.push(job);
    }
    if (r.why === 'behind' && (job.updates ?? 0) < MAX_ROUNDS) {
      const target = (await snapshot(machine, copy.root))?.head;
      return this.catchUp(job, item, { from: copy.from, target });
    }
    this.jobs.need(job, { kind: 'merge', title: tr('“{title}” could not be merged into {branch}. Try again?', { title: job.title, branch: copy.from ?? '?' }), detail: r.text, options: [tr('Try again'), tr('Leave it on its branch')], retry: 0 });
    return `Not merged: ${r.text} The user is asked. Say nothing more.`;
  }

  /** What is merged goes to the server, unless something speaks against it, and then live (deploy.js). */
  async push(job) {
    const ended = (text) => this.deployer.next(job, text);
    if (job.pushed) return ended('Merged and pushed.'); // whatever others pushed after it
    if (job.hold?.push) return ended('Merged, not pushed.');
    const { merged } = job;
    const machine = this.fleet.get(job.machineId);
    const ask = (title, detail, options, data = null) => {
      this.jobs.need(job, { kind: 'push', title, detail, options: [...options, tr('Leave it unpushed')], data, retry: data ? null : 0 });
      return `Merged into ${merged.into}, but not pushed: ${line(detail, 600)} The user is asked. Say nothing more.`;
    };
    const names = { title: job.title, branch: merged.into };
    let went = 'Merged and pushed.';
    try {
      const checked = this.jobs.items.filter((j) => j.merged?.trusted && j.merged.root === merged.root && j.machineId === job.machineId).map((j) => j.merged);
      const p = await preparePush(machine, merged.root, { head: merged.commit, branch: merged.into, checked });
      if (p.state === 'behind') return ask(tr('“{title}” is merged into {branch}, but the server has commits that are missing here. Try the push again?', names), tr('Bring them in first, for example with a job for it.'), [tr('Try again')]);
      if (p.state === 'ready') {
        if (p.findings.length) {
          this.note('private', { job: job.id, findings: p.findings });
          return ask(tr('“{title}” is merged into {branch}, but not pushed: something looks private.', names), p.findings.join('\n'), [tr('Look again')]);
        }
        // Earlier merges you kept back are below this one and would go along.
        const kept = await this.deployer.keptIn(job, machine, p.head);
        const unwanted = kept.filter((k) => k.why.push);
        const by = p.deploys.length ? await this.deployer.byPush(job, machine, p, kept) : null;
        const others = [
          p.unchecked.length ? `${tr('Commits that Vicar did not check would go along:')}\n${p.unchecked.slice(0, 20).join('\n')}` : null,
          p.unread.length ? `${tr('Not looked into for private data:')}\n${p.unread.join('\n')}` : null,
          job.target && job.target !== p.key ? tr('The address it is pushed to changed since the job began.') : null,
          unwanted.length ? `${tr('Earlier work that you did not want pushed would go along:')}\n${unwanted.map((k) => `“${k.title}” (${k.merged.commit.slice(0, 8)})`).join('\n')}` : null,
        ].filter(Boolean);
        // A deployment needs no yes of its own when the project always had it and only checked work goes along.
        const doubts = [...others, by && (others.length || !by.ok) ? `${tr('The push probably sets off a deployment:')} ${p.deploys.join(', ')}` : null, by?.doubt].filter(Boolean).join('\n\n');
        // Your yes is for exactly what you were shown.
        if (doubts && job.grant.push !== doubts) return ask(tr('“{title}” is merged into {branch}. Push it?', names), doubts, [tr('Push')], { doubts, deploys: Boolean(by) });
        if (by && !doubts && by.health === undefined) return this.deployer.askHealth(job);
        if (!this.enabled) return 'Merged, not pushed yet: Ultra is off.';
        if (job.over || job.hold?.push || (by && !doubts && isHeld(job))) return 'Merged, not pushed: something changed meanwhile. Vicar goes on by itself.';
        job.mixed = p.unchecked.length > 0;
        if (by) this.deployer.pushing(job, p, by);
        await pushPrepared(machine, merged.root, p);
        if (unwanted.length) this.jobs.went(unwanted.map((k) => k.id), 'out');
        this.note('push', { job: job.id, to: `${p.remote}/${p.branch}`, commit: p.head.slice(0, 12) });
      }
      // Somebody pushed it along with something of theirs: what that set off is followed as well.
      if (p.state === 'pushed' && p.deploys.length) this.deployer.pushing(job, { ...p, head: p.there }, await this.deployer.byPush(job, machine, p, await this.deployer.keptIn(job, machine, p.there)));
      if (p.state === 'none') went = 'Merged. The project has no remote.';
      else job.pushed = `${p.remote}/${p.branch}`;
      if (job.deploy?.state === 'pushing') this.deployer.pushed(job);
    } catch (err) {
      // It may have arrived all the same, and what it sets off then runs.
      if (job.deploy?.state === 'pushing') {
        const known = await this.deployer.arrived(job, machine).then(() => true, () => false);
        if (job.deploy?.state === 'pipeline') return ended('Merged and pushed.');
        if (!known) return this.deployer.failed(job, `${tr('Whether the push arrived cannot be seen.')}\n${err.message}`, 'pushing', { unknown: true }), 'Merged. Whether the push arrived is unknown; the user is asked. Say nothing more.';
      }
      this.note('push', { job: job.id, why: err.message });
      return ask(tr('“{title}” is merged into {branch}, but could not be pushed. Try again?', names), err.message, [tr('Try again')]);
    }
    return ended(went);
  }

  /** You told it to push a project (run_command in tools.js). Gives what came of it, for the orchestrator. */
  async pushFolder(machine, folder, { remote, branch }, confirm) {
    const p = await preparePush(machine, folder);
    if (p.state === 'none') throw new Error('This project has no remote to push to.');
    if (branch && branch !== p.branch) throw new Error(`Not pushed: ${p.branch} is checked out there, not ${branch}.`);
    if (remote && remote !== p.remote) throw new Error(`Not pushed: this branch goes to ${p.remote}, not to ${remote}.`);
    if (p.state === 'pushed') return `Everything on ${p.branch} is at ${p.remote} already.`;
    if (p.state === 'behind') throw new Error(`Not pushed: ${p.remote}/${p.branch} has commits that are not here. They have to be merged first.`);
    if (p.findings.length) {
      this.note('private', { folder, findings: p.findings });
      throw new Error(`Not pushed: something in the commits looks private. Tell the user what and where, and suggest how to get it out; pushing it all the same is up to them, outside of you.\n${p.findings.join('\n')}`);
    }
    const doubts = [p.deploys.length ? `${tr('The push probably sets off a deployment:')} ${p.deploys.join(', ')}` : null, p.unread.length ? `${tr('Not looked into for private data:')}\n${p.unread.join('\n')}` : null].filter(Boolean).join('\n\n');
    if (doubts && !(await confirm({ title: tr('Push {branch} to {remote}', { branch: p.branch, remote: p.remote }), detail: doubts }))) return `Not pushed: the user did not say yes. What spoke against it: ${doubts}`;
    await pushPrepared(machine, folder, p);
    this.note('push', { folder, to: `${p.remote}/${p.branch}`, commit: p.head.slice(0, 12) });
    return `Pushed ${p.branch} to ${p.remote}. Vicar looked through the commits first: nothing that looks private.`;
  }

  /** What was checked, in words for you. */
  proof(item) {
    const e = item.evidence;
    if (!e) return '';
    return [
      e.accepted ? tr('You accepted it with open defects.') : null,
      e.files === null ? null : tr('{n} files changed', { n: e.files }),
      e.checks.length ? tr('Checks passed: {names}', { names: e.checks.map((c) => c.name).join(', ') }) : tr('Checked without a test run'),
      e.checks.some((c) => c.flaky) ? tr('Failed once, passed when run again: {names}', { names: e.checks.filter((c) => c.flaky).map((c) => c.name).join(', ') }) : null,
      e.reviewers.length ? tr('Reviewed independently, {n} criteria met', { n: e.criteria.length }) : e.level === 'light' ? null : tr('Not reviewed independently'),
      e.notes.includes('pushed') ? tr('Careful: the agent pushed its branch, although it was told not to.') : null,
    ].filter(Boolean).join(' · ');
  }

  done(job) {
    const tip = tipsOf(job).findLast((i) => i.evidence);
    const quiet = job.source === 'thread' && !job.items.some((i) => i.rounds);
    this.jobs.end(job, 'done');
    if (job.source === 'user') this.settle(job);
    const kept = job.source === 'user' ? this.results(job).find(({ item }) => item.evidence.stamp.head !== job.merged?.head)?.copy.branch : null;
    this.emit('done', {
      job,
      quiet,
      text: [
        job.summary || (job.source === 'thread' ? tr('“{title}” is checked.', { title: job.title }) : tr('“{title}” is done.', { title: job.title })),
        [tip ? this.proof(tip) : null, job.merged ? tr('Merged into {branch}', { branch: job.merged.into }) : null, kept ? (job.merged ? tr('Not merged: what is on the branch {branch}', { branch: kept }) : tr('It is on the branch {branch}', { branch: kept })) : null, job.pushed ? tr('Pushed to {branch}', { branch: job.pushed }) : job.merged ? tr('Not pushed') : null, job.deployed ?? job.notDeployed].filter(Boolean).join(' · '),
        job.assumptions.length ? `${tr('Assumed')}: ${job.assumptions.join('; ')}` : null,
      ].filter(Boolean).join('\n\n'),
    });
  }

  /** What the job started goes out of the way; it can still be read. */
  settle(job) {
    for (const id of new Set(job.items.flatMap((i) => i.threads))) {
      const { machine, thread } = this.fleet.locate(id);
      if (thread && thread.status === 'idle') machine.call('thread.update', { thread: thread.id, settled: true }).catch(() => {});
    }
  }

  /** You end a job. Its agents stop, what they did stays. */
  async stopJob(ref) {
    const job = this.jobs.get(ref);
    if (!job || job.over) return false;
    if (isDeploying(job)) await this.deployer.halt(job);
    for (const item of job.items) {
      this.checks.get(`${job.id} ${item.id}`)?.abort();
      for (const id of new Set([item.thread, item.handing?.thread])) {
        const { machine, thread } = this.fleet.locate(id ?? '');
        if (thread && (job.source === 'user' || id !== item.thread) && thread.status !== 'idle') await machine.call('thread.interrupt', { thread: thread.id }).catch(() => {});
      }
      if (item.state !== 'passed') item.state = 'stopped';
    }
    this.jobs.end(job, 'stopped');
    return true;
  }

  /** "Stop everything": the running turns end too. They go on when Ultra is on again. */
  async halt() {
    for (const job of this.jobs.open()) {
      for (const item of job.items) {
        const { machine, thread } = this.fleet.locate(item.thread ?? '');
        if (item.state !== 'working' || !thread || thread.status === 'idle') continue;
        item.halted = true;
        await machine.call('thread.interrupt', { thread: thread.id }).catch(() => {});
      }
    }
    this.jobs.save();
  }

  // --- what agents ask ----------------------------------------------------------------

  /** Whether Ultra looks after this thread. Yours too, unless you are at it yourself or said hands off. */
  minds(session) {
    if (!this.enabled || this.jobs.off.has(session)) return false;
    return Boolean(this.jobs.ofThread(session)) || !(this.watched(session) || this.recently(session));
  }

  /** Whether this ask is kept from you for now. Decided at once, so that no phone rings for it. */
  keeps(session, item) {
    if (!this.minds(session.id) || this.jobs.released.has(item.id)) return false;
    const own = this.jobs.ofThread(session.id);
    if (item.kind === 'approval') {
      const verdict = this.judge(session, item);
      return verdict === 'ok' || (verdict === 'push' && own?.job.source === 'user');
    }
    return Boolean(own) && !own.job.merged && !askedOfYou(item); // after the merge nobody works for the job any more
  }

  judge(session, item) {
    return judge(item, { cwd: session.cwd, copy: Boolean(this.worktrees.of(session.machineId, session.cwd)) });
  }

  /** An agent asks. True when Vicar takes care of it. */
  onAsk(session, item) {
    if (!this.keeps(session, item)) return false;
    if (item.kind === 'approval') this.allow(session, item);
    else this.soon();
    return true;
  }

  async allow(session, item) {
    if (this.answering.has(item.id)) return;
    this.answering.add(item.id);
    try {
      const { machine, thread } = this.fleet.locate(session.id);
      if (!thread?.asks.some((a) => a.id === item.id)) return;
      if (this.judge(session, item) === 'push') {
        await machine.call('thread.answer', { thread: thread.id, ask: item.id, reply: { decision: 'deny', message: 'Not from here: Vicar merges and pushes by itself once your work is checked. Commit it, do not push, and finish your task.' } });
        return this.note('deny', { thread: session.id, what: item.what, title: item.detail });
      }
      if (!(await reallyInside(machine, thread.cwd, pathsOf(item)))) return this.release(session, item);
      await machine.call('thread.answer', { thread: thread.id, ask: item.id, reply: { decision: 'allow' } }); // once, never "always"
      this.note('allow', { thread: session.id, what: item.what, title: item.detail ?? item.title });
    } catch (err) {
      if (err.code !== 'gone') this.release(session, item);
    } finally {
      this.answering.delete(item.id);
    }
  }

  /** It is yours to answer after all. */
  release(session, item) {
    if (this.jobs.released.has(item.id)) return;
    this.jobs.released.add(item.id);
    this.jobs.save();
    this.tell(session, item);
  }

  async asks(job, item, machine, thread) {
    if (item.state !== 'working') this.set(job, item, { state: 'working', evidence: null });
    const session = this.fleet.describe(machine, thread);
    for (const ask of thread.asks) {
      if (this.jobs.released.has(ask.id)) continue;
      if (!this.keeps(session, ask)) this.release(session, ask);
      else if (ask.kind === 'approval') await this.allow(session, ask);
      else if (item.asked !== ask.id) {
        this.set(job, item, { asked: ask.id });
        this.jobs.wake(job, `ask:${ask.id}`, `[Vicar event] The agent of "${item.title}" (thread ${item.thread}, ask ${ask.id}) asks:\n${quoted(describeAsk(ask))}\nAnswer it with answer_thread from what the user wants, the code and your memory, and note what you assumed with job (id ${job.id}, assumptions). If only the user can know it, ask_user with job ${job.id}.`, tr('{title}: asks something', { title: item.title }));
      } else if (!job.wakes.some((w) => w.key === `ask:${ask.id}`) && !job.needs.length) this.release(session, ask); // it did not answer
    }
  }

  // --- your own threads -----------------------------------------------------------------

  /** Work in a thread of yours that is over and that nobody has checked. */
  async adopt() {
    const since = this.jobs.since ?? Infinity;
    for (const s of this.fleet.sessions({ settled: false })) {
      const { machine, thread } = this.fleet.locate(s.id);
      if (!thread || !this.minds(s.id) || this.watched(s.id) || this.recently(s.id) || this.jobs.ofThread(s.id)) continue;
      if (thread.status !== 'idle' || thread.lastState !== 'done' || !(thread.doneAt > since) || thread.queue?.length || thread.limitedUntil > Date.now() || thread.agents?.length || thread.plan || thread.proposed || Date.now() - thread.doneAt < this.times.settle) continue;
      if (this.jobs.looked[s.id] === thread.doneAt) continue;
      if (this.jobs.busyWith(s.id)) continue;
      // A job had to do with it: new work only once somebody writes there after that, else its
      // rounds would begin anew. Where it was stopped, that has to be you, not the orchestrator.
      const closed = this.jobs.closed[s.id];
      // Once per ended turn, whatever comes of it.
      this.jobs.looked[s.id] = thread.doneAt;
      const { items } = await machine.call('thread.read', { thread: thread.id, limit: 400 });
      const changes = items.filter((i) => i.type === 'changes' && i.at > since);
      const from = Math.max(since, closed?.at ?? 0);
      const fresh = changes.filter((c) => c.at > from);
      // What you asked for since then; the first message says what the thread is about.
      const said = items.filter((i) => i.type === 'user' && !['restart', 'limit'].includes(i.source));
      const words = said.filter((i) => i.at >= from && !(closed?.stopped && !closed.again && i.source === 'orchestrator'));
      const goal = (words.length ? words : said.slice(-1)).map((i) => String(i.show ?? i.text).trim()).join('\n');
      const about = said[0] && said[0].at <= from && words.length ? `\n(The thread began with: ${line(said[0].show ?? said[0].text, 500)})` : '';
      if (!goal || !fresh.length || (closed && !words.length)) {
        this.jobs.save();
        continue;
      }
      const job = this.jobs.create({ title: s.name ?? goal, goal: (goal + about).slice(0, 6000), criteria: [tr('Everything asked for in the task is there and works.')], machineId: machine.id, cwd: thread.cwd, root: s.root, source: 'thread', items: [{ title: s.name ?? goal, prompt: goal, thread: s.id, state: 'checking' }] });
      Object.assign(job.items[0], { base: fresh[0].from, cwd: thread.cwd });
      this.jobs.save();
      this.again = true;
    }
  }

  /** You wrote in this thread, or answered there. */
  touch(session) {
    if (!this.enabled) return;
    this.jobs.touched[session] = Date.now();
    this.jobs.save();
  }

  handsOff(session, off) {
    if (off) {
      this.jobs.off.add(session);
      const found = this.jobs.ofThread(session);
      if (found?.job.source === 'thread') this.stopJob(found.job.id);
    } else this.jobs.off.delete(session);
    this.jobs.save();
  }

  /** A turn of a thread that works for a job is over: the supervisor's business, nothing to report. */
  onEnded(session) {
    const found = this.enabled ? this.jobs.ofThread(session.id) : null;
    if (!found || found.job.merged) return false;
    this.soon();
    return true;
  }

  // --- the orchestrator -------------------------------------------------------------------

  /** Hand over what it should look at. Kept until it did, whatever comes between. */
  deliver() {
    const o = this.orchestrator;
    if (!o) return;
    for (const job of this.jobs.open()) {
      for (const w of [...job.wakes]) {
        if (this.flying.has(w.id)) continue;
        const gone = () => (job.wakes = job.wakes.filter((x) => x !== w));
        if (!o.canReport() || w.tries >= 3) {
          // It cannot look at it. What comes next then is up to code, or to you.
          if (Date.now() - w.at > this.times.patience || w.tries >= 3) {
            gone();
            this.jobs.save();
            this.soon();
          }
          continue;
        }
        this.flying.add(w.id);
        o.notify(w.text, {
          label: w.label,
          job: job.id,
          quiet: true,
          valid: () => this.enabled && !job.over && job.wakes.includes(w),
          settled: (ok) => {
            this.flying.delete(w.id);
            if (ok) gone();
            else if (this.enabled && !o.limited) w.tries += 1;
            this.jobs.save();
            // Not at once again after a failure: with the next tick.
            if (ok) this.soon();
          },
        });
      }
    }
  }

  /** What an event turn about a job may do: only within it. */
  context(jobId) {
    const job = this.enabled ? this.jobs.get(jobId) : null;
    if (!job || job.over) return null;
    const mine = (ref) => {
      try {
        const { id } = this.fleet.resolve(String(ref)).session;
        return job.items.some((i) => i.threads.includes(id));
      } catch {
        return false;
      }
    };
    return {
      id: job.id,
      mine,
      mayAnswer: ({ thread, ask }) => {
        if (!mine(thread)) return false;
        const { thread: t, session } = this.fleet.resolve(String(thread));
        const item = t.asks.find((a) => a.id === ask);
        return Boolean(item) && item.kind === 'question' && this.keeps(session, item);
      },
    };
  }

  /** Something the orchestrator wants to do for a job that needs your yes. */
  propose(jobId, { tool, args, title, detail }) {
    const job = this.jobs.get(jobId);
    this.jobs.need(job, { kind: 'tool', title: `${title}?`, detail, options: [tr('Yes, do it'), tr('No')], data: { tool, args } });
    return 'Not done yet: this needs the user. Vicar asks them, and tells you when they have decided. Go on with what does not depend on it.';
  }

  /** It asks you something about a job. */
  ask(jobId, { text, why, options }) {
    const job = this.jobs.get(jobId);
    if (!this.enabled || !job || job.over) return { ok: false, text: 'Not asked: there is no such open job.' };
    if (job.needs.some((n) => n.kind === 'ask')) return { ok: false, text: 'Not asked: one question about this job is already open.' };
    this.jobs.need(job, { kind: 'ask', title: text, detail: why, options: options.length ? options : [tr('Decide yourself')] });
    return { ok: true, text: 'Asked. Vicar tells you what they say. End your turn here.' };
  }

  /**
   * Everything you say or write passes here, before anything is made of it: a
   * "do not deploy" counts also when the orchestrator overlooks it. About a
   * certain job (`job`, or the one `thread` works for) it holds that one. Else
   * it may mean any that is open, or the next one: each of them asks you before
   * it deploys. So does a job when you want to be asked first, or when what you
   * say about deploying it is no clear go-ahead (words.js). `way`: it answers
   * how the project is deployed, so only a "no" speaks against it. `answers`: the
   * questions it answers, each with its answer; a bare "no" is about those. Gives 'no'
   * or 'ask' when you do not want it to simply go live, else null.
   */
  heard(text, { job = null, thread = null, way = false, answers = null } = {}) {
    // Also in the thread of an agent that a fresh one took over from.
    const about = job ?? (thread && (this.jobs.ofThread(thread)?.job ?? this.jobs.open().find((j) => j.items.some((i) => i.threads?.includes(thread)))));
    if (thread && !about) return null;
    const own = aboutDeploy(text);
    const found = own ?? noToDeploying(answers);
    if (!found || (way && found.how !== 'no')) {
      if (!found && wantsDeploy(text) && (about || this.jobs.no || this.jobs.unclear.length)) {
        if (about) about.wanted = true;
        else Object.assign(this.jobs, { no: null, unclear: [] });
        this.jobs.save();
      }
      return null;
    }
    const said = { text: line(!own || String(text).length > 300 ? found.text : text), at: Date.now() };
    const meant = about ? [about] : this.jobs.open().filter((j) => j.source === 'user');
    if (found.how === 'unclear') {
      // Kept beside `said`, so that it neither replaces a clear word of yours nor
      // stays when it turns out to be the answer to a question (`understood`).
      const others = (list) => (list ?? []).filter((u) => u.text !== said.text);
      for (const j of meant) j.unclear = [...others(j.unclear), said].slice(-5);
      this.jobs.unclear = about ? others(this.jobs.unclear) : [...others(this.jobs.unclear), said].slice(-5);
      this.jobs.save();
      return null;
    }
    for (const j of meant) {
      j.grant = { ...j.grant, deploy: null, push: null }; // an earlier yes no longer counts
      if (about && found.how === 'no') j.hold = { ...j.hold, deploy: true };
      else j.said = said;
      if (isDeploying(j)) this.progress(tr('“{title}” is being deployed already. Stopping the job stops the command.', { title: j.title }), { spoken: true });
    }
    this.jobs.no = about ? null : said;
    this.jobs.save();
    return found.how;
  }

  /**
   * You answered a question about deploying `job`, with the message `said` or a
   * button. heard() took that message for unclear talk about deploying before it
   * was known to be an answer. An answer that lets nothing go releases nothing:
   * "Mike deploys that" may be meant for other jobs as well.
   */
  understood(job, need, pick, said) {
    const words = line(said, Infinity);
    const choice = need.data?.choices?.[pick];
    const drop = (at, is) => at.unclear?.length && (at.unclear = at.unclear.filter((u) => !is(u.text)));
    const everywhere = (is) => [this.jobs, ...this.jobs.open()].forEach((at) => drop(at, is));
    const answered = (text) => words.includes(text);
    if (!choice) return void drop(job, answered); // the command or check in your words is shown to you once more
    if (['skip', 'leave', 'unpushed', 'never'].includes(choice.do)) return;
    everywhere(answered);
    // Said a message earlier: "deploy with make live", which you confirmed now.
    const named = choice.command ?? choice.health;
    if (/\S[\s/]+\S/.test(named ?? '')) everywhere((text) => text.includes(line(named, Infinity)));
  }

  // --- your decisions ------------------------------------------------------------------------

  /** Whether the orchestrator may choose to try again: a few times, then it is yours. New rounds never: 'rounds' was asked by an older Vicar. */
  mayRetry({ job, need }) {
    return this.enabled && !job.over && need.kind !== 'rounds' && Number.isInteger(need.retry) && (job.retried?.[`${need.kind} ${need.item ?? ''}`] ?? 0) < RETRIES;
  }

  /** The orchestrator tries again by itself. It agrees to nothing with that: every check happens anew. */
  async retry(needId) {
    const found = this.jobs.findNeed(needId);
    if (!found || !this.mayRetry(found)) return false;
    const { job, need } = found;
    const key = `${need.kind} ${need.item ?? ''}`;
    job.retried = { ...job.retried, [key]: (job.retried?.[key] ?? 0) + 1 };
    if (!(await this.answer(needId, need.retry, { byItself: true }))) return false;
    this.progress(tr('“{title}”: tried again without asking you.', { title: job.title }));
    return true;
  }

  /**
   * `answer`: the number of an option (0-based), or for a question your own words.
   * `against`: what you said about deploying along with it, as heard() gives it.
   * `said`: the whole message the answer was in.
   * `byItself`: the orchestrator chose to try again, which agrees to nothing.
   * False when it is no longer open.
   */
  async answer(needId, answer, { byItself = false, against = null, said = '' } = {}) {
    const found = this.jobs.findNeed(needId);
    if (!found) return false;
    const { job, need } = found;
    const pick = Number.isInteger(answer) ? answer : need.options.findIndex((o) => o.toLowerCase() === String(answer ?? '').trim().toLowerCase());
    const words = Number.isInteger(answer) ? need.options[answer] : String(answer ?? '').trim();
    if (!words || (pick < 0 && need.kind !== 'ask' && !need.data?.words)) return false;
    if (!this.jobs.settle(job, need)) return false;
    this.note('decided', { job: job.id, need: need.kind, title: need.title, answer: words, ...(byItself ? { by: 'orchestrator' } : {}) });
    if (!byItself) job.retried = {};
    if (pick < 0 || need.kind === 'ask') this.heard(words, { job, way: need.kind === 'deploy', answers: need.kind === 'ask' ? { [need.title]: words } : null });
    if (need.kind === 'deploy') this.understood(job, need, pick, said);
    const item = job.items.find((i) => i.id === need.item);
    this.deciding.add(job);
    try {
      await this.looking;
      await this.decided(job, item, need, pick, words, { byItself, against });
    } catch (err) {
      log.warn(`${job.title}: ${err.message}`);
      if (!job.over) this.jobs.need(job, need); // still open
      throw err;
    } finally {
      this.deciding.delete(job);
      this.soon();
    }
    return true;
  }

  async decided(job, item, need, pick, words, { byItself = false, against = null } = {}) {
    switch (need.kind) {
      case 'merge': {
        if (pick === 1) return this.done(job);
        if (!byItself) job.grant.merge = true;
        await this.finish(job, '');
        return;
      }
      case 'private':
        if (pick === 1) return this.done(job);
        if (pick === 0) {
          job.grant.merge = true;
          job.hold = { ...job.hold, push: true };
        }
        await this.finish(job, '');
        return;
      case 'push':
        if (pick === need.options.length - 1) job.hold = { ...job.hold, push: true };
        // "Push it, but do not deploy" is no yes to a push that deploys: you are asked again, with that said.
        else if (need.data?.doubts && !(need.data.deploys && against)) job.grant.push = need.data.doubts;
        await this.finish(job, '');
        return;
      case 'deploy':
        return void (await this.deployer.decided(job, need, pick, words));
      case 'checks': {
        const machine = this.fleet.get(job.machineId);
        this.actions.allowChecks(machine, need.data.project, pick === 0 ? need.data.commands : need.data.suggested ? null : [], { suggested: need.data.suggested });
        if (pick === 1) job.noChecks = true;
        // The same question of other items is answered with it.
        for (const n of job.needs.filter((x) => x.kind === 'checks')) this.jobs.settle(job, n);
        return this.jobs.save();
      }
      case 'rounds': // asked by an older Vicar
        if (pick === 0) return this.fresh(job, item, listed(item.evidence), { patch: { rounds: 0, last: null } });
        if (pick === 1) return this.accept(job, item);
        return void (await this.stopJob(job.id));
      case 'review':
        if (pick === 2) return void (await this.stopJob(job.id));
        return this.set(job, item, { troubles: 0, moves: 0, checkAt: null, ...(pick === 1 ? { noReviewer: true } : {}) });
      case 'halted':
        if (pick === 1) return void (await this.stopJob(job.id));
        return this.send(job, item, 'Go on where you left off.');
      case 'gone':
        if (pick === 1) return void (await this.stopJob(job.id));
        return this.set(job, item, { state: 'waiting', thread: null, evidence: null, startedAt: null });
      case 'stuck':
        if (pick === 2) return void (await this.stopJob(job.id));
        if (pick === 1) return this.leaveOut(job, item);
        return this.revive(job, item);
      case 'ask':
        job.notes.push(line(`${need.title} ${words}`, 500));
        return this.jobs.wake(job, `answer:${need.id}`, `[Vicar event] You had asked the user about job ${job.id}: "${need.title}" They decided: "${line(words, 1000)}". Pass it on to whom it concerns.`, tr('You decided: {what}', { what: words }));
      case 'tool': {
        const { tool, args } = need.data;
        const res = pick === 0 ? await this.runner.run(tool, args, { turnKind: 'user', approved: true }) : null;
        return this.jobs.wake(job, `answer:${need.id}`, `[Vicar event] For job ${job.id} you wanted: ${need.title} The user said ${pick === 0 ? 'yes' : 'no. Do not try it again; find another way or go on without it'}.${res ? `\nWhat came of it:\n${quoted(res.text.slice(-2500))}` : ''}`, tr('You decided: {what}', { what: `${need.title} ${words}` }));
      }
      default:
    }
  }

  /** Good enough for you, with its defects. */
  async accept(job, item) {
    const { machine, thread } = this.fleet.locate(item.thread);
    const now = thread ? await snapshot(machine, thread.cwd) : null;
    this.set(job, item, { state: 'passed', doneAt: thread?.doneAt, evidence: { ...item.evidence, ok: false, accepted: true, stamp: now && { head: now.head, tree: now.tree } } });
  }

  leaveOut(job, item) {
    // What builds on it cannot go on either.
    const out = new Set([item.id]);
    for (const i of job.items) if (chainOf(job, i).some((c) => out.has(c.id)) || i.merges?.some((m) => out.has(m))) out.add(i.id);
    for (const i of job.items) if (out.has(i.id)) i.state = 'stopped';
    this.jobs.save();
    if (job.items.every((i) => i.state === 'stopped')) this.jobs.end(job, 'stopped');
  }

  /** Check the finished items of a job once more. */
  recheck(job) {
    const items = tipsOf(job).filter((i) => i.state === 'passed');
    for (const i of items) this.set(job, i, { state: 'checking', evidence: null });
    if (items.length) job.asked = false;
    this.soon();
    return items.length;
  }

  // --- what others see --------------------------------------------------------------------------

  note(tool, input) {
    this.audit?.note({ turn: 'ultra', tool: `ultra.${tool}`, input, outcome: 'ok' });
  }

  /** Lines of the snapshot for the orchestrator. */
  lines() {
    if (!this.enabled) return [];
    const out = [];
    for (const job of this.jobs.open()) {
      out.push(`- ${job.id} | ${job.source === 'thread' ? 'check of a thread' : 'job'} "${job.title}" | ${stateOf(job)} | ${job.items.map((i) => `${i.id} "${i.title}" ${describeState(i)}${i.thread ? ` (thread ${i.thread})` : ''}`).join('; ')}`);
      for (const n of job.needs) out.push(`  The user has to decide (need ${n.id} of ${job.id}): ${n.title} [${n.options.join(' / ')}]${this.mayRetry({ job, need: n }) ? `; you may choose "${n.options[n.retry]}" yourself` : ''}`);
    }
    return out.length ? ['Jobs of Ultra:', ...out] : [];
  }

  /** An agent of the job that waits for you says so on the card, too. */
  shown(job) {
    const out = { ...publicJob(job), paused: !this.enabled && !job.over };
    if (job.over) return out;
    for (const i of out.items) if (i.thread && i.state === 'working' && this.asksYou(i.thread)) Object.assign(i, { state: 'asks' });
    if (out.items.some((i) => i.state === 'asks')) out.state = 'needs_you';
    return out;
  }

  asksYou(id) {
    const { machine, thread } = this.fleet.locate(id);
    if (!machine || !thread?.asks?.length) return false;
    const session = this.fleet.describe(machine, thread);
    return thread.asks.some((a) => !this.keeps(session, a));
  }

  publicState() {
    const over = this.jobs.items.filter((j) => j.over).slice(-5);
    return {
      on: this.enabled,
      jobs: [...over, ...this.jobs.open()].map((j) => this.shown(j)),
      kept: this.enabled ? this.fleet.asks().filter((a) => !a.role && this.keeps(a.session, a.item)).map((a) => a.item.id) : [],
      off: [...this.jobs.off],
    };
  }
}
