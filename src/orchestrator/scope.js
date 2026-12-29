// With Ultra on, the orchestrator may follow through on what you asked for in
// turns you did not start: an agent finished, or something planned is due.
// What you asked for is decided here, by code, since the words in such a turn
// may be an agent's:
//
//   - Only a turn of yours opens a project: you had it give out work there.
//     That lasts a day (as long as a job of yours is open there), and for STEPS
//     steps nobody asked you about; your next request there starts anew.
//   - Every event of the turn has to be about that project, so the words of an
//     agent elsewhere open nothing. What you planned yourself counts as yours.
//   - Never with full access, never in a thread you said "hands off" for, and
//     not when the task names something that is yours to decide (RISKY).
//   - Work that ran out of rounds gets no new ones this way (rests, stopped).
//
// Everything else asks you, as without Ultra.

import path from 'node:path';
import { inside } from '../fleet/worktrees.js';
import { shFolder } from '../shell.js';
import { stateOf } from './jobs.js';

const DAY = 24 * 3_600_000;
export const STEPS = 10;
export const RETRIES = 2; // of one kind of trouble in a job, until you decide something about it
const KEEP = 50;

// Words of code work ("remove the unused import") are none of these; the rules below go along in any case.
const LOST = String.raw`(?:data\w*|tables?|branch\w*|repo\w*|folders?|director\w*|backups?|users?|accounts?|worktrees?|changes|commits?|history|threads?|sessions?|everything|all|daten\w*|tabellen?|ordner|änderungen|sitzung\w*|alles)`;
const RISKS = [
  String.raw`(?:re)?deploy\w*|rollout|ausliefer\w*|ausroll\w*|roll(?:ing|ed)? (?:it |this )?out|(?:go|going|take|bring|put)(?: it| this)? live|to production|in produktion`,
  String.raw`publish\w*|veröffentlich\w*|(?:make|create|cut|draft) (?:a |the )?(?:new )?release|pull requests?`,
  String.raw`push(?:e[ns]?|ing)?|gepusht|merge (?:it |this |them )?(?:in)?to|force with lease|reset --hard|hard reset|git clean|--force\S*|--no-verify|rm -\w+|rewrite (?:the )?history|sudo|ssh|scp`,
  String.raw`(?:delet|remov|wip|purg|eras)(?:e|ing) (?:[\w-]+ ){0,3}${LOST}|(?:drop|truncate|discard|clear)(?:ping|ing)? (?:[\w-]+ ){0,3}${LOST}|${LOST} (?:[\wäöüß-]+ ){0,3}(?:löschen|verwerfen)|(?:lösche?|verwirf|verwerfe) (?:[\wäöüß-]+ ){0,3}${LOST}`,
  String.raw`passwor[dt]\w*|passwd|credentials?|zugangsdaten|api[ -]?keys?|private keys?|secrets?|access tokens?|\.env`,
  String.raw`purchas\w*|buy(?:ing)?|kaufen?|pay(?:ing)? (?:for|the)|bezahl\w*`,
  String.raw`(?:send|write|forward|post|schick\w*|sende\w*) (?:[\wäöüß-]+ ){0,4}(?:messages?|e-?mails?|mails?|notifications?|nachricht\w*)|e-?mail (?:it|them|him|her|the)|tweet`,
  String.raw`(?:without|skip\w*|ohne) (?:an? |the |any )?(?:independent |eine )?(?:reviews?|checks?|tests?|prüfung)`,
].join('|');
const RISKY = new RegExp(String.raw`(?<![\w-])(?:${RISKS})(?![\w-])`, 'i');
/** "Do not push or deploy" forbids: only the word right after the "not", and a list of such words that goes on with "or". */
const NO = String.raw`(?:commit|(?:force[ -])?push|merge|(?:re-?)?deploy|publish)`;
const FORBIDS = new RegExp(String.raw`(?<![\w-])(?:do not|don't|never|must not) ${NO}(?:(?:, ${NO})*,? or ${NO})?(?![\w-])(?! (?:only|until|unless|before))`, 'gi');

/** Whether a task names something that stays yours to decide. In doubt, yes: then you are asked. */
export function isRisky(text) {
  const said = String(text ?? '').replace(/\s+/g, ' ').replace(/’/g, "'").replace(/[\u2010-\u2015]/g, '-').replace(FORBIDS, ' ');
  // Also word by word: "force-push", "re-deploy", "api_key".
  return RISKY.test(said) || RISKY.test(said.replace(/(?<=[^\W_])[-_]+(?=[^\W_])/g, ' '));
}

/** Goes along with every task given without asking you. */
export const FOLLOW_RULES = `This task follows from work the user asked for; they did not confirm this message itself. So, unless the user told you otherwise in this thread: stay in this project. Do not push, publish or deploy, do not delete data or throw away work that is not committed, do not spend money, use credentials or send messages to anybody. If the task seems to need that, stop and say so in your answer.`;

export class Scope {
  /** @param {import('./supervisor.js').Supervisor} ultra */
  constructor(ultra) {
    this.ultra = ultra;
  }

