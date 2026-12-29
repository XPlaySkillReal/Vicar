// The last step of a job of Ultra: what passed its check and is merged goes
// live, without a question. Only ever the way the project has itself, as it
// was before the job began, and only the state that was checked. Where no way
// is clear you are asked, once: Vicar remembers it (fleet/actions.js).
//
//   job.deploy  { state, kind: 'command' | 'pipeline', command, health, thread, item, … }
//
//   starting -> running  -> health -> done | failed | unknown      a command
//   pushing  -> pipeline -> health -> done | failed | unknown      a push that sets off a pipeline
//
// It fails closed. Before: it runs only when each condition was looked at and
// holds; what cannot be read, is unknown or gone leads to a question. After:
// "done" is only what was seen to work, and each of the states before has a
// time limit, also when looking itself fails (go()), so none lasts for ever.
//
// Where a push sets off a pipeline and the project also names a command of its
// own, the command follows once the pipeline is through (`follow`).
//
// Every step is written down before it is done, and the command runs in the
// host and not in Vicar: when Vicar deploys itself, it is restarted in the
// middle, finds the job again and goes on looking.

import crypto from 'node:crypto';
import { isDeploying, isHeld, leftOut, tipsOf } from './jobs.js';
import { ACTIONS_FILE, isPlain, parseDeploy } from '../fleet/actions.js';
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
  lost: 2 * 60_000, // how long it is tried again when a look fails, once the time is over
  healthGap: 5000, // it has to answer twice, so that the old one going down does not count
};
const HASH = /^[0-9a-f]{40,64}$/;
const UNKNOWN = '0'.repeat(40); // no commit: merged by an older Vicar, so how it was before cannot be read, and you are asked
const MANY = 500;
const LOCKS = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'];
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'];
const TEXTS = ['CLAUDE.md', 'AGENTS.md', 'README.md'];
const URL_ONLY = /^https?:\/\/[^\s"'<>]+$/;

// How to see that the service runs belongs to the way it was said about: the
// result of a pipeline says nothing about a command, nor one command (with
// what is behind it, `def`) about another.
const BY_PUSH = 'push';
const wayKey = ({ command, def = null }) => crypto.createHash('sha256').update(JSON.stringify([command, def])).digest('hex');

export { isHeld };

/**
 * One look at an address: does it answer? A certificate that nobody vouches
 * for, as a service at home has it (and Vicar itself), does not mean that it is
 * down: then "untrusted" is printed, which the report says. Only an address
 * with a password in it is not tried any further, since that would be sent along.
 */
const askAddress = (url) =>
  [
    `u=${shQuote(url)}`,
    'e=$(curl -fsS -o /dev/null -m 10 -- "$u" 2>&1) && exit 0',
    'c=$?',
    ...(/^https:\/\/[^/?#]*@/i.test(url) ? [] : ['case $c in 51|60) e=$(curl -kfsS -o /dev/null -m 10 -- "$u" 2>&1) && { printf untrusted; exit 0; }; c=$?;; esac']),
    'printf "%s\\n" "$e" >&2',
    'exit $c',
  ].join('\n');

// --- how a project is deployed -------------------------------------------------------

/**
 * The ways a project has itself, from its files at one commit: { ways, declared, none, unclear, offers }.
 * In `files`, a file that is not there is undefined and one that cannot be read is null.
 * `ways`: [{ command, health, def }], `def` is all that says what it does;
 * `declared`: .vicar.json names them; `none`: it says that it is not deployed;
 * `unclear`: why one cannot tell, and then nothing else is tried; `offers`: commands its texts mention,
 * which are only ever suggested to you.
 */
export function waysOf(files, locks = []) {
  const offers = [...new Set(TEXTS.flatMap((f) => mentioned(files[f] ?? '')))].filter(isPlain);
  const out = (more) => ({ ways: [], declared: false, none: false, unclear: null, offers, ...more });
  const said = parseDeploy(files[ACTIONS_FILE]);
  if (said.none) return out({ none: true, offers: [] });
  if (said.unclear) return out({ declared: true, unclear: said.unclear });
  if (said.ways.length) return out({ declared: true, ways: said.ways.map((w) => ({ ...w, def: JSON.stringify([w.command, w.health ?? null]) })) });
  const bad = (file) => out({ unclear: tr('{file}: {what}', { file, what: tr('it cannot be read') }) });
  const ways = [];
  const pkg = files['package.json'];
  if (pkg !== undefined) {
    let scripts;
    try {
      const p = JSON.parse(pkg);
      if (!p || typeof p !== 'object' || Array.isArray(p)) return bad('package.json');
      scripts = p.scripts ?? {};
    } catch {
      return bad('package.json');
    }
    if (typeof scripts !== 'object' || Array.isArray(scripts)) return bad('package.json');
    if (scripts.deploy !== undefined) {
      if (typeof scripts.deploy !== 'string' || !scripts.deploy.trim() || !locks) return bad('package.json');
      const by = [...new Set(locks.map((l) => (l.startsWith('pnpm') ? 'pnpm' : l.startsWith('yarn') ? 'yarn' : 'bun')))];
      for (const b of by.length ? by : ['npm']) ways.push({ command: `${b} run deploy`, def: JSON.stringify([scripts.predeploy ?? null, scripts.deploy, scripts.postdeploy ?? null]) });
    }
  }
  const makefile = MAKEFILES.find((f) => files[f] !== undefined); // the one make takes
  if (makefile && files[makefile] === null) return bad(makefile);
  const rule = /^deploy[ \t]*:(?![:=]).*(?:\n(?:\t.*|[ \t]*(?=\n)))*/m.exec(files[makefile] ?? '')?.[0];
  if (rule) ways.push({ command: 'make deploy', def: rule.trim() });
  return out({ ways });
}

/** Whether nothing about the way changed, and all of it could be read. */
const sameWay = (a, b) => !a.unclear && !b.unclear && JSON.stringify([a.ways, a.declared, a.none]) === JSON.stringify([b.ways, b.declared, b.none]);

/** You said that the project is not deployed, and it has not declared a way since then. */
const isNever = (known, after) => Boolean(known.noDeploy) && !(after.declared && after.ways.length && JSON.stringify(after.ways) !== known.noDeployAt);

/** Whole commands in a text that deploy something by their name. One with a gap to fill in is none. */
function mentioned(text) {
  const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  const blocks = [...text.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].flatMap((m) => m[1].split('\n'));
  return [...spans, ...blocks].map((c) => c.trim().replace(/^\$ /, '').replace(/\s+#.*$/, '')).filter((c) => c.includes(' ') && c.length <= 200 && !/[<>…{}[\]]|\.\.\./.test(c) && /(?:^|[\s/:_-])deploy(?:\.\w+)?(?=\s|$)/.test(c));
}

/**
 * What is in the project's folder now, and how it was deployed before the job
 * and is at `at` (what goes live). A part that could not be looked at is null,
 * never empty: "nothing there" has to be certain.
 */
async function readPlace(machine, { root, commit, before: from = UNKNOWN }, { at = 'HEAD', pipelines = [] } = {}) {
  if (!HASH.test(commit) || !HASH.test(from) || !(at === 'HEAD' || HASH.test(at))) throw new Error('commit is required');
  const files = [ACTIONS_FILE, 'package.json', ...MAKEFILES, ...TEXTS, ...pipelines];
  const some = (cmd) => `if l=$(${cmd}); then printf '%s' "$l"; else printf '!'; fi; printf '\\036'`;
  const out = await askGit(
    machine,
    root,
    [
      ...lookOnly(root),
      `printf '%s\\036%s\\036' "$(${GIT} symbolic-ref --short -q HEAD)" "$(${GIT} rev-parse -q --verify HEAD)"`,
      some(`${SAFE_GIT} status --porcelain --ignore-submodules=dirty`),
      `${GIT} merge-base --is-ancestor ${commit} HEAD || printf missing`,
      "printf '\\036'",
      some(`${GIT} rev-list --first-parent -n ${MANY} ${commit}..HEAD`),
      // "-" is not there, "=" with its length and text, "!" anything else.
      `show() { printf '%s\\037' "$2"; if ! l=$(${GIT} ls-tree "$1" -- "$2" 2>/dev/null); then printf '!'; elif [ -z "$l" ]; then printf -- '-'; else case $l in 100*' blob '*) n=$(${GIT} cat-file -s "$1:$2" 2>/dev/null); if [ "\${n:-200001}" -le 200000 ]; then printf '=%s\\037' "$n"; ${GIT} show "$1:$2" 2>/dev/null | tr -d '\\035\\036\\037'; else printf '!'; fi;; *) printf '!';; esac; fi; printf '\\035'; }`,
      ...[from, at].flatMap((v) => [
        `if l=$(${GIT} ls-tree --name-only ${v} -- ${LOCKS.join(' ')}); then printf '%s' "$l"; else printf '!'; fi; printf '\\035'`,
        `for f in ${files.map(shQuote).join(' ')}; do show ${v} "$f"; done; printf '\\036'`,
      ]),
      'printf end',
    ].join('\n'),
    60_000,
  );
  const [branch, head, status, missing, since, ...states] = out.split(MARK);
  if (states.length !== 3 || states[2] !== 'end') throw new Error(tr('The project’s folder could not be read.'));
  const list = (text) => (text === '!' ? null : text.split('\n').filter(Boolean));
  const [before, after] = states.slice(0, 2).map((s) => {
    const [locks, ...parts] = s.split('\x1d');
    const read = parts.filter(Boolean).map((p) => {
      const [name, how, text] = p.split('\x1f');
      return [name, how === '-' ? undefined : how.startsWith('=') && text !== undefined && Buffer.byteLength(text) === Number(how.slice(1)) ? text : null];
    });
    return { locks: list(locks), files: Object.fromEntries(read) };
  });
  const later = list(since);
  return { branch, head, open: list(status), missing: Boolean(missing), since: later && later.length < MANY ? later : null, before, after };
}

// --- carrying it out -----------------------------------------------------------------

export class Deployer {
  /** @param {import('./supervisor.js').Supervisor} o.ultra */
  constructor({ ultra, times = {} }) {
    Object.assign(this, { ultra, times: { ...TIMES, ...times } });
    this.boot = randomToken(6); // another one after a restart of Vicar
    this.blind = new Map(); // job -> since when looking at its deployment fails
    this.waiting = new Map(); // job -> since when its machine is away before it could be deployed
    this.folders = new Map(); // project folder -> { job, wanted }: who merges, pushes or begins to deploy there right now
  }

  busy() {
    return this.ultra.jobs.open().some(isDeploying);
  }

  /** A deployment out of this folder that runs for another job: nothing may change there meanwhile. */
  inWay(job, root) {
    return this.ultra.jobs.open().some((j) => j !== job && isDeploying(j) && j.machineId === job.machineId && j.merged?.root === root);
  }

  /**
   * A project folder belongs to one job at a time from before its last look at
   * it until it is merged, or its deployment is written down as begun; from
   * then on inWay() holds. So nothing is merged under a command that runs, nor
   * goes live unseen by the look before it. False: another job is there; it is
   * looked at again once that one is through.
   */
  claim(job, root) {
    const key = JSON.stringify([job.machineId, root]);
    const has = this.folders.get(key);
    if (has && has.job !== job) return !(has.wanted = true);
    if (!has) this.folders.set(key, { job, wanted: false });
    return true;
  }

  release(job) {
    for (const [key, { job: by, wanted }] of this.folders) {
      if (by !== job) continue;
      this.folders.delete(key);
      if (wanted) this.ultra.soon();
    }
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
    const kept = this.ultra.jobs.keptBeside(job);
    if (!kept.length) return [];
    if (!HASH.test(commit)) throw new Error('commit is required');
    // Left out is only what is certainly not in it: git says so with 1, any other end means that it does not know.
    const known = kept.filter((k) => HASH.test(k.merged.commit));
    const inIt = (c, at) => `${GIT} merge-base --is-ancestor ${c} ${at} 2>/dev/null`;
    const out = await askGit(
      machine,
      merged.root,
      [...lookOnly(merged.root), ...known.map(({ merged: { commit: c, into } }) => `${inIt(c, commit)}; if [ $? = 1 ]${into === merged.into ? ` && ${inIt(c, 'HEAD')}` : ''}; then echo ${c}; fi`), 'exit 0'].join('\n'),
      60_000,
    );
    const not = new Set(out.split('\n'));
    return kept.filter((k) => !not.has(k.merged.commit));
  }

  /** What speaks against a deployment of this job, besides the state of the folder. */
  against(job, kept) {
    return [
      isHeld(job) ? tr('You do not want it deployed.') : null,
      job.said ? `${job.said.asked ? tr('You said:') : tr('You said meanwhile:')} “${job.said.text}”` : null,
      ...(job.unclear ?? []).map((u) => `${tr('You said meanwhile:')} “${u.text}”`),
      leftOut(job).length ? `${tr('Not finished, and left out by you:')} ${leftOut(job).map((t) => `“${t}”`).join(', ')}` : null,
      whyKept(kept),
      this.ultra.jobs.unsure(job) ? tr('Vicar’s list of jobs was damaged. It does not know whether earlier work here was to be kept from going live.') : null,
    ].filter(Boolean);
  }

  /**
   * Before a push that sets off a deployment: { ok, health, carried, doubt, follow, unrun }.
   * `ok`: it needs no yes for that; `follow`: the project's own command comes after the pipeline;
   * `unrun`: commands it has as well, but does not name as its way.
   */
  async byPush(job, machine, { deploys }, kept) {
    const { merged } = job;
    const place = await readPlace(machine, merged, { at: merged.commit, pipelines: deploys });
    const [before, after] = [place.before, place.after].map((s) => waysOf(s.files, s.locks));
    const known = this.known(job, merged.root);
    // One that this very job brought or changed is not established yet.
    const same = deploys.every((f) => place.before.files[f] !== null && place.before.files[f] === place.after.files[f]) && sameWay(before, after);
    const unsure = this.ultra.actions.unsure(job.machineId, merged.root) ? tr('What you said about deploying this project was lost.') : null;
    const doubt = [after.unclear ?? before.unclear, unsure, ...this.against(job, kept)].filter(Boolean).join('\n\n');
    const follow = Boolean(before.declared || after.declared || known.deploy || known.tried);
    return {
      ok: merged.trusted && !isHeld(job) && same && !after.none && !isNever(known, after) && !doubt,
      health: follow ? '' : known.healthOf?.[BY_PUSH], // the health of a command says nothing before that command ran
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
      job.notDeployed = [job.tried ?? why, job.piped].filter(Boolean).join(', ') || null;
      ultra.done(job);
      return `${text} Vicar tells the user with your summary; say nothing more.`;
    };
    if (isDeploying(job)) return `${text} It is being deployed now; Vicar tells the user how that ends. Say nothing more.`;
    if (isHeld(job)) return end(tr('Not deployed, as you wanted'));
    try {
      return await this.decide(job, text, end);
    } catch (err) {
      if (!ultra.active || job.over || isDeploying(job)) return text;
      const since = this.waiting.get(job) ?? Date.now();
      this.waiting.set(job, since);
      if (ultra.fleet.get(job.machineId)?.status !== 'online' && Date.now() - since < this.times.lost) return `${text} Not deployed yet: the machine is not connected.`;
      this.waiting.delete(job);
      this.ask(job, tr('“{title}” is merged. Deploy it?', { title: job.title }), `${tr('Vicar could not find out whether it may:')}\n${hidden(err.message)}`, [[tr('Look again'), { do: 'again' }], [tr('Not this time'), { do: 'skip' }]]);
      return `${text} Before it is deployed the user is asked. Say nothing more.`;
    }
  }

  async decide(job, text, end) {
    const { ultra } = this;
    const { merged } = job;
    const machine = ultra.fleet.get(job.machineId);
    if (machine?.status !== 'online') throw new Error(tr('{machine} is not connected.', { machine: machine?.label ?? job.machineId }));
    const place = await readPlace(machine, merged);
    const [before, after] = [place.before, place.after].map((s) => waysOf(s.files, s.locks));
    const known = this.known(job, merged.root);
    if (after.none) return end();
    // What the project declared since is newer than your answer, and so is your word to deploy this.
    const never = isNever(known, after);
    job.declares = after.declared && after.ways.length ? JSON.stringify(after.ways) : undefined;
    if ((never || job.never) && !job.wanted) return end(job.never ? null : tr('Not deployed: you said once that this project is not deployed. Say “deploy it” with a request to change that'));
    const some = never || after.ways.length > 0 || Boolean(after.unclear) || Boolean(known.deploy ?? known.tried);
    if (merged.trusted !== true) return end(some ? tr('Not deployed: not everything in it passed its check') : null);
    // What must not leave this machine does not go live either.
    if (job.hold?.push && job.target !== null) return end(some ? tr('Not deployed, since it is not pushed') : null);
    if (!machine.can?.('run')) return end(some ? tr('Not deployed: Vicar’s app on {machine} is too old for it', { machine: machine.label }) : null);
    const kept = await this.keptIn(job, machine, place.head);
    const ran = await this.ran(job, machine);
    // Looking takes a while: it still has to be the same folder.
    const moved = JSON.stringify(await readPlace(machine, merged)) !== JSON.stringify(place);
    // From here to the start nothing is waited for, or two could begin at once.
    if (isDeploying(job) || job.over) return text;
    if (this.inWay(job, merged.root)) return `${text} Another deployment of this project runs; Vicar goes on by itself after it. Say nothing more.`;

    const way = never || job.anew ? null : this.clearWay(job, { before, after, known });
    const asked = `${text} Before it is deployed the user is asked. Say nothing more.`;
    if (!way) return this.askHow(job, { after, known, why: this.ultra.actions.unsure(job.machineId, merged.root) ? tr('What you said about deploying this project was lost.') : (after.unclear ?? before.unclear) }), asked;
    if (way.health === undefined) return this.askHealth(job, way), asked;

    // Only what was checked: this merge, and later ones that Vicar checked as well.
    const checked = new Set(ultra.jobs.items.filter((j) => j.merged?.trusted && j.machineId === job.machineId && j.merged.root === merged.root).map((j) => j.merged.commit));
    const wrong = place.branch !== merged.into || place.missing || moved || !place.since || !place.open;
    const doubts = [
      moved ? tr('The project’s folder changed just now.') : !place.since || !place.open ? tr('The project’s folder could not be read.') : wrong ? tr('The project’s folder is no longer at {branch} with this work in it.', { branch: merged.into }) : null,
      place.since?.some((c) => !checked.has(c)) || job.mixed || !merged.before ? tr('It holds commits that Vicar did not check.') : null,
      job.unseen ? `${tr('The push set off a pipeline:')} ${tr('whether the pipeline of the push went through cannot be seen from here')}` : null,
      ...this.against(job, kept),
      place.open?.length ? `${tr('It holds changes that are not committed:')}\n${place.open.slice(0, 20).join('\n')}` : null,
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

  /** { command, key, health } when there is no doubt how it is done, `health` undefined while nobody said how to check this very way. */
  clearWay(job, { before, after, known }) {
    const find = (list, command) => list.find((w) => w.command === command);
    const only = after.ways.length === 1 ? after.ways[0].command : null;
    // What you named once counts next to what the project declares only as one of its ways.
    const said = after.declared && !find(after.ways, known.deploy) ? null : known.deploy;
    const command = job.deployBy ?? (after.declared && only ? only : (said ?? (known.tried && !after.declared ? null : only)));
    if (!command) return null;
    const now = find(after.ways, command);
    // Without your word for this very job, all of it has to be clear and as it was before the job.
    if (!job.deployBy && (!sameWay(before, after) || this.ultra.actions.unsure(job.machineId, job.merged.root))) return null;
    const key = wayKey({ command, def: now?.def });
    return { command, key, health: now?.health ?? known.healthOf?.[key], declared: Boolean(after.declared && now), ownHealth: now?.health !== undefined };
  }

  // --- what only you know ---

  ask(job, title, detail, choices, { words = false, way = null } = {}) {
    this.ultra.jobs.need(job, { kind: 'deploy', title, detail, options: choices.map(([label]) => label), data: { choices: choices.map(([, c]) => c), words, ...(way ? { way } : {}) } });
  }

  askHow(job, { after, known, why = null }, said = null) {
    const commands = [...new Set([said, known.deploy, known.tried, ...after.ways.map((w) => w.command), job.hint?.command, ...after.offers].filter(isPlain))].slice(0, said ? 1 : 3);
    this.ask(
      job,
      commands.length ? tr('“{title}” is merged. How is the project deployed?', { title: job.title }) : tr('“{title}” is merged. How is the project deployed? Vicar found no way of its own in it.', { title: job.title }),
      [why, commands.join('\n'), tr('Vicar remembers the answer for this project. Another way: say the exact command.')].filter(Boolean).join('\n\n'),
      [...commands.map((command) => [tr('Deploy with: {command}', { command }), { do: 'run', command }]), [tr('This project is not deployed'), { do: 'never' }], [tr('Not this time'), { do: 'skip' }]],
      { words: true },
    );
  }

  /** `key` and `command`: the way the answer will be about; without them it is the pipeline of a push. */
  askHealth(job, { key = BY_PUSH, command = null, after = null } = {}, said = null) {
    const push = key === BY_PUSH;
    const offers = [said ?? job.hint?.health].filter(isPlain);
    this.ask(
      job,
      tr('“{title}” is merged. How can Vicar see after a deployment that the service runs?', { title: job.title }),
      [command && tr('Deploy with: {command}', { command }), offers[0], after ? tr('Say an address that has to answer, or a command that has to succeed. Vicar remembers the answer for this project and looks again.') : tr('Say an address that has to answer, or a command that has to succeed. Vicar remembers the answer for this project and deploys after it.')].filter(Boolean).join('\n\n'),
      [...offers.map((health) => [tr('Check with: {check}', { check: health }), { do: 'health', health }]), [push ? tr('The pipeline’s result is enough') : tr('The deployment checks that itself'), { do: 'health', health: '' }], [tr('Not this time'), after ? { do: 'leave', text: after } : { do: push ? 'unpushed' : 'skip' }]],
      { words: 'health', way: { key, command, after } }, // `after`: what the report says of the deployment that was before the question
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
      if (isHeld(job) && !need.data.way?.after) return void (await go()); // your words were "do not"
      // Your own words become the choice to confirm: the command is run exactly as it is shown.
      if (need.data.words === true) return this.askHow(job, { after: { ways: [], offers: [] }, known: {} }, words.trim().slice(0, 1000));
      return void this.askHealth(job, need.data.way, words.trim().slice(0, 1000));
    }
    const c = need.data.choices[pick];
    switch (c.do) {
      case 'run':
        actions.rememberDeploy(...where, { deploy: c.command, tried: undefined, noDeploy: undefined });
        Object.assign(job, { deployBy: c.command, anew: false, deploy: null });
        return void (await go());
      case 'health':
        actions.rememberDeploy(...where, { healthOf: { ...this.known(job, job.merged.root).healthOf, [need.data.way.key]: c.health } });
        if (need.data.way.after) {
          // It is deployed already: only the look at it is done anew.
          Object.assign(job.deploy, { state: 'health', health: c.health, startedAt: Date.now(), at: Date.now(), since: null, good: 0 });
          ultra.jobs.save();
          return this.later();
        }
        return void (await go());
      case 'never':
        actions.rememberDeploy(...where, { noDeploy: true, noDeployAt: job.declares, deploy: undefined, tried: undefined });
        Object.assign(job, { never: true, wanted: false });
        return void (await go());
      case 'grant':
        job.grant.deploy = c.doubts;
        return void (await go());
      case 'unpushed':
        job.hold = { ...job.hold, push: true };
        return void (await go());
      case 'how': // another way than the one that failed
        job.anew = true;
        return void (await go());
      case 'check':
        return void this.askHealth(job, c.way);
      case 'again':
        if (job.deploy?.command) job.deployBy = job.deploy.command;
        job.deploy = null;
        ultra.jobs.save();
        return void (await go());
      case 'look':
        Object.assign(job.deploy, { state: c.state, startedAt: Date.now(), at: Date.now(), since: null, good: 0 });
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

  async start(job, machine, { command, health, key, declared, ownHealth }, { carried, ran }) {
    const { ultra } = this;
    const { thread } = ultra.fleet.locate(threadOf(job));
    if (!thread) return this.failed(job, tr('Its thread is gone, so there is nothing to run it in.'));
    const d = { state: 'starting', kind: 'command', command, health, key, declared, ownHealth, carried, ran, thread: thread.id, boot: this.boot, startedAt: Date.now() };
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
      // Refused, or cut off on the way: whether it began is looked up (begun()), not guessed.
      if (!ultra.active || job.over) return;
      d.error = err.message;
      ultra.jobs.save();
      this.later();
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

  /** One look at a deployment that runs. Whatever happens to it: past its time limit it has an end. */
  async go(job) {
    const { ultra } = this;
    const d = job.deploy;
    if (ultra.finishing.has(job)) return;
    if (d.boot !== this.boot) {
      Object.assign(d, { boot: this.boot, restarted: true });
      ultra.jobs.save();
    }
    try {
      const machine = ultra.fleet.get(job.machineId);
      if (machine?.status !== 'online') throw new Error(tr('{machine} is not connected.', { machine: machine?.label ?? job.machineId }));
      if (d.state === 'starting') await this.begun(job, machine);
      else if (d.state === 'pushing') await this.arrived(job, machine);
      else if (d.state === 'running') await this.command(job, machine);
      else if (d.state === 'pipeline') await this.pipeline(job, machine);
      else if (d.state === 'health') await this.health(job, machine);
      this.blind.delete(job);
    } catch (err) {
      if (!isDeploying(job) || job.deploy !== d || !ultra.active) return;
      if (err.code === 'not_found') return this.failed(job, tr('The thread it ran in is gone, and with it what became of the command.'), null, { unknown: true });
      const since = this.blind.get(job) ?? Date.now(); // in this run of Vicar: after a start the machine has to connect first
      this.blind.set(job, since);
      const limit = this.times[{ starting: 'deploy', running: 'deploy', health: 'health' }[d.state] ?? 'pipeline'];
      if (Date.now() - (d.at ?? d.startedAt) < limit || Date.now() - since < Math.min(limit, this.times.lost)) return;
      this.blind.delete(job);
      this.failed(job, `${tr('Vicar could not look at it any more:')}\n${err.message}`, d.state, { unknown: true });
    } finally {
      if (isDeploying(job)) this.later();
    }
  }

  to(job, patch) {
    if (job.over || !this.ultra.active) return; // going down: it is looked at anew after the start
    Object.assign(job.deploy, patch, patch.state ? { at: Date.now() } : {});
    this.ultra.jobs.save();
  }

  /** Handed over, but no answer came: did it begin? Never run it twice, so without a trace of it you decide. */
  async begun(job, machine) {
    const d = job.deploy;
    const { items } = await machine.call('thread.read', { thread: d.thread, limit: 1000 });
    const item = items.findLast((i) => i.action && i.detail === d.command && !d.ran?.includes(i.id));
    if (item) return this.to(job, { state: 'running', item: item.id });
    this.failed(job, [tr('The command did not begin.'), d.error].filter(Boolean).join('\n'));
  }

  /** Is the push there? Not there for certain: it is pushed anew after all the checks, which cannot deploy twice. */
  async arrived(job, machine) {
    const p = await preparePush(machine, job.merged.root, { head: job.deploy.commit, branch: job.merged.into });
    if (p.state === 'pushed') {
      job.pushed = `${p.remote}/${p.branch}`;
      return this.to(job, { state: 'pipeline', startedAt: Date.now() });
    }
    if (!p.fresh) throw new Error(tr('Whether the push arrived cannot be seen.'));
    job.deploy = null;
    this.ultra.jobs.save();
  }

  async command(job, machine) {
    const d = job.deploy;
    const item = await machine.call('thread.item', { thread: d.thread, item: d.item });
    switch (item?.status) {
      case 'running': {
        if (Date.now() - d.startedAt < this.times.deploy) return;
        const stopped = await machine.call('thread.stopRun', { thread: d.thread, item: d.item }).then(() => true, () => false);
        return this.failed(job, `${stopped ? tr('It did not end in time and was stopped.') : tr('It did not end in time and could not be stopped: it may still run.')}\n${tail(item.output)}`, null, { unknown: true });
      }
      case 'error':
        return this.failed(job, `${tr('The command failed (exit code {code}).', { code: item.code ?? '?' })}\n${tail(item.output)}`);
      case 'done':
        this.to(job, { state: 'health', since: null, good: 0 });
        return this.health(job, machine);
      case 'stopped':
        if (item.code !== undefined) return this.failed(job, `${tr('The command was stopped.')}\n${tail(item.output)}`);
        // Without an exit code the host itself went down under it, as it may when Vicar is updated.
        this.to(job, { state: 'health', cut: true, since: null, good: 0 });
        return this.health(job, machine);
      default:
        return this.failed(job, tr('What became of the command is not recorded any more.'), null, { unknown: true });
    }
  }

  async pipeline(job, machine) {
    const d = job.deploy;
    const files = d.files.filter((f) => f.startsWith('.github/workflows/'));
    const others = files.length < d.files.length; // set off elsewhere, where Vicar cannot look
    const runs = files.length ? await this.runs(machine, job.merged.root, d.commit, files) : null;
    const age = Date.now() - d.startedAt;
    const unrun = d.follow ? [tr('The project’s own deploy command was not run after it.')] : [];
    const bad = (runs ?? []).filter((r) => r.status === 'completed' && !['success', 'skipped', 'neutral'].includes(r.conclusion));
    if (bad.length) return this.failed(job, [...bad.map((r) => `${r.path}: ${r.conclusion} ${r.url}`), ...unrun].join('\n'), 'pipeline');
    if (runs?.length && !d.seen) this.to(job, { seen: true });
    // One that ran a moment ago does not vanish: then gh cannot say it right now.
    const open = runs?.some((r) => r.status !== 'completed') || (d.seen && !runs?.length);
    if (open) {
      if (age < this.times.pipeline) return;
      return this.failed(job, `${tr('The pipeline did not end in time.')}\n${[...(runs ?? []).map((r) => r.url), ...unrun].join('\n')}`, 'pipeline', { unknown: true });
    }
    if (files.length && (runs?.length ?? 0) < files.length && age < this.times.appear) return; // more may show up
    const ran = runs?.some((r) => r.conclusion === 'success');
    if (d.follow) return this.piped(job, !runs || others ? false : ran ? true : null);
    this.to(job, { state: 'health', blind: others || !ran, since: null, good: 0 });
    return this.health(job, machine);
  }

  /** The pipeline is over, and the project's own command comes next. `through`: true, false when that cannot be seen, null when none ran. */
  piped(job, through) {
    if (job.over || !this.ultra.active) return;
    if (through) this.ultra.jobs.went([job.id, ...(job.deploy.carried ?? [])], 'live');
    job.unseen = through === false; // then you are asked before the command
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
    if (!d.health) return d.cut ? this.failed(job, tr('It was cut off, so whether it went through is not certain.'), 'health', { unknown: true }) : this.succeeded(job);
    d.since ??= Date.now();
    if (d.good && Date.now() - d.goodAt < this.times.healthGap) return;
    const address = URL_ONLY.test(d.health);
    const script = address ? askAddress(d.health) : `cd ${shFolder(job.merged.root)} || exit 1\n{ ${d.health}\n} 1>&2`; // what it says is the error, when it fails
    let untrusted = false;
    const error = await machine.exec(script, { timeoutMs: 30_000 }).then((out) => ((untrusted = address && out === 'untrusted'), null), (err) => err.message || '?');
    if (job.over || job.deploy !== d) return;
    if (error === null) {
      this.to(job, { good: d.good + 1, goodAt: Date.now(), untrusted });
      if (d.good < 2) return;
      // It answers, but nothing says that this is the new one.
      return d.cut ? this.failed(job, tr('It was cut off. The service answers, but whether the new version runs is not certain.'), 'health', { unknown: true }) : this.succeeded(job);
    }
    this.to(job, { good: 0 });
    if (Date.now() - d.since < this.times.health) return;
    this.failed(job, `${tr('The service does not answer as it should after the deployment:')}\n${d.health}\n${tail(error)}`, 'health');
  }

  succeeded(job) {
    const { ultra } = this;
    const d = job.deploy;
    if (job.over || !ultra.active) return;
    d.state = d.blind ? 'unknown' : 'done';
    // One that failed before and works now is remembered again.
    if (d.kind === 'command' && this.known(job, job.merged.root).tried === d.command) ultra.actions.rememberDeploy(job.machineId, job.merged.root, { deploy: d.command, tried: undefined });
    job.deployed = [
      d.blind ? tr('Pushed for deployment, but Vicar cannot see from here whether the pipeline went through') : d.health ? tr('Deployed, the service runs') : d.kind === 'pipeline' ? tr('Deployed, the pipeline went through') : tr('Deployed, the command checked it'),
      d.blind && d.health ? tr('the service answers') : null,
      d.untrusted ? tr('its certificate is not trusted, so whether it is valid was not checked') : null,
      d.unrun?.length ? tr('not run besides: {commands}', { commands: d.unrun.join('; ') }) : null,
      job.piped,
      d.restarted ? tr('Vicar restarted meanwhile and is back') : null,
    ].filter(Boolean).join(', ');
    if (!d.blind) ultra.jobs.went([job.id, ...(d.carried ?? [])], 'live');
    ultra.note('deployed', { job: job.id, ok: d.blind ? null : true });
    ultra.done(job);
  }

  /** `at`: from where on it can be looked at once more without deploying again. `unknown`: what runs now is not known. */
  failed(job, why, at = null, { unknown = false } = {}) {
    const { ultra } = this;
    if (job.over || !ultra.active) return;
    job.deploy = { ...job.deploy, state: unknown ? 'unknown' : 'failed' };
    const detail = [unknown ? tr('Whether the service runs, and in which version, is not known.') : null, hidden(why).trim().slice(-3000)].filter(Boolean).join('\n\n');
    ultra.note('deployed', { job: job.id, ok: unknown ? null : false, why: detail.slice(0, 500) });
    const d = job.deploy;
    // The command you named may be the wrong one: it does not run again for another job without a question.
    if (d.kind === 'command' && !unknown && at === null && this.known(job, job.merged.root).deploy === d.command) ultra.actions.rememberDeploy(job.machineId, job.merged.root, { deploy: undefined, tried: d.command });
    const after = unknown ? tr('The deployment failed, the state of the service is not known') : tr('The deployment failed');
    job.tried = after; // whatever you decide next, unless it goes live after all
    const key = d.kind === 'pipeline' ? BY_PUSH : d.key;
    const recheck = at === 'health' && !d.cut && d.health && key && !d.ownHealth;
    const title = tr('“{title}” is merged, but the deployment failed. What now?', { title: job.title });
    this.ask(job, title, detail, [
      ...(at ? [[tr('Look again'), { do: 'look', state: at }]] : []),
      ...(recheck ? [[tr('Check in another way'), { do: 'check', way: { key, command: d.command ?? null, after } }]] : []),
      ...(d.kind === 'pipeline' ? [] : [[tr('Deploy again'), { do: 'again' }]]),
      ...(d.kind === 'pipeline' || d.declared ? [] : [[tr('Deploy in another way'), { do: 'how' }]]),
      [tr('Leave it as it is'), { do: 'leave', text: after }],
    ]);
    if (!ultra.enabled) ultra.progress(`${title}\n\n${detail}`, { spoken: true }); // its question waits until Ultra is on
  }

  /** You ended the job. */
  async halt(job) {
    const d = job.deploy;
    const machine = this.ultra.fleet.get(job.machineId);
    if (d.item && d.state === 'running') await machine?.call('thread.stopRun', { thread: d.thread, item: d.item }).catch(() => {});
    d.state = 'unknown';
    this.ultra.note('deployed', { job: job.id, ok: null, why: 'stopped' });
    this.ultra.progress(d.kind === 'pipeline' ? tr('“{title}” is stopped, but its pipeline goes on: that cannot be stopped from here.', { title: job.title }) : tr('“{title}” is stopped in the middle of its deployment. Look whether the command ended and the service still runs.', { title: job.title }), { spoken: true });
  }
}

const threadOf = (job) => tipsOf(job).findLast((i) => i.thread)?.thread ?? '';

/** Earlier work that goes live only with your yes, in words for you; '' when there is none. */
function whyKept(kept) {
  const why = { open: tr('not everything in it passed its check'), held: tr('you did not want it deployed'), stopped: tr('its job was stopped before it was deployed'), part: tr('a part of its job was left out'), asked: tr('whether to deploy it is still a question to you') };
  const list = kept.filter((k) => k.why.live).map((k) => `“${k.title}” (${k.merged.commit.slice(0, 8)}): ${why[k.why.live]}`);
  return list.length ? `${tr('Earlier work that was kept from going live would go along:')}\n${list.join('\n')}` : '';
}

const tail = (text) => String(text ?? '').trim().slice(-2000);
