// Ultra's jobs: what you want, how one can tell it is there, the pieces of
// work it is made of, and what waits for you. Only what is known is here, in
// data/jobs.json; what happens next is the supervisor's business.
//
//   job   { id, title, goal, criteria, assumptions, machineId, cwd, source: 'user' | 'thread',
//           request, grant: { merge, push, deploy }, hold: { merge, push, deploy }, merged, pushed, deploy (deploy.js), deployed, items, needs, wakes, notes, summary, over: 'done' | 'stopped' | null }
//         base: the project's commit before the first agent began. merged: { into, commit, head, before, since?, root, trusted, without, at }:
//         `commit` holds what was checked and nothing else, `before` is the project before the job, `since` where the copy began, if you merged it by hand, `without` the titles of the parts you left out
//         said: what holds it until you are asked. unclear: [{ text, at }], what you said about deploying that is no clear go-ahead; it asks as well
//   item  { id, title, prompt, criteria, agent, after, kind, thread, threads, state, rounds, awaits, evidence }
//         state: waiting | working | checking | passed | gave_up | stopped
//         gave_up: it still has defects after all attempts and rests, unmerged, until you say so
//         gaveUpAt: when that was
//         awaits: { until } while it is "checking" and nobody can review: until a usage limit resets, or null when no reviewer is installed and signed in
//         handing: { thread, turn, task, patch } while its next turn is given to an agent: saved before the message goes out, so
//               that a restart in between loses neither the round nor the thread. turn: the last one that thread had before
//         left: { thread: when a fresh agent took over from it }
//   closed: thread -> { at, stopped, again }: until when a job has dealt with it. Outlives the job, which you or KEEP take off the list.
//   need  { id, kind, title, detail, options, item, data, retry }: a decision of yours. It never expires.
//         retry: the number of the option that only tries again, which the orchestrator may choose, too
//   wake  { id, key, text, label }: what the orchestrator still has to look at.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { paths, readKept, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';
import { aboutDeploy, forbidsDeploy, wantsDeploy } from './words.js';

const KEEP = 60; // jobs that are over
const KEEP_CLOSED = 2000; // threads of such jobs
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const id = (kind) => `${kind}_${randomToken(6)}`;

export const line = (text, max = 300) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const placeOf = (job) => `${job.machineId} ${job.merged.root}`;
const texts = (list, n, max) => (Array.isArray(list) ? list : []).map((t) => line(t, max)).filter(Boolean).slice(0, n);

/** Whether you do not want it deployed. What you wrote counts, also when the orchestrator missed it. */
export const isHeld = (job) => job.hold?.deploy ?? forbidsDeploy(job.request);

/** Parts of the job that you left out: they never passed, and are missing in what is merged. Bringing parts together is none, it is done anew. */
export const leftOut = (job) => job.merged?.without ?? (job.items ?? []).filter((i) => i.state === 'stopped' && i.kind !== 'integrate' && i.kind !== 'update').map((i) => i.title);

/**
 * Why merged work was kept back, until it went live or out all the same:
 * { live: 'open' | 'held' | 'stopped' | 'part' | 'asked' | null, push }. The next job in the
 * project is merged on top of it and would take it along.
 */
export function keptBack(job) {
  const { merged } = job;
  if (!merged || merged.live) return { live: null, push: false };
  const asked = !job.over && job.needs?.some((n) => n.data?.choices?.some((c) => c.do === 'grant')); // you have not decided yet
  return {
    live: !merged.trusted ? 'open' : isHeld(job) || job.said || job.unclear?.length ? 'held' : job.over === 'stopped' ? 'stopped' : leftOut(job).length ? 'part' : asked ? 'asked' : null,
    push: Boolean(job.hold?.push) && !job.pushed && !merged.out,
  };
}

export class Jobs extends EventEmitter {
  constructor(file = paths.jobs) {
    super();
    this.file = file;
    const there = fs.existsSync(file);
    const saved = readKept(file, {}, isObject);
    this.items = Array.isArray(saved.jobs) ? saved.jobs : [];
    this.back = Array.isArray(saved.back) ? saved.back : []; // what is left of jobs that are gone from the list, but whose merged work was kept back
    this.no = saved.no ?? null; // you said "do not deploy" or "ask me first", and no job took it up yet
    this.unclear = Array.isArray(saved.unclear) ? saved.unclear : []; // the same for what you said about deploying that is no clear go-ahead: [{ text, at }]
    // The list was damaged: what was kept back is not known any more. { sure: [project] }, those that went live with your yes since.
    this.lost = saved.lost ?? (there && !fs.existsSync(file) ? { sure: [] } : null);
    this.off = new Set(saved.off); // threads Ultra keeps its hands off
    this.touched = saved.touched ?? {}; // thread -> when you last wrote there
    this.looked = saved.looked ?? {}; // thread -> the end of the turn that was looked at
    this.closed = isObject(saved.closed) ? saved.closed : {};
    for (const job of this.items) if (job.over) this.close(job); // from before this was noted
    this.released = new Set(saved.released); // asks that are yours to answer
    this.asked = Array.isArray(saved.asked) ? saved.asked : []; // where you had work given out (scope.js)
    this.since = saved.since ?? null; // when Ultra was switched on
    this.tidySince = saved.tidySince ?? null; // when it began to delete finished sessions (tidy.js)
    if (this.lost && !saved.lost) this.save();
  }

