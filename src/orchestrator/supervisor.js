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
//
// A decision that is yours becomes a "need" of the job (jobs.js) and waits
// for as long as it takes; whatever does not depend on it goes on.

import { EventEmitter } from 'node:events';
import { chainOf, criteriaOf, line, publicJob, stateOf, tipsOf } from './jobs.js';
import { askedOfYou, judge, pathsOf, reallyInside } from './approvals.js';
import { snapshot } from './verify.js';
import { quoted } from './prompt.js';
import { describeAsk } from '../fleet/asks.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const log = logger('ultra');
const TIMES = {
  tick: 60_000,
  soon: 400,
  stall: 10 * 60_000, // no new step
  command: 20 * 60_000, // no new step while a command runs
  silence: 10 * 60_000, // after you wrote in a thread
  settle: 30_000, // after a turn, until the host has noted what it changed
  retry: 2 * 60_000, // after an error, then twice that
  patience: 30 * 60_000, // for the orchestrator to look at something, then it goes on without it
};
const AT_ONCE = 3;
const MAX_ROUNDS = 3;
const MAX_RETRIES = 2;
const MAX_WAKES = 3;
const FULL = 90; // percent of a usage limit after which nothing new starts

const RULES = `Rules for this work:
- Stay in this folder. Change only what the task needs.
- Commit your work on the branch you are on, with clear messages. Do not switch branches.
- Do not push, publish, deploy, merge into other branches, delete data, change systems outside of this folder or send messages to anybody. If the task seems to need that, say so in your answer.
- Do not weaken, skip or delete tests to make them pass.
- Run the project's tests before you say that you are done.
- Your result is checked independently afterwards: the tests are run again and another agent reviews every criterion. Say plainly what is not done or uncertain.`;

export class Supervisor extends EventEmitter {
  /**
   * @param {object} o
   * @param {(session: string) => boolean} [o.watched]  whether you have that thread open right now
   * @param {(session: object, item: object) => void} [o.tell]  an ask that is yours after all
   */
  constructor({ settings, fleet, jobs, tasks, runner, verifier, worktrees, actions, usage = null, audit = null, watched = () => false, tell = () => {}, times = {} }) {
    super();
    Object.assign(this, { settings, fleet, jobs, tasks, runner, verifier, worktrees, actions, usage, audit, watched, tell });
    this.times = { ...TIMES, ...times };
    this.orchestrator = null; // set by app.js
    this.seen = new Map(); // thread -> { sig, at, wakes }: its last sign of life
    this.checks = new Map(); // "job item" -> AbortController of a check that runs
    this.flying = new Set(); // wakes that wait in the orchestrator's queue
    this.starting = new Set(); // items whose thread is being made
    this.answering = new Set(); // asks that are being answered
    this.deciding = new Set(); // jobs with a decision of yours being carried out: nothing else happens to them
    this.finishing = new Set();
    this.active = false;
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
  }

  stop() {
    this.active = false;
    clearInterval(this.timer);
    clearTimeout(this.soonTimer);
    for (const c of this.checks.values()) c.abort();
  }

  /** You flipped the switch. */
  switched() {
    if (this.enabled && !this.jobs.since) {
      this.jobs.since = Date.now();
      this.jobs.save();
    } else if (!this.enabled && this.jobs.since) {
      this.jobs.since = null;
      this.jobs.save();
      for (const c of this.checks.values()) c.abort();
    }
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
    if (!this.active || !this.enabled) return Promise.resolve();
    if (this.looking) return ((this.again = true), this.looking);
    this.looking = (async () => {
      do {
        this.again = false;
        this.verifier.sweep();
        for (const a of this.fleet.asks()) if (!a.role && a.item.kind === 'approval' && this.keeps(a.session, a.item)) await this.allow(a.session, a.item);
        for (const job of this.jobs.open()) await this.step(job).catch((err) => log.warn(`${job.title}: ${err.message}`));
        await this.adopt().catch((err) => log.warn(err.message));
        this.deliver();
      } while (this.again && this.active && this.enabled);
    })().finally(() => (this.looking = null));
    return this.looking;
  }

