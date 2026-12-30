// Bringing a checked result into the project, step by step: merge, push,
// deploy, as far as you wanted. It stops at the first thing that is not plain
// and says why; nothing is tried again by itself, and nothing goes by force.
//
//   merge   only the state that was checked. Did the project move on, its new
//           commits come into the copy first and the checks run again
//   push    a plain push of that merge (fleet/autopush.js), never with something
//           private in it. Commits of others that would go along, and a
//           pipeline it would set off, are shown to you first
//   deploy  the command of the project, once you allowed it, run once by the
//           host and noted before it begins. After a restart of Vicar the
//           outcome is read from the thread; the command never runs again
//
// "Always for this project" (Actions `always`) lets a result go that far by
// itself, if checks ran and passed, nothing is open and nobody else's commits go along.

import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { pushPrepared, preparePush, pushTarget } from '../fleet/autopush.js';
import { inGit, sameStamp, snapshot } from '../fleet/changes.js';
import { shFolder, shQuote } from '../shell.js';
import { openPoints } from '../../web/js/results.js';
import { tr } from '../../web/js/i18n.js';
import { logger } from '../log.js';

const log = logger('land');
export const STEPS = ['merge', 'push', 'deploy'];
const HEALTH_MS = 90_000; // how long a service may take to answer
const LONG = 1000; // entries of a thread that are looked through for the command

/** Something is in the way. `more`: { conflict } or { ask }, for the card. */
class Stop extends Error {
  constructor(message, more = {}) {
    super(message);
    this.more = more;
  }
}