  save() {
    const over = this.items.filter((j) => j.over);
    if (over.length > KEEP) {
      const drop = new Set(over.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, over.length - KEEP));
      this.drop(drop);
    }
    const last = (o, n) => Object.fromEntries(Object.entries(o).sort(([, a], [, b]) => b - a).slice(0, n));
    this.closed = Object.fromEntries(Object.entries(this.closed).sort(([, a], [, b]) => b.at - a.at).slice(0, KEEP_CLOSED));
    writeFileAtomic(this.file, JSON.stringify({ since: this.since, tidySince: this.tidySince, back: this.back, no: this.no, unclear: this.unclear, lost: this.lost, off: [...this.off].slice(-500), touched: last(this.touched, 300), looked: last(this.looked, 500), closed: this.closed, released: [...this.released].slice(-300), asked: this.asked, jobs: this.items }, null, 1));
    this.emit('change');
  }

  /** Out of the list. That its merged work must not go live by itself outlasts it. */
  drop(jobs) {
    for (const j of jobs) {
      const { live, push } = keptBack(j);
      if (live || push) this.back.push({ id: j.id, title: j.title, machineId: j.machineId, merged: j.merged, hold: { push, deploy: isHeld(j) }, over: j.over });
    }
    this.items = this.items.filter((j) => !jobs.has(j));
  }

  /** Whether work in this job's project may have been kept back without Vicar knowing it any more. */
  unsure(job) {
    return Boolean(this.lost) && !this.lost.sure.includes(placeOf(job));
  }

  /** Other merges in this job's project that were kept back: [{ id, title, merged, why: { live, push } }]. */
  keptBeside(job) {
    return [...this.back, ...this.items]
      .filter((j) => j !== job && j.machineId === job.machineId && j.merged?.root === job.merged.root)
      .map((j) => ({ id: j.id, title: j.title, merged: j.merged, why: keptBack(j) }))
      // An open question holds up what is merged on top of it, not the other way round.
      .filter(({ why, merged }) => why.push || (why.live && (why.live !== 'asked' || merged.at < job.merged.at)));
  }

  /** The work of these jobs went live, or (`out`) to the server: it is not kept back any more. */
  went(ids, how) {
    for (const j of [...this.back, ...this.items]) if (j.merged && ids.includes(j.id)) {
      j.merged[how] = true;
      if (how === 'live' && this.unsure(j)) this.lost.sure.push(placeOf(j));
    }
    this.back = this.back.filter((j) => Object.values(keptBack(j)).some(Boolean));
    this.save();
  }

  open() {
    return this.items.filter((j) => !j.over);
  }

  get(ref) {
    return this.items.find((j) => j.id === ref) ?? null;
  }

  /** { job, item } a thread works for. */
  ofThread(thread) {
    for (const job of this.open()) for (const item of job.items) if (item.thread === thread || item.handing?.thread === thread) return { job, item };
    return null;
  }

  /** The newest job of yours that thread was started for, also when a fresh one took its place there. */
  madeFor(thread) {
    return this.items.findLast((j) => j.source === 'user' && j.items.some((i) => i.thread === thread || i.threads?.includes(thread))) ?? null;
  }

  /** Whether an open job has to do with this thread, also when a fresh one took its place there. */
  busyWith(thread) {
    return this.open().some((j) => j.items.some((i) => i.thread === thread || i.threads?.includes(thread)));
  }

  /** Its threads are dealt with until now; one of yours that a fresh agent took over from, until then. */
  close(job) {
    for (const item of job.items) {
      for (const thread of new Set([item.thread, ...(item.threads ?? [])])) {
        if (!thread) continue;
        const at = (job.source === 'thread' ? item.left?.[thread] : null) ?? job.endedAt ?? job.updatedAt ?? 0;
        // Its part passed the check: whatever stopped this thread, its work is done.
        const done = job.over === 'done' && item.state === 'passed';
        const known = this.closed[thread];
        if (!(known?.at >= at)) this.closed[thread] = { at, stopped: job.over === 'stopped', ...(done ? { done } : {}) };
        else if (done && known.at === at) known.done = true;
      }
    }
  }

  /** You had the orchestrator write to this thread: that is new work, also where a job was stopped. */
  reopen(thread) {
    if (!this.closed[thread]?.stopped) return;
    this.closed[thread].again = true;
    this.save();
  }

  create({ title, goal, criteria, assumptions, machineId, cwd, root = null, items, source = 'user', request = '', merge = false, hold = {} }) {
    const about = source === 'user' ? aboutDeploy(request) : null;
    const job = {
      id: id('j'),
      title: line(title || goal, 80),
      goal: String(goal ?? '').trim().slice(0, 6000),
      criteria: texts(criteria, 12, 400),
      assumptions: texts(assumptions, 12, 300),
      machineId,
      cwd,
      root,
      source,
      request: String(request).slice(0, 6000),
      grant: { merge }, // what you said yes to
      hold: { merge: Boolean(hold.merge), push: Boolean(hold.push), deploy: Boolean(hold.deploy) || about?.how === 'no' }, // what you do not want done by itself
      wanted: source === 'user' && wantsDeploy(request), // you asked for the deployment yourself
      items: [],
      needs: [],
      wakes: [],
      notes: [], // what you decided meanwhile
      summary: '',
      over: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (!job.goal) throw new Error('A job needs its goal.');
    if (source === 'user' && !job.criteria.length) throw new Error('A job needs criteria: how one can tell that it is done.');
    this.add(job, items, { save: false });
    if (source === 'user') {
      // Said before, in a message that made no job: it may have been about this one.
      if (this.no && !job.hold.deploy) job.said = this.no;
      // A condition, or no clear go-ahead: you are asked before it is deployed.
      if (about && !job.hold.deploy) job.said = { text: line(about.text), at: Date.now(), asked: true };
      // Its own request is in there as well, and counts already.
      const before = this.unclear.filter((u) => !line(request, Infinity).includes(u.text) && u.text !== job.said?.text);
      if (before.length && !job.hold.deploy) job.unclear = before;
      this.no = null;
      this.unclear = [];
    }
    this.items.push(job);
    this.save();
    return job;
  }

  /** More pieces of work. All of them are fine, or none is added. */
  add(job, items, { save = true } = {}) {
    if (!Array.isArray(items) || !items.length) throw new Error('A job needs items: at least one piece of work.');
    if (job.items.length + items.length > 20) throw new Error('At most 20 items in a job.');
    const made = [];
    for (const raw of items) {
      const prompt = String(raw?.prompt ?? '').trim();
      const title = line(raw?.title || prompt, 60);
      if (!prompt) throw new Error('Every item needs a prompt.');
      const all = [...job.items, ...made];
      let after = null;
      if (raw.after !== undefined && raw.after !== null && raw.after !== '') {
        const before = all.find((x) => x.id === raw.after || x.title.toLowerCase() === String(raw.after).trim().toLowerCase());
        if (!before) throw new Error(`"${title}" comes after "${raw.after}", which is no item of this job (name one that stands before it).`);
        if (all.some((x) => x.after === before.id)) throw new Error(`Only one item can follow "${before.title}": it goes on in the same copy.`);
        after = before.id;
      }
      made.push({
        id: `i${all.length + 1}`,
        title,
        prompt: prompt.slice(0, 20_000),
        criteria: texts(raw.criteria, 12, 400),
        agent: raw.agent && raw.agent !== 'default' ? String(raw.agent) : null,
        kind: raw.kind ?? 'work',
        after,
        thread: raw.thread ?? null,
        threads: raw.thread ? [raw.thread] : [],
        state: raw.state ?? 'waiting',
        rounds: 0,
        ...(raw.merges ? { merges: raw.merges } : {}),
      });
    }
    job.items.push(...made);
    job.updatedAt = Date.now();
    if (save) this.save();
    return made;
  }

  need(job, { kind, title, detail = '', options, item = null, data = null, retry = null }) {
    const same = job.needs.find((n) => n.kind === kind && n.item === item && kind !== 'tool' && kind !== 'ask');
    if (same) return same;
    const need = { id: id('n'), kind, title: line(title, 300), detail: String(detail).slice(0, 4000), options, item, data, at: Date.now(), ...(retry === null ? {} : { retry }) };
    job.needs.push(need);
    job.updatedAt = Date.now();
    this.save();
    this.emit('need', { job, need });
    return need;
  }

  /** It is answered, or no longer a question. */
  settle(job, need) {
    if (!job.needs.includes(need)) return false;
    job.needs = job.needs.filter((n) => n !== need);
    this.save();
    this.emit('settled', { job, need });
    return true;
  }

  findNeed(needId) {
    for (const job of this.items) {
      const need = job.needs.find((n) => n.id === needId);
      if (need) return { job, need };
    }
    return null;
  }

  wake(job, key, text, label) {
    if (job.over || job.wakes.some((w) => w.key === key)) return;
    job.wakes.push({ id: id('w'), key, text, label, at: Date.now(), tries: 0 });
    this.save();
  }

  end(job, over) {
    for (const need of [...job.needs]) this.settle(job, need);
    Object.assign(job, { over, wakes: [], endedAt: Date.now(), updatedAt: Date.now() });
    this.close(job);
    this.save();
  }

  dismiss(ref) {
    const job = this.get(ref);
    if (!job?.over) return false;
    this.drop(new Set([job]));
    this.save();
    return true;
  }
}