  // --- a job ------------------------------------------------------------------------

  async step(job) {
    for (const item of [...job.items]) {
      if (!this.enabled || job.over || this.deciding.has(job)) return;
      await this.stepItem(job, item).catch((err) => log.warn(`${job.title}, ${item.title}: ${err.message}`));
    }
    if (job.over || this.deciding.has(job) || job.needs.length || !job.items.some((i) => i.state !== 'stopped')) return;
    if (!job.items.every((i) => i.state === 'passed' || i.state === 'stopped')) return;
    await this.allPassed(job);
  }

  needs(job, item) {
    return job.needs.some((n) => n.item === item.id && n.kind !== 'tool' && n.kind !== 'ask');
  }

  set(job, item, patch) {
    Object.assign(item, patch);
    job.updatedAt = Date.now();
    this.jobs.save();
  }

  async stepItem(job, item) {
    if (item.state === 'stopped' || this.needs(job, item)) return;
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
    return this.jobs.open().filter((j) => j.source === 'user').flatMap((j) => j.items.filter((i) => (i.state === 'working' || i.state === 'checking') && !this.needs(j, i))).length + this.starting.size;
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
        if (!own) {
          // No repository, or nothing committed yet: right in the folder, one after the other.
          if (job.items.some((i) => i !== item && ['working', 'checking', 'needs_you'].includes(i.state))) return;
          base = now?.tree ?? null;
        }
      }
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

  promptFor(job, item, findings = null) {
    const criteria = item.kind === 'work' && item.criteria.length ? item.criteria : criteriaOf(job, item);
    const parts = [
      item.prompt,
      job.items.length > 1 && item.kind === 'work' ? `This is one part of a larger job: ${job.goal}\nOther parts are done by other agents; do only yours.` : null,
      item.after && item.kind === 'work' ? 'It builds on what is already committed on this branch.' : null,
      criteria.length ? `It is done when:\n${criteria.map((c) => `- ${c}`).join('\n')}` : null,
      job.notes.length ? `Decided by the user meanwhile: ${job.notes.join('; ')}` : null,
      findings ? `Another agent already worked on this here; its work is in this folder. A check found that this is still wrong:\n${findings}\nLook for the cause yourself instead of repeating what was tried.` : null,
      RULES,
    ];
    return parts.filter(Boolean).join('\n\n');
  }

  // --- while it works ---------------------------------------------------------------

  /** No new step for long, or the same thing failing again and again. */
  async watch(job, item, machine, thread) {
    const { items } = await machine.call('thread.read', { thread: thread.id, limit: 8 });
    const last = items.at(-1);
    const sig = [last?.id, last?.status, (last?.text ?? last?.output ?? '').length, thread.agents?.map((a) => a.last).join('|')].join(':');
    const known = this.seen.get(item.thread);
    if (known?.sig !== sig) this.seen.set(item.thread, { sig, at: Date.now(), wakes: known?.wakes ?? 0, moves: (known?.moves ?? 0) + 1 });
    const now = this.seen.get(item.thread);
    if (now.moves > 3 && now.wakes) Object.assign(now, { wakes: 0, moves: 0 }); // it goes on again
    const command = items.some((i) => i.type === 'tool' && i.kind === 'command' && i.status === 'running');
    const failing = items.filter((i) => i.type === 'tool').slice(-3);
    const loop = failing.length === 3 && failing.every((i) => i.status === 'error' && i.title === failing[0].title && i.detail === failing[0].detail);
    if (!loop && Date.now() - now.at < (command ? this.times.command : this.times.stall)) return;
    if (now.loop === failing[2]?.id && loop) return; // told already
    Object.assign(now, { at: Date.now(), wakes: now.wakes + 1, moves: 0, loop: loop ? failing[2].id : null });
    if (now.wakes > MAX_WAKES) return this.stuck(job, item, tr('“{title}” does not get anywhere', { title: item.title }), '');
    const what = loop ? `fails with the same step three times in a row: ${line(failing[0].title, 200)}` : `has not taken a new step for ${Math.round((command ? this.times.command : this.times.stall) / 60_000)} minutes${command ? ' while a command runs' : ''}`;
    this.jobs.wake(job, `stall:${item.id}:${Date.now()}`, `[Vicar event] The agent of "${item.title}" (thread ${item.thread}) ${what}. Read the thread and get it going: send_message with now for a hint, or interrupt_thread and then send_message with another way. If only the user can solve it, ask_user with job ${job.id}.`, tr('{title}: no progress, looking into it', { title: item.title }));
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
    this.stuck(job, item, title, '');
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
    const mark = thread.doneAt ?? null;
    this.seen.delete(item.thread);
    try {
      await machine.call('thread.send', { thread: thread.id, text, source: 'orchestrator', taskId: task.id });
      this.set(job, item, { ...patch, state: 'working', evidence: null, mark });
    } catch (err) {
      this.tasks.drop(task.id);
      throw err;
    }
  }