/** Whether that address answers: prints "untrusted" when only its certificate is the problem, which a name in the address would make unsafe to pass over. */
const askAddress = (url) =>
  [
    `u=${shQuote(url)}`,
    'e=$(curl -fsS -o /dev/null -m 10 -- "$u" 2>&1) && exit 0',
    'c=$?',
    ...(/^https:\/\/[^/?#]*@/i.test(url) ? [] : ['case $c in 51|60) e=$(curl -kfsS -o /dev/null -m 10 -- "$u" 2>&1) && { printf untrusted; exit 0; }; c=$?;; esac']),
    'printf "%s\\n" "$e" >&2',
    'exit $c',
  ].join('\n');

const tail = (text) => String(text ?? '').trim().slice(-2000);

/** How far the results of a project can go: 'merge', 'push' with a remote, 'deploy' when it says how. */
export async function waysOut(machine, root, actions) {
  const [target, way] = await Promise.all([pushTarget(machine, root).catch(() => null), actions.deployment(machine, root).catch(() => null)]);
  return { to: ['merge', ...(target ? ['push'] : []), ...(way && !way.none && (way.ways.length || way.suggested || way.unclear) ? ['deploy'] : [])], always: way?.always ?? null };
}

/** A push of what lies in a folder, for a command you agreed to: looked at like every other one. */
export async function pushFolder(machine, dir, { branch = null } = {}) {
  const p = await preparePush(machine, dir, { branch: branch ?? '' });
  const no = { none: 'The project has no remote.', pushed: 'Everything is pushed already.', behind: 'Not pushed: the server has commits that are not here.' }[p.state];
  if (no) return no;
  if (p.findings.length || p.unread.length) return `Not pushed. ${leakText(p)}`;
  await pushPrepared(machine, dir, p);
  return `Pushed to ${p.remote}/${p.branch}: ${p.unchecked.length} commits.${p.deploys.length ? ` That sets off ${p.deploys.join(', ')}.` : ''}`;
}

const leakText = (p) => [p.findings.length ? tr('Something private is in the commits:') : tr('Not everything in the commits could be looked into:'), ...(p.findings.length ? p.findings : p.unread).map((f) => `- ${f}`)].join('\n');

export class Land extends EventEmitter {
  constructor({ fleet, tasks, worktrees, actions, gate, poll = 2000, healthMs = HEALTH_MS }) {
    super();
    Object.assign(this, { fleet, tasks, worktrees, actions, gate, poll, healthMs });
    this.lines = new Map(); // project -> its last landing, so that one follows the other
    this.over = false;
  }

  stop() {
    this.over = true;
  }

  /** What is being landed when a thread's folder is asked for. */
  place(session) {
    const { machine, thread } = this.fleet.locate(session);
    const task = this.tasks.of(session);
    const copy = machine && thread && this.worktrees.of(machine.id, thread.cwd);
    return { machine, thread, task, copy };
  }

  /**
   * Begin; it goes on in the background and tells by events: 'landed', 'stopped'.
   * `commits`: the newest of the commits you were shown and said yes to. `command`: the deployment you said yes to.
   */
  async start(session, to, { commits = null, command = null, always = false } = {}) {
    const { machine, thread, task, copy } = this.place(session);
    if (!STEPS.includes(to)) throw new Error(`to: ${STEPS.join(' | ')}`);
    if (!machine || !thread) throw new Error(tr('That machine is not connected.'));
    if (!task?.gate?.at || !task.gate.files || !copy?.from) throw new Error(tr('There is no checked result here that could go into the project.'));
    if (thread.status !== 'idle' || task.land?.step) throw new Error(tr('It is still at work.'));
    if (command) {
      this.actions.allowDeploy(machine, await this.actions.deployment(machine, copy.root), command);
      if (task.land?.step) return; // pressed twice
    }
    const { merged, pushed, deploys } = task.land ?? {};
    this.set(task, { merged, pushed, deploys, to, step: 'merge', ...(commits ? { commits } : {}), ...(always ? { always } : {}) });
    this.go(session, task);
  }

  /** After a check: on by itself, where you wanted that for this project. */
  async byItself(session) {
    const { machine, task, copy } = this.place(session);
    const gate = task?.gate;
    if (!copy || !gate?.files || gate.ask || openPoints(gate).length || !gate.checks.length || gate.checks.some((c) => c.flaky)) return false;
    const { always } = this.actions.of(machine.id, copy.root) ?? {};
    if (!always) return false;
    await this.start(session, always, { always: true });
    return true;
  }

  /** What a restart of Vicar cut off. */
  resume(machineId) {
    for (const task of this.tasks.items) if (task.land?.step && task.sessionId.startsWith(`${machineId}/`) && this.tasks.of(task.sessionId) === task) this.go(task.sessionId, task);
  }

  set(task, land) {
    this.tasks.set(task.id, { land });
  }

  go(session, task) {
    const { machine, copy } = this.place(session);
    if (!copy) return this.set(task, { ...task.land, step: undefined, error: tr('Its copy of the project is gone.') });
    const key = `${machine.id} ${copy.root}`;
    const run = (this.lines.get(key) ?? Promise.resolve()).then(() => this.run(session, task, machine, copy));
    this.lines.set(key, run);
    run.finally(() => this.lines.get(key) === run && this.lines.delete(key));
  }

  async run(session, task, machine, copy) {
    const to = (patch) => {
      if (this.over) throw new Error('over');
      this.set(task, { ...task.land, ...patch });
    };
    try {
      if (!task.land.merged) {
        to({ step: 'merge' });
        const merged = await this.merge(session, task, machine, copy);
        this.tasks.set(task.id, { merges: [...(task.merges ?? []), { commit: merged, head: task.gate.head, since: copy.base }].slice(-20) });
        to({ merged: { into: copy.from, commit: merged } });
      }
      if (task.land.to !== 'merge' && !task.land.pushed) {
        to({ step: 'push' });
        await this.push(task, machine, copy, to);
      }
      if (task.land.to === 'deploy' && !task.land.deployed) {
        to({ step: 'deploy' });
        await this.deploy(session, task, machine, copy, to);
      }
      const { step, commits, run, always, ...land } = task.land;
      this.set(task, { ...land, at: Date.now() });
      this.emit('landed', { session, task });
    } catch (err) {
      if (this.over) return;
      log.info(`${session}: ${err.message}`);
      const { step, commits, always, ...land } = task.land;
      this.set(task, { ...land, failed: step, ...(err.more?.ask ? err.more : { error: err.message, ...err.more }) });
      this.emit('stopped', { session, task });
    }
  }

  // --- merge ------------------------------------------------------------------------

  async merge(session, task, machine, copy) {
    const { thread } = this.fleet.locate(session);
    await this.worktrees.restore(machine, thread.cwd);
    for (let i = 0; i < 3; i++) {
      const same = sameStamp(await snapshot(machine, copy.path), task.gate);
      const r = !same ? { why: 'moved' } : await this.worktrees.merge(machine, copy, { head: task.gate.head, message: `Merge ${copy.branch}: ${thread.title ?? task.text.slice(0, 60)}` });
      if (r.merged) return r.merged;
      if (r.why === 'behind') await this.bringIn(machine, copy);
      else if (r.why !== 'moved') throw new Stop(r.text);
      // Another state than the one that was checked.
      const gate = await this.gate.run(session, { back: false, look: false });
      if (!gate) throw new Stop(tr('Its agent went on meanwhile.'));
      if (openPoints(gate).length) throw new Stop(tr('With the new commits of the project the checks no longer pass.'));
    }
    throw new Stop(tr('The project changes too often right now.'));
  }

  async bringIn(machine, copy) {
    const from = shQuote(`refs/heads/${copy.from}`);
    await inGit(machine, copy.path, `git merge -q --no-edit ${from} || { git diff --name-only --diff-filter=U; git merge --abort; false; }`).catch((err) => {
      throw new Stop(tr('The project has new commits that do not fit together with this work.'), { conflict: err.message });
    });
  }

  // --- push --------------------------------------------------------------------------

  async push(task, machine, copy, to) {
    const { land } = task;
    const p = await preparePush(machine, copy.root, { head: land.merged.commit, branch: copy.from, checked: task.merges ?? [] });
    if (p.state === 'none') {
      if (land.to === 'push') throw new Stop(tr('The project has no remote to push to.'));
      return;
    }
    if (p.state === 'behind') throw new Stop(tr('The server has commits that are not here yet. Bring them in first.'));
    if (p.state === 'ready') {
      if (p.findings.length || p.unread.length) throw new Stop(leakText(p));
      const surprise = land.to === 'push' && p.deploys.length > 0;
      if ((p.unchecked.length || surprise) && land.commits !== p.head) throw new Stop('', { ask: { kind: 'push', head: p.head, commits: p.unchecked.slice(0, 50), deploys: p.deploys } });
      await pushPrepared(machine, copy.root, p);
    }
    to({ pushed: `${p.remote}/${p.branch}`, deploys: p.deploys });
  }

  // --- deploy ------------------------------------------------------------------------

  async deploy(session, task, machine, copy, to) {
    if (!task.land.run) {
      const way = await this.actions.deployment(machine, copy.root);
      if (way.none) throw new Stop(tr('The project says that it is not deployed.'));
      if (way.unclear) throw new Stop(way.unclear);
      if (!way.ways.length && task.land.deploys?.length) return to({ deployed: 'unknown' }); // the push does it
      const [chosen] = way.ways;
      if (way.ways.length !== 1 || !chosen.allowed) throw new Stop('', { ask: { kind: 'deploy', commands: way.ways.map((w) => w.command), suggested: way.suggested } });
      const thread = session.slice(machine.id.length + 1);
      const { items } = await machine.call('thread.read', { thread, limit: LONG });
      const run = { command: chosen.command, health: chosen.health ?? '', before: items.filter((i) => i.action).map((i) => i.id) };
      to({ run });
      await machine.call('thread.run', { thread, name: tr('Deploy'), command: run.command, dir: copy.root }).then(({ id }) => to({ run: { ...run, item: id } }), (err) => log.warn(err.message));
    }
    const { command, health, cut } = await this.outcome(session, task, to);
    if (cut && !health) return to({ deployed: 'unknown', note: tr('the command was cut off') });
    if (health) {
      const untrusted = await this.answers(machine, copy.root, health);
      if (untrusted) to({ note: tr('its certificate is not trusted') });
    }
    // It answers, but whether that is the new version nobody can say.
    to({ deployed: cut ? 'unknown' : true });
    log.info(`${copy.root} on ${machine.label} deployed with ${command}`);
  }

  /** What became of the command that was started: from the thread it runs in, however often Vicar or the connection goes away meanwhile. */
  async outcome(session, task, to) {
    const { run } = task.land;
    let { item } = run;
    for (; ; await sleep(this.poll)) {
      if (this.over) throw new Error('over');
      const { machine, threadId, thread } = this.fleet.locate(session);
      if (!machine) continue;
      if (!thread) throw new Stop(tr('The thread it ran in is gone, and with it what became of the command.'));
      let now;
      try {
        if (!item) {
          // Started, but no answer came: is it there?
          const { items } = await machine.call('thread.read', { thread: threadId, limit: LONG });
          item = items.findLast((i) => i.action && i.detail === run.command && !run.before.includes(i.id))?.id;
          if (!item) throw new Stop(tr('The command did not begin.'));
          to({ run: { ...run, item } });
        }
        now = await machine.call('thread.item', { thread: threadId, item });
      } catch (err) {
        if (err instanceof Stop) throw err;
        continue; // the connection
      }
      if (!now) throw new Stop(tr('What became of the command is not recorded any more.'));
      if (now.status === 'running') continue;
      if (now.status === 'done' && !now.code) return run;
      // Without an exit code its host went down under it, as it may when Vicar deploys itself.
      if (now.status === 'stopped' && now.code === undefined) return { ...run, cut: true };
      throw new Stop(`${now.status === 'stopped' ? tr('The command was stopped.') : tr('The command failed (exit code {code}).', { code: now.code ?? '?' })}\n${tail(now.output)}`);
    }
  }

  /** Whether the service runs afterwards; it may need a moment. Gives whether its certificate is not trusted. */
  async answers(machine, root, health) {
    const address = /^https?:\/\/[^\s"'<>]+$/.test(health);
    const script = address ? askAddress(health) : `cd ${shFolder(root)} || exit 1\n{ ${health}\n} 1>&2`; // what it says is the error, when it fails
    for (const until = Date.now() + this.healthMs; ; await sleep(this.poll)) {
      if (this.over) throw new Error('over');
      const r = await machine.exec(script, { timeoutMs: 30_000 }).then((out) => ({ untrusted: address && out === 'untrusted' }), (err) => ({ error: err.message || '?' }));
      if (!r.error) return r.untrusted;
      if (Date.now() > until) throw new Stop(`${tr('The service does not answer as it should after the deployment:')}\n${health}\n${tail(r.error)}`);
    }
  }
}
