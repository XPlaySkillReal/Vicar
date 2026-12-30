// If you want that, finished sessions do not pile up: one that nobody needs any
// more is deleted after a while (orchestrator.tidyHours, 0 = never). What
// "needs" means is decided here, by code, and in doubt a session stays:
//
//   - it works, waits, asks, has a plan, is planned for later, or it
//     asked you something nobody answered, however it went on or ended
//   - it was stopped or failed
//   - its result has open points, or did not come into the project yet
//   - its prompt cache is still warm, or something happened in it lately
//   - you have it open, or have not read its answer
//   - git does not say that everything in its folder is committed and merged,
//     whoever wrote it, or cannot be asked there
//
// The files of the project are never touched. A session's own copy goes only
// as far as worktrees.js lets it: when nothing is lost with it.
//
// The same rules answer "which sessions still need something?" (review), and
// hold for what the orchestrator deletes when you ask for it (remains).

import { GIT, SAFE_GIT, askGit, inRepo, lookOnly } from '../fleet/changes.js';
import { readKept, writeFileAtomic } from '../config.js';
import { removeThread } from './tools.js';
import { shFolder, shQuote } from '../shell.js';
import { resultState } from '../../web/js/results.js';
import { logger } from '../log.js';

const log = logger('tidy');
const HOUR = 3_600_000;
export const TIDY_HOURS = [0, 6, 24, 72, 168];
const AT_ONCE = 10; // sessions per round
const ROUND = 10 * 60_000;

const say = (word) => `{ echo ${word}; exit 0; }`;

/** HEAD, and the branch its agent worked on last, are part of the project's main branch. */
const mergedScript = (branch) => {
  const ref = shQuote(`refs/heads/${branch}`);
  const isIn = (what) => `ok=; for b in refs/remotes/origin/HEAD refs/heads/main refs/heads/master; do ${GIT} rev-parse -q --verify "$b" >/dev/null && ${GIT} merge-base --is-ancestor ${what} "$b" && { ok=1; break; }; done; [ -n "$ok" ] || ${say('unmerged')}`;
  return [isIn('HEAD'), ...(branch ? [`if ${GIT} show-ref -q --verify ${ref}; then`, isIn(ref), 'fi'] : [])].join('\n');
};

/**
 * Prints "safe" only when git could look at everything and found nothing that
 * is not committed, else a word for what speaks against it (RISKS). Any word
 * from git counts, also a warning; so does what it would keep quiet about:
 * submodules, files it was told not to look at, and a folder the repository
 * ignores.
 */
const cleanScript = (dir, more = ':') =>
  [
    ...lookOnly(dir),
    `at=$(cd ${shFolder(dir)} && pwd -P) || exit 0`,
    `[ "$at" = "$(pwd -P)" ] || { ${GIT} check-ignore -q -- "$at"; [ $? = 1 ] || ${say('ignored')}; }`,
    `out=$(${SAFE_GIT} status --porcelain --untracked-files=normal --ignore-submodules=dirty 2>&1) && [ -z "$out" ] || ${say('dirty')}`,
    `files=$(${GIT} ls-files -s) && flags=$(${GIT} ls-files -v) || exit 0`,
    `printf '%s\\n' "$files" | grep -q '^160000 ' && ${say('submodule')}`,
    `printf '%s\\n' "$flags" | grep -q '^[a-zS] ' && ${say('hidden')}`,
    more,
    'echo safe',
  ].join('\n');

/** With the agent's words: the end of its answer need not show them. */
const asksWhy = (questions) => `it asks the user something: ${questions.slice(-3).map((q) => `“${flat(q, 200)}”`).join(' ')}${questions.length > 3 ? ` (and ${questions.length - 3} before)` : ''}`;
const RISKS = {
  dirty: 'changes in its folder are not committed',
  unmerged: 'commits there are not merged into the main branch',
  ignored: 'git ignores its folder, so it cannot say what is in it',
  submodule: 'the project has submodules, which are not looked into',
  hidden: 'git was told not to look at some files there',
};

