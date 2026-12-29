// The last step of a job of Ultra: what passed its check and is merged goes
// live, without a question. Only ever the way the project has itself, as it
// was before the job began, and only the state that was checked. Where no way
// is clear you are asked, once: Vicar remembers it (fleet/actions.js).
//
//   job.deploy  { state, kind: 'command' | 'pipeline', command, health, thread, item, … }
//
//   starting -> running  -> health -> done | failed      a command
//   pushing  -> pipeline -> health -> done | failed      a push that sets off a pipeline
//
// Where a push sets off a pipeline and the project also names a command of its
// own, the command follows once the pipeline is through (`follow`).
//
// Every step is written down before it is done, and the command runs in the
// host and not in Vicar: when Vicar deploys itself, it is restarted in the
// middle, finds the job again and goes on looking.

import { isDeploying, isHeld, tipsOf } from './jobs.js';
import { parseActions, ACTIONS_FILE } from '../fleet/actions.js';
import { GIT, MARK, SAFE_GIT, askGit, lookOnly } from '../fleet/changes.js';
import { GH, hidden } from '../fleet/publish.js';
import { preparePush } from '../fleet/autopush.js';
import { randomToken } from '../crypto.js';
import { shFolder, shQuote } from '../shell.js';
import { tr } from '../../web/js/i18n.js';

