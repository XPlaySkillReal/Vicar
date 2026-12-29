// With Ultra on, finished sessions do not pile up: one that nobody needs any
// more is deleted after a while (orchestrator.tidyHours, 0 = never). What
// "needs" means is decided here, by code, and in doubt a session stays:
//
//   - it works, waits, asks, has a plan, was stopped or failed, is planned for later
//   - its prompt cache is still warm, or something happened in it lately
//   - you have it open, have not read its answer, or said "hands off"
//   - git does not say that everything in its folder is committed and merged,
//     whoever wrote it, or cannot be asked there
//
// The files of the project are never touched. A session's own copy goes only
// as far as worktrees.js lets it: when nothing is lost with it.

import { GIT, SAFE_GIT, askGit, lookOnly } from '../fleet/changes.js';
import { removeThread } from './tools.js';
import { shFolder } from '../shell.js';
import { logger } from '../log.js';

const log = logger('tidy');
const HOUR = 3_600_000;
export const TIDY_HOURS = [0, 6, 24, 72, 168];
const AT_ONCE = 10; // sessions per round

/** HEAD is part of the project's main branch. */
const MERGED = `for b in refs/remotes/origin/HEAD refs/heads/main refs/heads/master; do ${GIT} rev-parse -q --verify "$b" >/dev/null && ${GIT} merge-base --is-ancestor HEAD "$b" && { ok=1; break; }; done; [ -n "$ok" ] || exit 0`;

/**
 * Prints "safe" only when git could look at everything and found nothing that
 * is not committed. Any word from git counts, also a warning; so does what it
 * would keep quiet about: submodules, files it was told not to look at, and a
 * folder the repository ignores.
 */
const cleanScript = (dir, more = ':') =>
  [
    ...lookOnly(dir),
    `at=$(cd ${shFolder(dir)} && pwd -P) || exit 0`,
    `[ "$at" = "$(pwd -P)" ] || { ${GIT} check-ignore -q -- "$at"; [ $? = 1 ] || exit 0; }`,
    `out=$(${SAFE_GIT} status --porcelain --untracked-files=normal --ignore-submodules=dirty 2>&1) && [ -z "$out" ] || exit 0`,
    `files=$(${GIT} ls-files -s) && flags=$(${GIT} ls-files -v) || exit 0`,
    `printf '%s\\n' "$files" | grep -q '^160000 ' && exit 0`,
    `printf '%s\\n' "$flags" | grep -q '^[a-zS] ' && exit 0`,
    more,
    'echo safe',
  ].join('\n');

/** When something last happened in it. */
export const lastSign = (t, touched = 0) => Math.max(t.created ?? 0, t.lastTurnAt ?? 0, t.doneAt ?? 0, t.seenAt ?? 0, touched);

/** Whether the thread itself has nothing open. */
export const isFinished = (t, now = Date.now(), { warm = false } = {}) =>
  t.status === 'idle' && t.lastState === 'done' && !t.asks?.length && !t.queue?.length && !t.runs?.length && !t.agents?.length && !t.plan && !t.proposed && !(t.limitedUntil > now) && (warm || !(t.cache?.until > now));

export class Tidy {
  /**
   * @param {object} o
   * @param {import('./supervisor.js').Supervisor} o.ultra
   * @param {() => Set<string>} o.planned  threads that something planned is about
   * @param {(machineId: string, dir: string) => boolean} o.wanted  something planned starts in that copy
   */
  constructor({ ultra, planned = () => new Set(), wanted = () => false, wait = null }) {
    Object.assign(this, { ultra, planned, wanted, fixedWait: wait });
  }

  get wait() {
    const hours = this.ultra.settings.get().orchestrator?.tidyHours ?? 24;
    return hours > 0 ? (this.fixedWait ?? hours * HOUR) : 0;
  }

  /** Whether it may go, as far as Vicar itself knows. Asked twice: before looking at its files and right before the end. */
  free(session, now = Date.now()) {
    const { ultra } = this;
    const { jobs } = ultra;
    const { machine, thread: t } = ultra.fleet.locate(session);
    if (!t || !this.wait || !jobs.tidySince) return false;
    // What was there before counts from when this began, so nothing goes at once.
    if (now - Math.max(lastSign(t, jobs.touched[session]), jobs.tidySince) < this.wait) return false;
    return this.unneeded(session, { now });
  }