/** The items nothing else goes on from: what they leave is the result. */
export const tipsOf = (job) => job.items.filter((i) => i.state !== 'stopped' && !job.items.some((x) => (x.after === i.id || x.merges?.includes(i.id)) && x.state !== 'stopped'));

/** An item with everything it builds on, first to last. */
export function chainOf(job, item) {
  const chain = [item];
  for (let i = item; i?.after; ) {
    i = job.items.find((x) => x.id === i.after);
    if (!i || chain.includes(i)) break;
    chain.unshift(i);
  }
  return chain;
}

/** What it has to live up to, numbered from 1 wherever it is shown. */
export function criteriaOf(job, item) {
  if (item.kind === 'integrate' || item.kind === 'update') return job.criteria;
  const own = chainOf(job, item).flatMap((i) => i.criteria);
  return [...new Set(job.items.filter((i) => i.kind === 'work').length === 1 ? [...job.criteria, ...own] : own.length ? own : job.criteria)];
}

/** For the orchestrator. */
export const describeState = (i) => (i.state === 'gave_up' ? 'stopped with open defects, rests until the user wants to go on' : i.state === 'checking' && i.awaits ? 'waits for a reviewer, is checked by itself once one is free' : i.state);

const DEPLOYING = new Set(['starting', 'running', 'pushing', 'pipeline', 'health']);
/** Whether a deployment of this job is on its way (deploy.js). */
export const isDeploying = (job) => !job.over && DEPLOYING.has(job.deploy?.state);