const TIMES = {
  deployPoll: 5000, // between two looks at a deployment that runs
  deploy: 30 * 60_000, // a command
  pipeline: 45 * 60_000,
  appear: 2 * 60_000, // until a pipeline shows up after the push
  health: 2 * 60_000, // until the service has to answer
  healthGap: 5000, // it has to answer twice, so that the old one going down does not count
};
const LOCKS = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'];
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'];
const TEXTS = ['CLAUDE.md', 'AGENTS.md', 'README.md'];
const URL_ONLY = /^https?:\/\/[^\s"'<>]+$/;

export { isHeld };

// --- how a project is deployed -------------------------------------------------------

/**
 * The ways a project has itself, from its files at one commit: { ways, declared, none, offers }.
 * `ways`: [{ command, health, def }], `def` is all that says what it does;
 * `declared`: .vicar.json names them; `none`: it says that it is not deployed; `offers`: commands its texts mention,
 * which are only ever suggested to you.
 */
export function waysOf(files, locks = []) {
  let settings = null;
  let actions = [];
  try {
    actions = parseActions(files[ACTIONS_FILE] ?? '');
    settings = JSON.parse(files[ACTIONS_FILE] || 'null');
  } catch {
    /* it is told where the actions are listed */
  }
  const offers = [...new Set(TEXTS.flatMap((f) => mentioned(files[f] ?? '')))];
  if (settings?.deploy === false) return { ways: [], declared: false, none: true, offers: [] };
  const own = actions.filter((a) => a.deploy).map(({ command, health }) => ({ command, health, def: JSON.stringify([command, health ?? null]) }));
  if (own.length) return { ways: own, declared: true, none: false, offers };
  const ways = [];
  try {
    const scripts = JSON.parse(files['package.json'] || '{}').scripts ?? {};
    if (typeof scripts.deploy === 'string' && scripts.deploy.trim()) {
      const by = locks.includes('pnpm-lock.yaml') ? 'pnpm' : locks.includes('yarn.lock') ? 'yarn' : locks.some((l) => l.startsWith('bun.')) ? 'bun' : 'npm';
      ways.push({ command: `${by} run deploy`, def: JSON.stringify([scripts.predeploy ?? null, scripts.deploy, scripts.postdeploy ?? null]) });
    }
  } catch {
    /* no package.json one could read */
  }
  const make = MAKEFILES.map((f) => files[f]).find(Boolean) ?? '';
  const rule = /^deploy[ \t]*:(?![:=]).*(?:\n(?:\t.*|[ \t]*(?=\n)))*/m.exec(make)?.[0];
  if (rule) ways.push({ command: 'make deploy', def: rule.trim() });
  return { ways, declared: false, none: false, offers };
}

/** Whole commands in a text that deploy something by their name. One with a gap to fill in is none. */
function mentioned(text) {
  const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  const blocks = [...text.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].flatMap((m) => m[1].split('\n'));
  return [...spans, ...blocks].map((c) => c.trim().replace(/^\$ /, '').replace(/\s+#.*$/, '')).filter((c) => c.includes(' ') && c.length <= 200 && !/[<>…{}[\]]|\.\.\./.test(c) && /(?:^|[\s/:_-])deploy(?:\.\w+)?(?=\s|$)/.test(c));
}

/** What is in the project's folder now, and how it was deployed before the merge and is after it. */
async function readPlace(machine, root, { commit, pipelines = [] }) {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error('commit is required');
  const files = [ACTIONS_FILE, 'package.json', ...MAKEFILES, ...TEXTS, ...pipelines];
  const out = await askGit(
    machine,
    root,
    [
      ...lookOnly(root),
      `printf '%s\\036%s\\036' "$(${GIT} symbolic-ref --short -q HEAD)" "$(${GIT} rev-parse -q --verify HEAD)"`,
      `${SAFE_GIT} status --porcelain --ignore-submodules=dirty | head -n 20`,
      "printf '\\036'",
      `${GIT} merge-base --is-ancestor ${commit} HEAD || printf missing`,
      "printf '\\036'",
      `${GIT} rev-list --first-parent -n 500 ${commit}..HEAD`,
      ...[`${commit}^1`, commit].flatMap((v) => [
        "printf '\\036'",
        `${GIT} ls-tree --name-only ${v} -- ${LOCKS.join(' ')}`,
        "printf '\\035'",
        `for f in ${files.map(shQuote).join(' ')}; do printf '%s\\037' "$f"; ${GIT} show "${v}:$f" 2>/dev/null | head -c 200000 | tr -d '\\035\\036\\037'; printf '\\035'; done`,
      ]),
      'exit 0',
    ].join('\n'),
    60_000,
  );
  const [branch, head, status, missing, since, ...states] = out.split(MARK);
  const [before, after] = states.map((s) => {
    const [locks, ...parts] = s.split('\x1d');
    return { locks: locks.split('\n').filter(Boolean), files: Object.fromEntries(parts.filter(Boolean).map((p) => [p.slice(0, p.indexOf('\x1f')), p.slice(p.indexOf('\x1f') + 1)])) };
  });
  return { branch, head, open: status.split('\n').filter(Boolean), missing: Boolean(missing), since: since.split('\n').filter(Boolean), before, after };
}

// --- carrying it out -----------------------------------------------------------------

export class Deployer {
  /** @param {import('./supervisor.js').Supervisor} o.ultra */
  constructor({ ultra, times = {} }) {
    Object.assign(this, { ultra, times: { ...TIMES, ...times } });
    this.boot = randomToken(6); // another one after a restart of Vicar
  }

  busy() {
    return this.ultra.jobs.open().some(isDeploying);
  }

  /** A deployment out of this folder that runs for another job: nothing may change there meanwhile. */
  inWay(job, root) {
    return this.ultra.jobs.open().some((j) => j !== job && isDeploying(j) && j.machineId === job.machineId && j.merged?.root === root);
  }

  stop() {
    clearTimeout(this.timer);
  }

  /** Look again soon: a minute is long while something goes live. */
  later() {
    if (!this.ultra.active) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.ultra.look(), this.times.deployPoll);
    this.timer.unref?.();
  }

  known(job, project) {
    return this.ultra.actions.of(job.machineId, project) ?? {};
  }

  /**
   * Earlier merges that were kept back (jobs.js) and are in the state at `commit`.
   * One that is in no history any more, though it went into the same branch, counts too:
   * the branch was rewritten, and what it brought may still be there.
   */
  async keptIn(job, machine, commit) {
    const { merged } = job;
    const kept = this.ultra.jobs.keptBeside(job).filter((k) => /^[0-9a-f]{40,64}$/.test(k.merged.commit));
    if (!kept.length) return [];
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error('commit is required');
    const inIt = (c, at) => `${GIT} merge-base --is-ancestor ${c} ${at} 2>/dev/null`;
    const out = await askGit(
      machine,
      merged.root,
      [...lookOnly(merged.root), ...kept.map(({ merged: { commit: c, into } }) => `if ${inIt(c, commit)}${into === merged.into ? ` || ! ${inIt(c, 'HEAD')}` : ''}; then echo ${c}; fi`), 'exit 0'].join('\n'),
      60_000,
    );
    const there = new Set(out.split('\n'));
    return kept.filter((k) => there.has(k.merged.commit));
  }

  /**
   * Before a push that sets off a deployment: { ok, health, carried, doubt, follow, unrun }.
   * `ok`: it needs no yes for that; `follow`: the project's own command comes after the pipeline;
   * `unrun`: commands it has as well, but does not name as its way.
   */
  async byPush(job, machine, { deploys }, kept) {
    const { merged } = job;
    const place = await readPlace(machine, merged.root, { commit: merged.commit, pipelines: deploys });
    const [before, after] = [place.before, place.after].map((s) => waysOf(s.files, s.locks));
    const known = this.known(job, merged.root);
    // One that this very job brought or changed is not established yet.
    const same = deploys.every((f) => place.before.files[f] === place.after.files[f]) && JSON.stringify(before.ways) === JSON.stringify(after.ways);
    const doubt = whyKept(kept);
    const follow = Boolean(before.declared || after.declared || known.deploy);
    return {
      ok: merged.trusted && !isHeld(job) && same && !after.none && !known.noDeploy && !doubt,
      health: follow ? '' : known.health, // the health of a command says nothing before that command ran
      carried: kept.map((k) => k.id),
      doubt,
      follow,
      unrun: follow ? [] : after.ways.map((w) => w.command),
    };
  }

  /**
   * After the merge and the push: deploy it, ask, or end the job. `text` is
   * what happened so far, in words for the orchestrator; so is what it gives.
   */
  async next(job, text) {
    const { ultra } = this;
    const { merged } = job;
    const end = (why = null) => {
      job.notDeployed = [why, job.piped].filter(Boolean).join(', ') || null;
      ultra.done(job);
      return `${text} Vicar tells the user with your summary; say nothing more.`;
    };
    if (isDeploying(job)) return `${text} It is being deployed now; Vicar tells the user how that ends. Say nothing more.`;
    if (isHeld(job)) return end(tr('Not deployed, as you wanted'));
    const machine = ultra.fleet.get(job.machineId);
    const place = await readPlace(machine, merged.root, { commit: merged.commit });
    const [before, after] = [place.before, place.after].map((s) => waysOf(s.files, s.locks));
    const known = this.known(job, merged.root);
    if (after.none || known.noDeploy) return end();
    const some = after.ways.length > 0 || Boolean(known.deploy);
    if (!merged.trusted) return end(some ? tr('Not deployed: not everything in it passed its check') : null);
    // What must not leave this machine does not go live either.
    if (job.hold?.push && job.target !== null) return end(some ? tr('Not deployed, since it is not pushed') : null);
    if (!machine.can?.('run')) return end(some ? tr('Not deployed: Vicar’s app on {machine} is too old for it', { machine: machine.label }) : null);
    const kept = await this.keptIn(job, machine, place.head);
    const ran = await this.ran(job, machine);
    // From here to the start nothing is waited for, or two could begin at once.
    if (isDeploying(job) || job.over) return text;
    if (this.inWay(job, merged.root)) return `${text} Another deployment of this project runs; Vicar goes on by itself after it. Say nothing more.`;

    const way = this.clearWay(job, { before, after, known });
    const asked = `${text} Before it is deployed the user is asked. Say nothing more.`;
    if (!way) return this.askHow(job, { after, known }), asked;
    if (way.health === undefined) return this.askHealth(job), asked;

    // Only what was checked: this merge, and later ones that Vicar checked as well.
    const checked = new Set(ultra.jobs.items.filter((j) => j.merged?.trusted && j.machineId === job.machineId && j.merged.root === merged.root).map((j) => j.merged.commit));
    const wrong = place.branch !== merged.into || place.missing;
    const doubts = [
      wrong ? tr('The project’s folder is no longer at {branch} with this work in it.', { branch: merged.into }) : null,
      place.since.some((c) => !checked.has(c)) || job.mixed ? tr('It holds commits that Vicar did not check.') : null,
      whyKept(kept),
      place.open.length ? `${tr('It holds changes that are not committed:')}\n${place.open.join('\n')}` : null,
    ].filter(Boolean).join('\n\n');
    if (doubts && (wrong || job.grant.deploy !== doubts)) {
      this.ask(job, tr('“{title}” is merged. Deploy it?', { title: job.title }), doubts, [...(wrong ? [] : [[tr('Deploy it all the same'), { do: 'grant', doubts }]]), [tr('Look again'), { do: 'again' }], [tr('Not this time'), { do: 'skip' }]]);
      return asked;
    }
    if (!ultra.enabled) return `${text} Not deployed yet: Ultra is off.`;
    if (job.over || isHeld(job)) return text;
    await this.start(job, machine, way, { carried: kept.map((k) => k.id), ran });
    return `${text} It is being deployed now; Vicar tells the user how that ends. Say nothing more.`;
  }

  /** { command, health } when there is no doubt how it is done, `health` undefined while nobody said how to check it. */
  clearWay(job, { before, after, known }) {
    const find = (list, command) => list.find((w) => w.command === command);
    const only = after.ways.length === 1 ? after.ways[0].command : null;
    const command = job.deployBy ?? (after.declared && only ? only : (known.deploy ?? only));
    if (!command) return null;
    const now = find(after.ways, command);
    if (!job.deployBy && find(before.ways, command)?.def !== now?.def) return null; // this job brought it, changed it or took it away
    return { command, health: now?.health ?? known.health };
  }

  // --- what only you know ---

  ask(job, title, detail, choices, { words = false } = {}) {
    this.ultra.jobs.need(job, { kind: 'deploy', title, detail, options: choices.map(([label]) => label), data: { choices: choices.map(([, c]) => c), words } });
  }

  askHow(job, { after, known }, said = null) {
    const commands = [...new Set([said, known.deploy, ...after.ways.map((w) => w.command), job.hint?.command, ...after.offers].filter(Boolean))].slice(0, said ? 1 : 3);
    this.ask(
      job,
      commands.length ? tr('“{title}” is merged. How is the project deployed?', { title: job.title }) : tr('“{title}” is merged. How is the project deployed? Vicar found no way of its own in it.', { title: job.title }),
      [commands.join('\n'), tr('Vicar remembers the answer for this project. Another way: say the exact command.')].filter(Boolean).join('\n\n'),
      [...commands.map((command) => [tr('Deploy with: {command}', { command }), { do: 'run', command }]), [tr('This project is not deployed'), { do: 'never' }], [tr('Not this time'), { do: 'skip' }]],
      { words: true },
    );
  }

  askHealth(job, { push = false, said = null } = {}) {
    const offers = [said ?? job.hint?.health].filter(Boolean);
    this.ask(
      job,
      tr('“{title}” is merged. How can Vicar see after a deployment that the service runs?', { title: job.title }),
      [offers[0], tr('Say an address that has to answer, or a command that has to succeed. Vicar remembers the answer for this project and deploys after it.')].filter(Boolean).join('\n\n'),
      [...offers.map((health) => [tr('Check with: {check}', { check: health }), { do: 'health', health }]), [push ? tr('The pipeline’s result is enough') : tr('The deployment checks that itself'), { do: 'health', health: '' }], [tr('Not this time'), { do: push ? 'unpushed' : 'skip' }]],
      { words: push ? 'push' : 'health' },
    );
    return `Merged into ${job.merged.into}, but not pushed: the push deploys it, and the user is asked how to check that. Say nothing more.`;
  }

  /** You decided. */
  async decided(job, need, pick, words) {
    const { ultra } = this;
    const { actions } = ultra;
    const where = [job.machineId, job.merged.root];
    const go = () => ultra.finish(job, '');
    if (pick < 0) {
      // Your own words become the choice to confirm: the command is run exactly as it is shown.
      if (need.data.words === true) return this.askHow(job, { after: { ways: [], offers: [] }, known: {} }, words.trim().slice(0, 1000));
      return void this.askHealth(job, { push: need.data.words === 'push', said: words.trim().slice(0, 1000) });
    }
    const c = need.data.choices[pick];
    switch (c.do) {
      case 'run':
        // Another command: what was said about checking the old one no longer counts.
        actions.rememberDeploy(...where, { deploy: c.command, ...(this.known(job, job.merged.root).deploy === c.command ? {} : { health: undefined }) });
        job.deployBy = c.command;
        return void (await go());
      case 'health':
        actions.rememberDeploy(...where, { health: c.health });
        return void (await go());
      case 'never':
        actions.rememberDeploy(...where, { noDeploy: true });
        return void (await go());
      case 'grant':
        job.grant.deploy = c.doubts;
        return void (await go());
      case 'unpushed':
        job.hold = { ...job.hold, push: true };
        return void (await go());
      case 'again':
        job.deploy = null;
        ultra.jobs.save();
        return void (await go());
      case 'look':
        Object.assign(job.deploy, { state: c.state, startedAt: Date.now(), since: null, good: 0 });
        ultra.jobs.save();
        return this.later();
      case 'leave':
        job.notDeployed = c.text;
        return ultra.done(job);
      default: // skip
        job.hold = { ...job.hold, deploy: true };
        return void (await go());
    }
  }

  // --- while it runs ---

  /** The commands that ran in its thread so far, by their ids: a new one is what was started since, whatever the clock there says. */
  async ran(job, machine) {
    const { thread } = this.ultra.fleet.locate(threadOf(job));
    if (!thread) return [];
    const { items } = await machine.call('thread.read', { thread: thread.id, limit: 1000 });
    return items.filter((i) => i.action).map((i) => i.id);
  }

  async start(job, machine, { command, health }, { carried, ran }) {
    const { ultra } = this;
    const { thread } = ultra.fleet.locate(threadOf(job));
    if (!thread) return this.failed(job, tr('Its thread is gone, so there is nothing to run it in.'));
    const d = { state: 'starting', kind: 'command', command, health, carried, ran, thread: thread.id, boot: this.boot, startedAt: Date.now() };
    job.deploy = d;
    ultra.jobs.save();
    ultra.note('deploy', { job: job.id, folder: job.merged.root, commit: job.merged.commit.slice(0, 12), command });
    ultra.progress(tr('“{title}” is checked and merged. It is being deployed now.', { title: job.title }), { spoken: true });
    try {
      const { id } = await machine.call('thread.run', { thread: thread.id, name: tr('Deploy'), command, dir: job.merged.root });
      if (job.over) return void (await machine.call('thread.stopRun', { thread: thread.id, item: id }).catch(() => {}));
      Object.assign(d, { state: 'running', item: id });
      ultra.jobs.save();
      this.later();
    } catch (err) {
      // Vicar goes down with it, or the connection: whether it began is looked up later.
      if (!ultra.active || ['offline', 'closed', 'timeout'].includes(err.code)) return;
      this.failed(job, err.message);
    }
  }

  /** The push that sets it off is about to happen. */
  pushing(job, p, { health, carried, follow, unrun }) {
    job.deploy = { state: 'pushing', kind: 'pipeline', files: p.deploys, commit: p.head, health, carried, follow, unrun, boot: this.boot, startedAt: Date.now() };
    this.ultra.jobs.save();
  }

  pushed(job) {
    Object.assign(job.deploy, { state: 'pipeline', startedAt: Date.now() });
    this.ultra.jobs.save();
    this.ultra.note('deploy', { job: job.id, folder: job.merged.root, commit: job.deploy.commit.slice(0, 12), by: job.deploy.files });
    this.ultra.progress(tr('“{title}” is checked, merged and pushed. The push deploys it now.', { title: job.title }), { spoken: true });
    this.later();
  }

  /** One look at a deployment that runs. */
  async go(job) {
    const { ultra } = this;
    const d = job.deploy;
    const machine = ultra.fleet.get(job.machineId);
    if (ultra.finishing.has(job) || machine?.status !== 'online') return;
    if (d.boot !== this.boot) {
      Object.assign(d, { boot: this.boot, restarted: true });
      ultra.jobs.save();
    }
    try {
      if (d.state === 'starting') await this.begun(job, machine);
      else if (d.state === 'pushing') await this.arrived(job, machine);
      else if (d.state === 'running') await this.command(job, machine);
      else if (d.state === 'pipeline') await this.pipeline(job, machine);
      else if (d.state === 'health') await this.health(job, machine);
    } finally {
      if (isDeploying(job)) this.later();
    }
  }

  to(job, patch) {
    if (job.over || !this.ultra.active) return; // going down: it is looked at anew after the start
    Object.assign(job.deploy, patch);
    this.ultra.jobs.save();
  }

  /** Vicar went down right when the command was handed over: did it begin? Never run it twice. */
  async begun(job, machine) {
    const d = job.deploy;
    const { items } = await machine.call('thread.read', { thread: d.thread, limit: 1000 });
    const item = items.findLast((i) => i.action && i.detail === d.command && !d.ran?.includes(i.id));
    if (item) return this.to(job, { state: 'running', item: item.id });
    if (!this.ultra.active) return;
    job.deploy = null; // it did not
    this.ultra.jobs.save();
  }

  async arrived(job, machine) {
    const p = await preparePush(machine, job.merged.root, { head: job.deploy.commit, branch: job.merged.into });
    if (p.state === 'pushed') return void ((job.pushed = `${p.remote}/${p.branch}`), this.to(job, { state: 'pipeline', startedAt: Date.now() }));
    job.deploy = null;
    this.ultra.jobs.save();
  }

  async command(job, machine) {
    const d = job.deploy;
    const item = await machine.call('thread.item', { thread: d.thread, item: d.item });
    if (item?.status === 'running') {
      if (Date.now() - d.startedAt < this.times.deploy) return;
      await machine.call('thread.stopRun', { thread: d.thread, item: d.item }).catch(() => {});
      return this.failed(job, `${tr('It did not end in time and was stopped.')}\n${tail(item.output)}`);
    }
    if (item?.status === 'error') return this.failed(job, `${tr('The command failed (exit code {code}).', { code: item.code ?? '?' })}\n${tail(item.output)}`);
    if (item?.status === 'stopped' && item.code !== undefined) return this.failed(job, `${tr('The command was stopped.')}\n${tail(item.output)}`);
    // Without an exit code the host itself went down under it, as it may when Vicar is updated.
    this.to(job, { state: 'health', cut: item?.status !== 'done', since: null, good: 0 });
    return this.health(job, machine);
  }

  async pipeline(job, machine) {
    const d = job.deploy;
    const files = d.files.filter((f) => f.startsWith('.github/workflows/'));
    const runs = files.length ? await this.runs(machine, job.merged.root, d.commit, files) : null;
    const age = Date.now() - d.startedAt;
    const unrun = d.follow ? [tr('The project’s own deploy command was not run after it.')] : [];
    if (runs?.length && runs.every((r) => r.status === 'completed')) {
      const bad = runs.filter((r) => !['success', 'skipped', 'neutral'].includes(r.conclusion));
      if (bad.length) return this.failed(job, [...bad.map((r) => `${r.path}: ${r.conclusion} ${r.url}`), ...unrun].join('\n'), 'pipeline');
      if (d.follow) return this.piped(job, files.length === d.files.length);
      this.to(job, { state: 'health', since: null, good: 0 });
    } else if (runs?.length) {
      if (age < this.times.pipeline) return;
      return this.failed(job, `${tr('The pipeline did not end in time.')}\n${[...runs.map((r) => r.url), ...unrun].join('\n')}`, 'pipeline');
    } else {
      if (files.length && age < this.times.appear) return;
      if (d.follow) return this.piped(job, runs && files.length === d.files.length ? null : false);
      this.to(job, { state: 'health', blind: true, since: null, good: 0 }); // no way to look at it from here
    }
    return this.health(job, machine);
  }

  /** The pipeline is over, and the project's own command comes next. `through`: true, false when that cannot be seen, null when none ran. */
  piped(job, through) {
    if (job.over || !this.ultra.active) return;
    if (through) this.ultra.jobs.went([job.id, ...(job.deploy.carried ?? [])], 'live');
    job.piped = through ? tr('the pipeline of the push went through') : through === false ? tr('whether the pipeline of the push went through cannot be seen from here') : null;
    job.deploy = null; // merged and pushed: next() goes on from there
    this.ultra.jobs.save();
    this.later();
  }

  /** The newest run of each of these workflows for a commit, or null when gh cannot say. */
  async runs(machine, root, commit, files) {
    const script = [GH, `cd ${shFolder(root)} || exit 1`, `gh api ${shQuote(`repos/{owner}/{repo}/actions/runs?head_sha=${commit}&per_page=50`)} --jq '.workflow_runs[] | [.path, .status, (.conclusion // ""), .html_url] | @tsv' </dev/null`].join('\n');
    const out = await machine.exec(script, { timeoutMs: 30_000 }).catch(() => null);
    if (out === null) return null;
    const newest = new Map();
    for (const l of out.split('\n').filter(Boolean)) {
      const [path, status, conclusion, url] = l.split('\t');
      const file = path.split('@')[0];
      if (files.includes(file) && !newest.has(file)) newest.set(file, { path: file, status, conclusion, url });
    }
    return [...newest.values()];
  }

  /** Does the service run? It has to answer twice in a row. */
  async health(job, machine) {
    const d = job.deploy;
    if (!d.health) return d.cut ? this.failed(job, tr('It was cut off, so whether it went through is not certain.'), 'health') : this.succeeded(job);
    d.since ??= Date.now();
    if (d.good && Date.now() - d.goodAt < this.times.healthGap) return;
    const script = URL_ONLY.test(d.health) ? `curl -fsS -o /dev/null -m 10 -- ${shQuote(d.health)} 2>&1` : `cd ${shFolder(job.merged.root)} || exit 1\n{ ${d.health}\n} 2>&1`;
    const error = await machine.exec(script, { timeoutMs: 30_000 }).then(() => null, (err) => err.message || '?');
    if (job.over || job.deploy !== d) return;
    if (error === null) {
      this.to(job, { good: d.good + 1, goodAt: Date.now() });
      if (d.good < 2) return;
      // It answers, but nothing says that this is the new one.
      return d.cut && !d.restarted ? this.failed(job, tr('It was cut off. The service answers, but whether the new version runs is not certain.'), 'health') : this.succeeded(job);
    }
    this.to(job, { good: 0 });
    if (Date.now() - d.since < this.times.health) return;
    this.failed(job, `${tr('The service does not answer as it should after the deployment:')}\n${d.health}\n${tail(error)}`, 'health');
  }

  succeeded(job) {
    const { ultra } = this;
    const d = job.deploy;
    if (job.over || !ultra.active) return;
    d.state = 'done';
    job.deployed = [
      d.blind ? tr('Pushed for deployment, but Vicar cannot see from here whether the pipeline went through') : d.health ? tr('Deployed, the service runs') : d.kind === 'pipeline' ? tr('Deployed, the pipeline went through') : tr('Deployed, the command checked it'),
      d.blind && d.health ? tr('the service answers') : null,
      d.unrun?.length ? tr('not run besides: {commands}', { commands: d.unrun.join('; ') }) : null,
      job.piped,
      d.restarted ? tr('Vicar restarted meanwhile and is back') : null,
    ].filter(Boolean).join(', ');
    ultra.jobs.went([job.id, ...(d.carried ?? [])], 'live');
    ultra.note('deployed', { job: job.id, ok: true, blind: Boolean(d.blind) });
    ultra.done(job);
  }

  /** `at`: from where on it can be looked at once more without deploying again. */
  failed(job, why, at = null) {
    const { ultra } = this;
    if (job.over || !ultra.active) return;
    job.deploy = { ...job.deploy, state: 'failed' };
    const detail = hidden(why).trim().slice(-3000);
    ultra.note('deployed', { job: job.id, ok: false, why: detail.slice(0, 500) });
    const title = tr('“{title}” is merged, but the deployment failed. What now?', { title: job.title });
    this.ask(job, title, detail, [
      ...(at ? [[tr('Look again'), { do: 'look', state: at }]] : []),
      ...(job.deploy.kind === 'pipeline' ? [] : [[tr('Deploy again'), { do: 'again' }]]),
      [tr('Leave it as it is'), { do: 'leave', text: tr('The deployment failed') }],
    ]);
    if (!ultra.enabled) ultra.progress(`${title}\n\n${detail}`, { spoken: true }); // its question waits until Ultra is on
  }

  /** You ended the job. */
  async halt(job) {
    const d = job.deploy;
    const machine = this.ultra.fleet.get(job.machineId);
    if (d.item && d.state === 'running') await machine?.call('thread.stopRun', { thread: d.thread, item: d.item }).catch(() => {});
    d.state = 'stopped';
    this.ultra.note('deployed', { job: job.id, ok: false, why: 'stopped' });
    this.ultra.progress(d.kind === 'pipeline' ? tr('“{title}” is stopped, but its pipeline goes on: that cannot be stopped from here.', { title: job.title }) : tr('“{title}” is stopped in the middle of its deployment. Look whether the service still runs.', { title: job.title }), { spoken: true });
  }
}

const threadOf = (job) => tipsOf(job).findLast((i) => i.thread)?.thread ?? '';

/** Earlier work that goes live only with your yes, in words for you; '' when there is none. */
function whyKept(kept) {
  const why = { open: tr('not everything in it passed its check'), held: tr('you did not want it deployed'), stopped: tr('its job was stopped before it was deployed'), asked: tr('whether to deploy it is still a question to you') };
  const list = kept.filter((k) => k.why.live).map((k) => `“${k.title}” (${k.merged.commit.slice(0, 8)}): ${why[k.why.live]}`);
  return list.length ? `${tr('Earlier work that was kept from going live would go along:')}\n${list.join('\n')}` : '';
}

const tail = (text) => String(text ?? '').trim().slice(-2000);