  // A project is worked out when it is needed: right after a start, only the folder is known.
  rootOf({ machineId, cwd }) {
    const { worktrees, fleet } = this.ultra;
    const root = worktrees.of(machineId, cwd)?.root ?? fleet.projectOf(machineId, cwd);
    return root && root !== '/' && root !== fleet.get(machineId)?.home ? root : null;
  }

  // --- what you asked for ---------------------------------------------------------

  /** You had it give out work in these places. */
  opened(places) {
    const { jobs } = this.ultra;
    for (const p of places) {
      const root = this.rootOf(p);
      if (!root) continue;
      jobs.asked = jobs.asked.filter((a) => a.machineId !== p.machineId || this.rootOf(a) !== root);
      // The project, not the folder: a copy may be gone by the time it counts.
      jobs.asked.push({ machineId: p.machineId, cwd: root, at: Date.now(), left: STEPS });
    }
    jobs.asked = jobs.asked.slice(-KEEP);
    if (places.length) jobs.save();
  }

  entry({ machineId, root }) {
    const { jobs } = this.ultra;
    const a = jobs.asked.find((x) => x.machineId === machineId && this.rootOf(x) === root);
    if (!a || a.left <= 0) return null;
    // One that only rests with defects keeps nothing open.
    const working = jobs.open().some((j) => stateOf(j) !== 'gave_up' && j.source === 'user' && j.machineId === machineId && this.rootOf(j) === root);
    return working || Date.now() - a.at < DAY ? a : null;
  }

  /** Whether work rests there with defects, and you had nothing else given out there since. A new agent could only take it up again. */
  rests({ machineId, root }) {
    const { jobs } = this.ultra;
    const asked = jobs.asked.find((a) => a.machineId === machineId && this.rootOf(a) === root)?.at ?? 0;
    return jobs.open().some((j) => j.machineId === machineId && this.rootOf(j) === root && j.items.some((i) => i.state === 'gave_up' && !(asked > (i.gaveUpAt ?? 0))));
  }

  /** Whether this is the copy of a job you stopped: a new thread there would begin its rounds anew. */
  stopped(machineId, dir) {
    const { jobs, fleet, worktrees } = this.ultra;
    const copy = worktrees.of(machineId, dir)?.path;
    const over = (id) => jobs.closed[id]?.stopped && !jobs.closed[id].again;
    return Boolean(copy) && fleet.sessions().some((s) => s.machineId === machineId && over(s.id) && worktrees.of(machineId, s.cwd)?.path === copy);
  }

  /** One step there without asking you; `back` when nothing came of it. Null when none is left. */
  spend(project) {
    const a = this.entry(project);
    if (!a) return null;
    const count = (n) => ((a.left += n), this.ultra.jobs.save());
    count(-1);
    return { back: () => count(1) };
  }

  /** The places a call of yours gives out work in. Looking, stopping and saying no open nothing. */
  givenOut(tool, args) {
    if (tool === 'automate') return this.givenOut(args.run?.do, args.run?.args ?? {});
    const gives = ['send_message', 'start_thread', 'implement_plan'].includes(tool) || (tool === 'answer_thread' && args.decision !== 'deny') || (tool === 'job' && (args.items || args.goal));
    return gives ? this.placesOf(tool, args) : [];
  }

  /** Where a call works: the thread's folder, or the one it names. */
  placesOf(tool, args = {}) {
    const { fleet, jobs } = this.ultra;
    if (tool === 'automate') return args.run ? this.placesOf(args.run.do, args.run.args) : [];
    if (tool === 'job' && args.id) {
      const job = jobs.get(args.id);
      return job ? [{ machineId: job.machineId, cwd: job.cwd }] : [];
    }
    try {
      if (args.thread) {
        const { session: s } = fleet.resolve(args.thread);
        return [{ machineId: s.machineId, cwd: s.cwd }];
      }
    } catch {
      return [];
    }
    const machine = args.folder && this.machine(args.machine);
    const cwd = machine && this.full(machine, args.folder);
    return cwd ? [{ machineId: machine.id, cwd }] : [];
  }

  machine(ref) {
    const { fleet } = this.ultra;
    if (ref) return fleet.findMachine(ref);
    const online = fleet.list().filter((m) => m.status === 'online');
    return online.length === 1 ? online[0] : null;
  }

  full(machine, folder) {
    const at = path.posix.normalize(String(folder).trim().replace(/^~(?=\/|$)/, machine.home ?? '~')).replace(/(.)\/$/, '$1');
    return at.startsWith('/') ? at : null;
  }

  // --- what a turn is about -------------------------------------------------------
  //
  // `about` has one entry per event of the turn: { session } an agent said
  // something, { by: 'user' } you planned it, { places } planned or run for
  // these, null for anything else, which opens nothing. `job` next to the
  // places: of the jobs only this one, the one whose turn planned it; null: of
  // several, so none.

  /** Whether all of it was planned by you: then the turn carries out your own words. */
  byUser(about) {
    return Boolean(about?.length) && about.every((a) => a?.by === 'user');
  }