/** When something last happened in it. */
export const lastSign = (t) => Math.max(t.created ?? 0, t.lastTurnAt ?? 0, t.doneAt ?? 0, t.seenAt ?? 0);

/**
 * What is still open in the thread itself, or null: { kind, why }, the kind
 * being "busy" (it goes on by itself) or "needs" (somebody has to do something).
 */
export function openIn(t, now = Date.now(), { warm = false } = {}) {
  const busy = (why) => ({ kind: 'busy', why });
  const needs = (why) => ({ kind: 'needs', why });
  if (t.asks?.length || t.status === 'waiting') return needs('it waits for an answer');
  if (t.status !== 'idle') return busy('it is at work');
  if (t.agents?.length || t.runs?.length) return busy('something it started still runs');
  if (t.plan || t.proposed) return needs('its plan waits for approval');
  const queue = t.queue ?? [];
  const limited = t.limitedUntil > now;
  if (limited && queue.length) return busy('it stopped at a usage limit and goes on by itself after the reset');
  if (limited) return needs('it stopped at a usage limit');
  if (queue.length) return needs('messages to it were not sent yet');
  if (!t.lastState) return needs('it never had a turn');
  if (t.lastState !== 'done') return needs(t.lastState === 'interrupted' ? 'it was stopped in the middle of its work' : `it stopped with an error${t.error ? `: ${flat(t.error, 160)}` : ''}`);
  if (!warm && t.cache?.until > now) return busy('its prompt cache is still warm');
  return null;
}

/** Whether the thread itself has nothing open. */
export const isFinished = (t, now, how) => !openIn(t, now, how);