  /**
   * Finished, and nothing refers to it. `warm`: also right after its last turn.
   * `asked`: you said it should go, so it does not matter whether you read it.
   */
  unneeded(session, { now = Date.now(), warm = false, asked = false } = {}) {
    const { ultra } = this;
    const { jobs } = ultra;
    const { machine, thread: t } = ultra.fleet.locate(session);
    if (!machine || !t || t.role || !ultra.enabled) return false;
    if (!isFinished(t, now, { warm }) || jobs.off.has(session) || (!asked && ultra.watched(session))) return false;
    if (jobs.open().some((j) => j.items.some((i) => i.thread === session || i.threads?.includes(session)))) return false;
    // A result you were told about needs no reading in the thread.
    const tasks = (ultra.tasks?.items ?? []).filter((x) => x.sessionId === session);
    if (tasks.some((x) => ['sent', 'working', 'blocked', 'queued', 'running'].includes(x.state))) return false;
    if (!asked && t.unread && !tasks.length && !jobs.madeFor(session)) return false;
    if ([...machine.threads.values()].some((x) => x.parent === t.id && x.status !== 'idle')) return false;
    if (this.planned().has(session)) return false;
    return !(t.copy?.path && this.wanted(machine.id, t.copy.path));
  }

  /**
   * Whether git says, right now, that nothing in its folder can be lost. What
   * the conversation shows is no proof: a shell writes files without a word,
   * and what a turn changed is noted only after it. So everything that is not
   * plainly committed and merged counts as at risk, whoever wrote it. False or
   * an error: it stays, or you are asked.
   */
  async kept(session) {
    const { fleet, worktrees } = this.ultra;
    const { machine, thread: t } = fleet.locate(session);
    // Only reached over SSH: its host is not there to vouch for that folder.
    if (!machine || !t || t.via || machine.kind === 'remote') return false;
    const copy = worktrees.of(machine.id, t.copy?.path ?? t.cwd);
    if (!copy && t.copy) return false; // its copy is unknown here
    if (!copy) return (await askGit(machine, t.cwd, cleanScript(t.cwd, MERGED))).trim() === 'safe';
    const at = await worktrees.look(machine, copy);
    if (!at) return Boolean(copy.gone); // cleaned up after its work was merged
    return !at.dirty && at.merged && (await askGit(machine, copy.path, cleanScript(copy.path))).trim() === 'safe';
  }

  /**
   * Its host's own word, right now: what Vicar keeps of it does not say when a
   * process ended while it rested. One that still runs after hours has
   * something in the background. Right after a turn (`warm`) it always runs, so
   * the host says whether something else does; one too old for that leaves it open.
   */
  async atRest(session, { warm = false } = {}) {
    const { machine, thread } = this.ultra.fleet.locate(session);
    const now = (await machine.call('hello')).threads.find((t) => t.id === thread?.id);
    const runs = warm ? (now?.background ?? now?.running) : now?.running;
    return Boolean(now) && !runs && isFinished(now, Date.now(), { warm }) && now.doneAt === thread.doneAt;
  }

  /**
   * Whether the orchestrator may delete it now without asking you. `asked`: in
   * a turn of yours. Else only when you let sessions be deleted at all.
   */
  async disposable(session, { asked = false } = {}) {
    if (!asked && !this.wait) return false;
    const free = () => this.unneeded(session, { warm: true, asked });
    return free() && (await this.kept(session)) && (await this.atRest(session, { warm: true })) && free();
  }

  /** One round. Gives the names of what is gone. */
  async run() {
    const { ultra } = this;
    const { jobs, fleet } = ultra;
    if (!ultra.enabled || !this.wait) {
      if (jobs.tidySince) Object.assign(jobs, { tidySince: null }).save();
      return [];
    }
    if (!jobs.tidySince) Object.assign(jobs, { tidySince: Date.now() }).save();
    const gone = [];
    for (const { id, name } of fleet.sessions()) {
      if (gone.length >= AT_ONCE) break;
      if (!this.free(id)) continue;
      try {
        if (!(await this.kept(id)) || !(await this.atRest(id)) || !this.free(id)) continue; // something may have come in meanwhile
        const { machine, thread } = fleet.locate(id);
        const copy = worktreeOf(ultra, machine, thread);
        const r = await removeThread(ultra, { machine, thread, id, keepCopy: Boolean(copy?.keep) });
        const title = name ?? thread.id;
        ultra.note('tidy', { thread: id, title, folder: thread.cwd, copy: r?.removed ?? null });
        gone.push(title);
      } catch (err) {
        log.debug(`${id}: ${err.message}`);
      }
    }
    return gone;
  }
}

const worktreeOf = (ultra, machine, t) => (t.copy ? ultra.worktrees.of(machine.id, t.copy.path) : null);

/** Threads something planned is about: what a plan writes to or waits for, and the last run of a schedule. */
export function plannedThreads({ plans, schedules, fleet }) {
  const out = new Set();
  const add = (ref) => {
    if (!ref) return;
    out.add(ref);
    try {
      out.add(fleet.resolve(String(ref)).session.id);
    } catch {
      /* gone already */
    }
  };
  for (const p of plans) for (const ref of [p.run?.args?.thread, p.done?.id, p.last?.session, p.session]) add(ref);
  for (const s of schedules) add(s.last?.session);
  return out;
}