  /**
   * Worked out once, when the turn begins, and good until it ends: what the
   * turn itself does, such as deleting the session an event is about, changes
   * nothing about where it may go on.
   */
  begin(about) {
    return about.map((a) => a && { ...a, places: this.placesAbout(a).map((p) => ({ machineId: p.machineId, cwd: this.rootOf(p) })).filter((p) => p.cwd) });
  }

  placesAbout(a) {
    if (a.places) return a.places;
    const { fleet, jobs } = this.ultra;
    if (a.by === 'user') return [...fleet.sessions(), ...jobs.items];
    return fleet.sessions().filter((s) => s.id === a.session);
  }

  /** The projects every event of this turn is about. */
  projects(about) {
    if (!about?.length || about.some((a) => !a)) return [];
    const lists = about.map((a) => this.placesAbout(a).map((p) => ({ machineId: p.machineId, root: this.rootOf(p) })).filter((p) => p.root));
    const same = (p) => (q) => q.machineId === p.machineId && q.root === p.root;
    return lists[0].filter((p, i, all) => all.findIndex(same(p)) === i && lists.every((l) => l.some(same(p))));
  }

  /** What a plan made in this turn may be about later: { by: 'user' } or { places, job? }, never more than the turn itself. */
  handOn(about) {
    if (this.byUser(about)) return { by: 'user' };
    const bound = (about ?? []).filter((a) => a?.job !== undefined);
    const job = bound.length ? (bound.find((a) => this.onlyJob(about, a.job))?.job ?? null) : undefined;
    return { places: this.projects(about).map(({ machineId, root }) => ({ machineId, cwd: root })), ...(job === undefined ? {} : { job }) };
  }

  /** Whether all of it is your own words or comes from the turns of this one job. */
  onlyJob(about, id) {
    return Boolean(id && about?.length) && about.every((a) => a?.by === 'user' || a?.job === id);
  }

  /** The projects where this turn may go on by itself. */
  open(about) {
    const list = this.projects(about);
    return this.byUser(about) ? list : list.filter((p) => this.entry(p));
  }

  /**
   * The project this call belongs to when it only follows through on what you
   * asked for; null when you have to be asked. The arguments of a plan as
   * checkPlan (tools.js) worked them out. `planned`: it was allowed when it was
   * planned and runs now, so it needs no step and no request of yours any more.
   */
  async follows(tool, args, about, { planned = false } = {}) {
    if (tool === 'automate') {
      // Once, without looking at addresses: the same as doing it now.
      if (args.every !== undefined || args.reach !== undefined || !['send_message', 'start_thread'].includes(args.run?.do)) return null;
      return this.follows(args.run.do, args.run.args ?? {}, about);
    }
    let open = planned ? this.projects(about) : this.open(about);
    const { fleet, jobs, settings, worktrees } = this.ultra;
    if (tool === 'job') {
      const job = jobs.get(args.id);
      const words = [...(args.items ?? []).flatMap((i) => Object.values(i)), ...(args.assumptions ?? [])].flat();
      if (!job || !this.reachesJob(job.id, about) || words.some(isRisky)) return null;
      return open.find((p) => p.machineId === job.machineId && p.root === this.rootOf(job)) ?? null;
    }
    if (tool === 'start_thread' || tool === 'send_message') open = open.filter((p) => !this.rests(p));
    if (!open.length || isRisky(`${args.title ?? ''}\n${args.prompt ?? ''}`)) return null;
    if (tool === 'start_thread') {
      const machine = this.machine(args.machine);
      // One that is away cannot be looked at.
      if (machine?.status !== 'online' || (args.mode || settings.get().sessions?.mode) === 'full') return null;
      const cwd = this.full(machine, args.folder);
      if (!cwd) return null;
      // Where it really is: a link in the project may lead out of it.
      const real = (await machine.exec(`cd ${shFolder(cwd)} 2>/dev/null || exit 3; pwd -P`)).replace(/\n$/, '');
      if (this.stopped(machine.id, real)) return null;
      return open.find((p) => p.machineId === machine.id && (inside(real, p.root) || worktrees.of(machine.id, real)?.root === p.root)) ?? null;
    }
    const { session, thread } = fleet.resolve(args.thread);
    if (jobs.off.has(session.id) || (tool === 'send_message' && (thread.mode === 'full' || args.anyway))) return null;
    const root = this.rootOf(session);
    return open.find((p) => p.machineId === session.machineId && p.root === root) ?? null;
  }

  /**
   * Whether something planned may go on with this job: you planned it, or a
   * turn about this very job did. An agent's own event may not, nor what was
   * planned in one, even in the same project.
   */
  reachesJob(id, about) {
    const job = this.ultra.jobs.get(id);
    return Boolean(job) && !job.over && this.onlyJob(about, id) && this.has(about, job);
  }

  /** Whether the turn is about the project of this job, and not bound to another job. */
  has(about, job) {
    if (about?.some((a) => a?.job !== undefined && a.job !== job.id)) return false;
    const root = this.rootOf(job);
    return this.projects(about).some((p) => p.machineId === job.machineId && p.root === root);
  }
}