const flat = (text, n) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)} …` : s;
};

/**
 * The questions an answer leaves to you, one after the other. Goes by the
 * question mark, wherever it is: options and reasons can follow at any length.
 * In doubt it is one; only a "Why? Because …" further up has its answer there.
 * What stands in code does not count, unless the block never ends.
 */
export function questionsIn(text) {
  const plain = String(text ?? '')
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)??[ \t]*\1[`~]*[ \t]*$/gm, ' ')
    .replace(/`[^`\n]*`/g, ' … ')
    .trim();
  const out = [];
  // Not the one in a link, a?b or a?.b.
  for (const m of plain.matchAll(/\uff1f|\?(?!\.?[\p{L}\p{N}=&%/])/gu)) {
    const end = m.index + 1;
    if (plain.length - end > 600 && /^[\s*_]*(because|weil)\b/i.test(plain.slice(end, end + 40))) continue;
    const words = plain.slice(0, end).split(/\n|[.!?\uff1f]\s+/).at(-1).replace(/^[\s#>*_-]+/, '');
    if (/[\p{L}\p{N}]/u.test(words)) out.push(words);
  }
  return out;
}

/** Whether an answer leaves a question to you. */
export const endsAsking = (text) => questionsIn(text).length > 0;

/**
 * Whether a message in a thread was written by code: go on after a restart or a
 * usage limit, or what a check found (gate.js). It answers nothing. What the
 * orchestrator writes has `show`, its own words; what older versions of Vicar
 * wrote in its name has not.
 */
export const isAutomatic = (i) => ['restart', 'limit', 'vicar'].includes(i.source) || (i.source === 'orchestrator' && i.show === undefined);

export class Tidy {
  /**
   * @param {object} o
   * @param {string} o.file  since when it tidies
   * @param {(session: string) => boolean} o.watched  you have it open
   * @param {() => Set<string>} o.planned  threads that something planned is about
   * @param {(machineId: string, dir: string) => boolean} o.wanted  something planned starts in that copy
   */
  constructor({ file = null, fleet, settings, tasks, worktrees, gate = null, audit = null, watched = () => false, planned = () => new Set(), wanted = () => false, wait = null }) {
    Object.assign(this, { file, fleet, settings, tasks, worktrees, gate, audit, watched, planned, wanted, fixedWait: wait });
    this.since = (file && readKept(file, {}).since) || null;
  }

  /** `gone`: gets the names of what it deleted. */
  begin(gone, every = ROUND) {
    this.timer = setInterval(() => {
      this.running ??= this.run()
        .then((names) => names.length && gone(names))
        .catch((err) => log.warn(err.message))
        .finally(() => (this.running = null));
    }, every);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  from(since) {
    if (this.since === since) return;
    this.since = since;
    if (this.file) writeFileAtomic(this.file, JSON.stringify({ since }));
  }

  get wait() {
    const hours = this.settings.get().orchestrator?.tidyHours ?? 0;
    return hours > 0 ? (this.fixedWait ?? hours * HOUR) : 0;
  }

  /** Whether it may go, as far as Vicar itself knows. Asked twice: before looking at its files and right before the end. */
  free(session, now = Date.now()) {
    const { thread: t } = this.fleet.locate(session);
    if (!t || !this.wait || !this.since) return false;
    // What was there before counts from when this began, so nothing goes at once.
    if (now - Math.max(lastSign(t), this.since) < this.wait) return false;
    return this.unneeded(session, { now });
  }

  /** Finished, and nothing refers to it. */
  unneeded(session, how) {
    return !this.inUse(session, how);
  }

  /**
   * Why it is still needed, as far as Vicar itself knows: { kind, why } as in
   * openIn, or "kept" for what you or a plan want; null when it is not.
   * `warm`: also right after its last turn. `asked`: you said it should go, so
   * it does not matter whether you read it.
   */
  inUse(session, { now = Date.now(), warm = false, asked = false } = {}) {
    const { machine, thread: t } = this.fleet.locate(session);
    const kept = (why) => ({ kind: 'kept', why });
    if (!machine) return kept('its machine is not connected');
    if (!t || t.role) return kept('it is no session of yours');
    const open = openIn(t, now, { warm });
    if (open) return open;
    if (!asked && this.watched(session)) return kept('the user has it open');
    const tasks = this.tasks.items.filter((x) => x.sessionId === session);
    if (tasks.some((x) => ['sent', 'working', 'blocked', 'queued', 'running'].includes(x.state))) return { kind: 'busy', why: 'a task for it is not over yet' };
    const task = this.tasks.of(session);
    const state = task && resultState(task, t, now);
    if (state === 'working') return { kind: 'busy', why: 'its result is being checked or brought in' };
    if (state === 'needs_you') return { kind: 'needs', why: 'its result has open points' };
    if (state === 'ready' && task.gate.files) return { kind: 'needs', why: 'its result is ready, but not in the project yet' };
    // A result you were told about, or put aside, needs no reading in the thread.
    if (!asked && t.unread && !t.settled && !tasks.length) return kept('the user has not read its answer');
    if ([...machine.threads.values()].some((x) => x.parent === t.id && x.status !== 'idle')) return { kind: 'busy', why: 'a thread that came out of it is at work' };
    if (this.planned().has(session)) return kept('something planned is about it');
    if (t.copy?.path && this.wanted(machine.id, t.copy.path)) return kept('something planned starts in its copy of the project');
    return null;
  }

  /**
   * Whether git says, right now, that nothing in its folder can be lost. What
   * the conversation shows is no proof: a shell writes files without a word,
   * and what a turn changed is noted only after it. So everything that is not
   * plainly committed and merged counts as at risk, whoever wrote it. False or
   * an error: it stays, or you are asked.
   */
  async kept(session) {
    return !(await this.atRisk(session));
  }

  /** The reason why it is not (see `kept`), or null when nothing can be lost. */
  async atRisk(session) {
    const { fleet, worktrees } = this;
    const { machine, thread: t } = fleet.locate(session);
    // Only reached over SSH: its host is not there to vouch for that folder.
    if (!machine || !t || t.via || machine.kind === 'remote') return 'its machine is only reached over SSH, so Vicar cannot vouch for its folder';
    const ask = async (dir, more) => {
      const word = (await askGit(machine, dir, cleanScript(dir, more))).trim();
      return word === 'safe' ? null : (RISKS[word] ?? 'git could not look at everything there');
    };
    const copy = worktrees.of(machine.id, t.copy?.path ?? t.cwd);
    if (!copy && t.copy) return 'its copy of the project is unknown here';
    if (!copy) return ask(t.cwd, mergedScript(t.branch));
    const at = await worktrees.look(machine, copy);
    if (at?.dirty) return 'its copy of the project has changes or files that are nowhere else';
    if (at && !at.merged) return `the commits on its branch ${at.ref || copy.branch} are not merged`;
    // Its agent may have worked on another branch than the one the copy was made with, or is on now.
    // What `look` found merged, now or before Vicar took the copy away (gone), is settled. If
    // somebody else took it away, nothing is: then each branch has to be there still.
    const looked = at ? at.ref : copy.gone ? copy.ref : null;
    for (const branch of new Set([copy.branch, t.branch])) {
      if (!branch || branch === looked) continue;
      const risk = await this.branchAtRisk(machine, copy, branch, { needed: !at && !copy.gone });
      if (risk) return risk;
    }
    return at ? ask(copy.path) : null;
  }

  /** Why the commits on a branch of a copy could be lost, or null. `needed`: also when there is no such branch any more. */
  async branchAtRisk(machine, { root, from }, branch, { needed }) {
    const ref = shQuote(`refs/heads/${branch}`);
    const into = ['HEAD', 'refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master', ...(from && from !== branch ? [shQuote(`refs/heads/${from}`)] : [])].join(' ');
    const word = await askGit(machine, root, ['export LC_ALL=C', ...inRepo(root), `${GIT} show-ref -q --verify ${ref} || ${say('none')}`, `for b in ${into}; do ${GIT} rev-parse -q --verify "$b" >/dev/null && ${GIT} merge-base --is-ancestor ${ref} "$b" && ${say('safe')}; done`, 'echo unmerged'].join('\n'));
    if (word.trim() === 'safe') return null;
    if (word.trim() === 'none') return needed ? `its copy of the project and its branch ${branch} are gone, so nothing says whether its work was merged` : null;
    return `the commits on its branch ${branch} are not merged`;
  }

  /**
   * Its host's own word, right now: what Vicar keeps of it does not say when a
   * process ended while it rested. One that still runs after hours has
   * something in the background. Right after a turn (`warm`) it always runs, so
   * the host says whether something else does; one too old for that leaves it open.
   */
  async atRest(session, { warm = false } = {}) {
    const { machine, thread } = this.fleet.locate(session);
    const now = (await machine.call('hello')).threads.find((t) => t.id === thread?.id);
    const runs = warm ? (now?.background ?? now?.running) : now?.running;
    return Boolean(now) && !runs && isFinished(now, Date.now(), { warm }) && now.doneAt === thread.doneAt && (now.lastTurnAt ?? null) === (thread.lastTurnAt ?? null);
  }

  /**
   * What its agent said since somebody last wrote to it: { answer, questions },
   * its last words and every question it left to you, oldest first. Only the
   * conversation decides that. How the thread stands (stopped, failed) answers
   * no question and is not looked at here; nor does a message of Vicar's own code (`isAutomatic`) answer one.
   * Of each turn the closing words count, also of one that was cut off, and the
   * question cards that were taken back without an answer.
   */
  async said(session) {
    const { machine, thread } = this.fleet.locate(session);
    const questions = [];
    const answered = new Set(); // on a later card
    let answer = null;
    let closing = true; // the next text, going back, is the last one of its turn
    for (let before = null; ; ) {
      const { items, more } = await machine.call('thread.read', { thread: thread.id, limit: 60, ...(before ? { before } : {}) });
      for (const i of items.toReversed()) {
        if (i.type === 'user' && !isAutomatic(i)) return { answer: answer ?? '', questions };
        if (i.type === 'user' || i.type === 'turn') closing = true;
        else if (i.type === 'ask' && i.kind === 'question') {
          const asked = i.questions?.length ? i.questions.map((q) => q.question) : [i.title];
          if (i.state === 'answered') for (const q of asked) answered.add(q);
          else questions.unshift(...asked.filter((q) => !answered.has(q)));
        } else if (closing && i.type === 'text' && !i.hidden) {
          answer ??= String(i.text ?? '');
          questions.unshift(...questionsIn(i.text));
          closing = false;
        }
      }
      if (!more || !items.length) return { answer: answer ?? '', questions };
      before = items[0].id;
    }
  }

  /** Why it must not be deleted now, all in all; null when it may. */
  async remains(session, { asked = false } = {}) {
    const inUse = () => this.inUse(session, { warm: true, asked })?.why ?? null;
    const used = inUse();
    if (used) return used;
    const questions = (await this.said(session)).questions;
    if (questions.length) return asksWhy(questions);
    return (await this.atRisk(session)) ?? ((await this.atRest(session, { warm: true })) ? inUse() : 'its agent still has something running, or went on just now');
  }

  /**
   * For "which sessions still need something?": { kind, why, answer }, the kind
   * being "finished", "needs", "kept" or "busy". `why` also names what in its
   * folder could be lost. Deleting looks at everything once more.
   */
  async review(session) {
    const { thread: t } = this.fleet.locate(session);
    const found = this.inUse(session, { warm: true, asked: true });
    if (found?.kind === 'busy' || (found && !t)) return { ...found, why: [found.why], answer: '' };
    if (t.background) return { kind: 'busy', why: ['something it started still runs'], answer: '' };
    const failed = (err) => `it could not be looked at: ${flat(err.message, 200)}`;
    const look = async () => {
      const { answer, questions } = await this.said(session);
      return { answer, asks: questions.length ? asksWhy(questions) : null };
    };
    const [{ answer, asks }, risk] = await Promise.all([look().catch((err) => ({ answer: '', asks: failed(err) })), this.atRisk(session).catch(failed)]);
    const why = [...new Set([found?.why, asks, risk])].filter(Boolean);
    return { kind: found?.kind ?? (asks ? 'needs' : risk ? 'kept' : 'finished'), why, answer };
  }

  /** Deletes it; its copy stays when you wanted that. Gives what became of the copy. */
  remove(session) {
    const { machine, thread } = this.fleet.locate(session);
    const copy = thread.copy ? this.worktrees.of(machine.id, thread.copy.path) : null;
    return removeThread(this, { machine, thread, id: session, keepCopy: Boolean(copy?.keep) });
  }

  /** One round. Gives the names of what is gone. */
  async run() {
    if (!this.wait) {
      this.from(null);
      return [];
    }
    if (!this.since) this.from(Date.now());
    const gone = [];
    for (const { id, name } of this.fleet.sessions()) {
      if (gone.length >= AT_ONCE) break;
      if (!this.free(id)) continue;
      try {
        if (!(await this.kept(id)) || (await this.said(id)).questions.length || !(await this.atRest(id)) || !this.free(id)) continue; // something may have come in meanwhile
        const { thread } = this.fleet.locate(id);
        const r = await this.remove(id);
        const title = name ?? thread.id;
        this.audit?.note({ tidy: id, title, folder: thread.cwd, copy: r?.removed ?? null });
        gone.push(title);
      } catch (err) {
        log.debug(`${id}: ${err.message}`);
      }
    }
    return gone;
  }
}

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