  stuck(job, item, title, detail) {
    this.jobs.need(job, { kind: 'stuck', item: item.id, title: `${title}. ${tr('How does it go on?')}`, detail, options: [tr('Try again with a fresh agent'), tr('Leave it out'), tr('Stop the job')] });
  }

  // --- checking ---------------------------------------------------------------------

  check(job, item) {
    const key = `${job.id} ${item.id}`;
    if (this.checks.has(key) || this.checks.size >= AT_ONCE) return; // asked again when one is over
    const abort = new AbortController();
    this.checks.set(key, abort);
    this.runs = this.verifier
      .verify(job, item, { signal: abort.signal })
      .then((r) => !abort.signal.aborted && !job.over && item.state === 'checking' && this.checked(job, item, r))
      .catch((err) => {
        if (abort.signal.aborted || job.over) return;
        log.warn(`${job.title}, ${item.title}: ${err.message}`);
        const troubles = (item.troubles ?? 0) + 1;
        this.set(job, item, { troubles, checkAt: Date.now() + this.times.retry });
        if (troubles >= 2) this.jobs.need(job, { kind: 'review', item: item.id, title: tr('“{title}” could not be checked. What now?', { title: item.title }), detail: err.message, options: [tr('Try again'), tr('Go on without an independent review'), tr('Stop the job')] });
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
      if (moves >= 3) this.jobs.need(job, { kind: 'review', item: item.id, title: tr('“{title}” could not be checked. What now?', { title: item.title }), detail: tr('Its files keep changing during the check.'), options: [tr('Try again'), tr('Go on without an independent review'), tr('Stop the job')] });
      return;
    }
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
    this.note('check', { job: job.id, item: item.title, ok: r.ok, level: r.level, findings: r.findings.map((f) => f.key) });
    if (r.ok) {
      job.asked = false;
      return this.set(job, item, { state: 'passed', evidence: r, troubles: 0, moves: 0, doneAt: thread?.doneAt });
    }
    if (this.yours(job, item)) return this.set(job, item, { found: r });
    // It goes back to its agent. The same thing again, or a cold cache: somebody new looks at it.
    const rounds = item.rounds + 1;
    const again = r.findings.some((f) => item.last?.includes(f.key));
    const last = r.findings.map((f) => f.key);
    if (rounds > MAX_ROUNDS) {
      this.set(job, item, { evidence: r, last });
      return void this.jobs.need(job, { kind: 'rounds', item: item.id, title: tr('“{title}” still has defects after {n} rounds. What now?', { title: item.title, n: MAX_ROUNDS }), detail: r.findings.map((f) => f.text).join('\n\n'), options: [tr('Try again'), tr('Accept it as it is'), tr('Stop the job')] });
    }
    const cold = thread?.cache?.until <= Date.now() && thread.context?.used > 20_000;
    const findings = quoted(r.findings.map((f, i) => `${i + 1}. ${f.text}`).join('\n'));
    this.set(job, item, { rounds, last, evidence: r, troubles: 0 });
    if (again || cold) return this.fresh(job, item, findings);
    await this.send(job, item, `An independent check of your work found that it is not done yet:\n${findings}\n\nFix the causes, not the symptoms, and check it yourself before you answer. If a point is wrong, prove it. The rules from the beginning still hold.`);
  }

  /** A new agent takes over in the same folder. */
  async fresh(job, item, findings) {
    const { machine, thread } = this.fleet.locate(item.thread);
    const cwd = thread?.cwd ?? item.cwd ?? job.cwd;
    const id = await this.runner.startForJob({ agent: item.agent ?? thread?.agent ?? 'default', folder: cwd, machine: job.machineId, title: item.title, prompt: this.promptFor(job, item, findings) });
    this.set(job, item, { state: 'working', evidence: null, thread: id, threads: [...item.threads, id], cwd, mark: null, retries: 0, retryAt: null });
    if (thread && job.source === 'user') machine.call('thread.update', { thread: thread.id, settled: true }).catch(() => {});
  }

  // --- the end of a job ---------------------------------------------------------------

  /** Tips with something to merge: [{ item, copy }]. */
  results(job) {
    return tipsOf(job)
      .map((item) => ({ item, copy: job.source === 'user' ? this.worktrees.of(job.machineId, item.cwd ?? '') : null }))
      .filter(({ item, copy }) => copy && item.evidence?.stamp?.head && item.evidence.stamp.head !== copy.base);
  }

  async allPassed(job) {
    const results = this.results(job);
    if (results.length > 1) {
      // Each part is fine on its own; whether they are together is another question.
      const [first, ...others] = results;
      this.jobs.add(job, [{ title: tr('Bring it together'), kind: 'integrate', after: first.item.id, merges: others.map((o) => o.item.id), prompt: `Merge these branches into the branch you are on, one after the other: ${others.map((o) => o.copy.branch).join(', ')}. Solve conflicts so that what each of them does still works, and fix what only breaks through the combination. The whole job: ${job.goal}` }]);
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
      return `- ${i.title} (thread ${i.thread}): ${e.accepted ? 'accepted by the user with open defects' : 'checked'}, ${e.files === null ? 'no git' : e.files ? `${e.files} files changed` : 'NO files changed'}, ${e.checks?.length ? `${e.checks.length} checks passed` : 'no test run'}, ${e.reviewers?.length ? `reviewed by ${e.reviewers.map((r) => r.agent).join(' and ')}` : 'not reviewed'}`;
    });
    return `[Vicar event] All parts of job ${job.id} "${job.title}" are checked:\n${about.join('\n')}\nCompare with what the user asked for: ${job.goal.slice(0, 1500)}\nWhere no files changed, read the agent's answer first: it is the result, and nobody has judged it. Is something missing, add items to the job. Else call finish_job with the summary for the user: outcome first, then what changed and what is open. Not in it: whether it is merged, and the assumptions. Vicar adds both, and the merge is decided only after your summary. Only if an assumption turned out wrong, say so.`;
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
    }
  }

  async complete(job, summary) {
    if (summary) job.summary = String(summary).trim().slice(0, 4000);
    if (job.over) return 'This job is over already.';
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
    if (!job.grant.merge) {
      this.jobs.need(job, { kind: 'merge', title: tr('“{title}” is done and checked. Merge it into {branch}?', { title: job.title, branch: copy.from ?? '?' }), detail: [job.summary, this.proof(item)].filter(Boolean).join('\n\n'), options: [tr('Merge'), tr('Leave it on its branch')] });
      this.jobs.save();
      return 'Everything is checked. The merge needs a yes; Vicar has asked the user with your summary. Say nothing more.';
    }
    return this.merge(job, item, copy);
  }

  async merge(job, item, copy) {
    const machine = this.fleet.get(job.machineId);
    const r = await this.worktrees.merge(machine, copy, { head: item.evidence.stamp.head, message: `${job.title}\n\nMerge branch '${copy.branch}'` });
    this.note('merge', { job: job.id, branch: copy.branch, into: copy.from, ...(r.merged ? { commit: r.merged.slice(0, 12) } : { why: r.why }) });
    if (r.merged) {
      job.merged = { into: copy.from, commit: r.merged };
      this.done(job);
      return 'Merged and finished. Vicar tells the user with your summary; say nothing more.';
    }
    if (r.why === 'behind' && (job.updates ?? 0) < MAX_ROUNDS) {
      // Conflicts are solved in the copy, never in your project, and the result is checked anew.
      const target = (await snapshot(machine, copy.root))?.head;
      job.updates = (job.updates ?? 0) + 1;
      const [made] = this.jobs.add(job, [{ title: tr('Up to date with {branch}', { branch: copy.from }), kind: 'update', after: item.id, prompt: `The branch ${copy.from} got new commits meanwhile. Merge it into the branch you are on. Solve conflicts so that both sides still work, and fix what breaks through the combination. The job this branch is for: ${job.goal}` }]);
      Object.assign(made, { target, base: target });
      job.asked = false;
      this.jobs.save();
      this.soon();
      return 'The project has new commits. They are merged into the copy first, then everything is checked once more.';
    }
    this.jobs.need(job, { kind: 'merge', title: tr('“{title}” could not be merged into {branch}. Try again?', { title: job.title, branch: copy.from ?? '?' }), detail: r.text, options: [tr('Try again'), tr('Leave it on its branch')] });
    return `Not merged: ${r.text} The user is asked. Say nothing more.`;
  }

  /** What was checked, in words for you. */
  proof(item) {
    const e = item.evidence;
    if (!e) return '';
    return [
      e.accepted ? tr('You accepted it with open defects.') : null,
      e.files === null ? null : tr('{n} files changed', { n: e.files }),
      e.checks.length ? tr('Checks passed: {names}', { names: e.checks.map((c) => c.name).join(', ') }) : tr('Checked without a test run'),
      e.reviewers.length ? tr('Reviewed independently, {n} criteria met', { n: e.criteria.length }) : e.level === 'light' ? null : tr('Not reviewed independently'),
      e.notes.includes('pushed') ? tr('Careful: the agent pushed its branch, although it was told not to.') : null,
    ].filter(Boolean).join(' · ');
  }

  done(job) {
    const tip = tipsOf(job).findLast((i) => i.evidence);
    const quiet = job.source === 'thread' && !job.items.some((i) => i.rounds);
    this.jobs.end(job, 'done');
    if (job.source === 'user') this.settle(job);
    const kept = !job.merged && job.source === 'user' ? this.results(job)[0]?.copy.branch : null;
    this.emit('done', {
      job,
      quiet,
      text: [
        job.summary || (job.source === 'thread' ? tr('“{title}” is checked.', { title: job.title }) : tr('“{title}” is done.', { title: job.title })),
        [tip ? this.proof(tip) : null, job.merged ? tr('Merged into {branch}', { branch: job.merged.into }) : kept ? tr('It is on the branch {branch}', { branch: kept }) : null].filter(Boolean).join(' · '),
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
    for (const item of job.items) {
      this.checks.get(`${job.id} ${item.id}`)?.abort();
      const { machine, thread } = this.fleet.locate(item.thread ?? '');
      if (thread && job.source === 'user' && thread.status !== 'idle') await machine.call('thread.interrupt', { thread: thread.id }).catch(() => {});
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
    if (item.kind === 'approval') return judge(item, { cwd: session.cwd, copy: Boolean(this.worktrees.of(session.machineId, session.cwd)) }) === 'ok';
    return Boolean(own) && !askedOfYou(item);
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
      // Made for a job of yours: that one checked it. Yours only once you write there after its end.
      const made = this.jobs.madeFor(s.id);
      if (made && !made.over) continue;
      // Once per ended turn, whatever comes of it.
      this.jobs.looked[s.id] = thread.doneAt;
      const { items } = await machine.call('thread.read', { thread: thread.id, limit: 400 });
      const changes = items.filter((i) => i.type === 'changes' && i.at > since);
      const last = this.jobs.items.findLast((j) => j.source === 'thread' && j.items[0].thread === s.id);
      const from = Math.max(since, last?.createdAt ?? 0, made?.endedAt ?? 0);
      const fresh = changes.filter((c) => c.at > from);
      // What you asked for since then; the first message says what the thread is about.
      const said = items.filter((i) => i.type === 'user' && !['restart', 'limit'].includes(i.source));
      const words = said.filter((i) => i.at > from);
      const goal = (words.length ? words : said.slice(-1)).map((i) => String(i.show ?? i.text).trim()).join('\n');
      const about = said[0] && said[0].at <= from && words.length ? `\n(The thread began with: ${line(said[0].show ?? said[0].text, 500)})` : '';
      if (!goal || !fresh.length || (made && !words.length)) {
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
    if (!this.enabled || !this.jobs.ofThread(session.id)) return false;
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

  // --- your decisions ------------------------------------------------------------------------

  /** `answer`: the number of an option (0-based), or for a question your own words. False when it is no longer open. */
  async answer(needId, answer) {
    const found = this.jobs.findNeed(needId);
    if (!found) return false;
    const { job, need } = found;
    const pick = Number.isInteger(answer) ? answer : need.options.findIndex((o) => o.toLowerCase() === String(answer ?? '').trim().toLowerCase());
    const words = Number.isInteger(answer) ? need.options[answer] : String(answer ?? '').trim();
    if (!words || (pick < 0 && need.kind !== 'ask')) return false;
    if (!this.jobs.settle(job, need)) return false;
    this.note('decided', { job: job.id, need: need.kind, title: need.title, answer: words });
    const item = job.items.find((i) => i.id === need.item);
    this.deciding.add(job);
    try {
      await this.looking;
      await this.decided(job, item, need, pick, words);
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

  async decided(job, item, need, pick, words) {
    switch (need.kind) {
      case 'merge': {
        if (pick === 1) return this.done(job);
        job.grant.merge = true;
        await this.finish(job, '');
        return;
      }
      case 'checks': {
        const machine = this.fleet.get(job.machineId);
        this.actions.allowChecks(machine, need.data.project, pick === 0 ? need.data.commands : need.data.suggested ? null : [], { suggested: need.data.suggested });
        if (pick === 1) job.noChecks = true;
        // The same question of other items is answered with it.
        for (const n of job.needs.filter((x) => x.kind === 'checks')) this.jobs.settle(job, n);
        return this.jobs.save();
      }
      case 'rounds':
        if (pick === 0) return this.set(job, item, { rounds: 0, last: null }), this.fresh(job, item, quoted((item.evidence?.findings ?? []).map((f) => f.text).join('\n')));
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
        this.set(job, item, { retries: 0, retryAt: null, plan: null });
        this.seen.delete(item.thread);
        if (!item.thread) return;
        {
          const { machine, thread } = this.fleet.locate(item.thread);
          if (thread && thread.status !== 'idle') await machine.call('thread.interrupt', { thread: thread.id });
        }
        return this.fresh(job, item, quoted('The agent before you got stuck.'));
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
      out.push(`- ${job.id} | ${job.source === 'thread' ? 'check of a thread' : 'job'} "${job.title}" | ${stateOf(job)} | ${job.items.map((i) => `${i.id} "${i.title}" ${i.state}${i.thread ? ` (thread ${i.thread})` : ''}`).join('; ')}`);
      for (const n of job.needs) out.push(`  The user has to decide (need ${n.id} of ${job.id}): ${n.title} [${n.options.join(' / ')}]`);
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