/** One word for the whole: working | checking | needs_you | gave_up | ready | deploying | done | stopped */
export function stateOf(job) {
  if (job.over) return job.over;
  if (job.needs.length) return 'needs_you';
  if (isDeploying(job)) return 'deploying';
  // What rests with defects holds up what builds on it; the rest goes on.
  const rests = (i) => chainOf(job, i).some((c) => c.state === 'gave_up');
  const tips = job.items.filter((i) => i.state !== 'stopped' && !rests(i));
  if (tips.every((i) => i.state === 'passed') && job.items.some(rests)) return 'gave_up';
  if (tips.length && tips.every((i) => i.state === 'passed')) return 'ready';
  return tips.some((i) => i.state === 'working' || i.state === 'waiting') ? 'working' : 'checking';
}

/** For the page: without prompts and what only Vicar needs. */
export const publicJob = (job) => ({
  id: job.id,
  title: job.title,
  goal: job.goal.slice(0, 1000),
  criteria: job.criteria,
  assumptions: job.assumptions,
  source: job.source,
  machineId: job.machineId,
  cwd: job.cwd,
  state: stateOf(job),
  summary: job.summary,
  merged: job.merged ? { into: job.merged.into, commit: job.merged.commit } : null,
  pushed: job.pushed ?? null,
  deployed: job.deployed ?? job.notDeployed ?? null,
  createdAt: job.createdAt,
  endedAt: job.endedAt ?? null,
  needs: job.needs.map(({ id, kind, title, detail, options, data, at }) => ({ id, kind, title, detail, options, at, words: kind === 'ask' || Boolean(data?.words) })),
  items: job.items.map((i) => ({ id: i.id, title: i.title, state: i.state, rounds: i.rounds, awaits: i.awaits ?? null, thread: i.thread, after: i.after, evidence: i.evidence ? publicEvidence(i.evidence) : null })),
});

const publicEvidence = (e) => ({ ok: e.ok, level: e.level, files: e.files, checks: e.checks, reviewers: e.reviewers, criteria: e.criteria, findings: e.findings.map((f) => f.text), notes: e.notes, accepted: Boolean(e.accepted), at: e.at });
