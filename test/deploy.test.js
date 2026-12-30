// The last step of a job of Ultra: deploying what was checked and merged. With
// the whole server, a real host and real repositories; "live" is a file next
// to them that the project's own script writes.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { promisify } from 'node:util';
import selfsigned from 'selfsigned';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

const bin = path.join(dir, 'bin');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null', PATH: `${bin}:${process.env.PATH}` });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
// A gh that knows one pipeline: its answer lies in a file.
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n[ "$1" = api ] && cat "${dir}/gh-runs"\n`, { mode: 0o755 });
const ultraTimes = { tick: 100, soon: 20, settle: 300, poll: 30, retry: 100, silence: 300, tidy: 60_000, deployPoll: 50, health: 700, healthGap: 60, appear: 60_000 };

const { waysOf, isHeld, Deployer } = await import('../src/orchestrator/deploy.js');
const { Supervisor } = await import('../src/orchestrator/supervisor.js');
const { ToolRunner } = await import('../src/orchestrator/tools.js');
const { aboutDeploy, forbidden, forbidsDeploy, noToDeploying, wantsDeploy } = await import('../src/orchestrator/words.js');
const { decide } = await import('../src/orchestrator/policy.js');
const { parseActions } = await import('../src/fleet/actions.js');

const world = await fakeWorld();
let v;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const put = (root, file, text) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), text));
/** Every run of its script adds a line to `live`: the commit it was started at. */
const SCRIPT = 'git rev-parse HEAD >> "../$(basename "$PWD").live"\n';
const HEALTH = 'test -s "../$(basename "$PWD").live"';
const WAY = { name: 'Deploy', command: 'sh live.sh', deploy: true, health: HEALTH };
function repo(name, { way = WAY, files = {}, remote = false } = {}) {
  const root = path.join(fs.realpathSync(dir), name);
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  put(root, 'live.sh', SCRIPT);
  if (way) put(root, '.vicar.json', JSON.stringify({ actions: [way] }));
  for (const [f, text] of Object.entries(files)) put(root, f, text);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'first');
  if (remote) {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', `${root}.git`]);
    git(root, 'remote', 'add', 'origin', `${root}.git`);
    git(root, 'push', '-q', 'origin', 'main');
  }
  return { root, there: () => git(`${root}.git`, 'rev-parse', 'main'), live: () => (fs.existsSync(`${root}.live`) ? fs.readFileSync(`${root}.live`, 'utf8').trim().split('\n') : []) };
}

const play = {};
const { Driver } = world.agents.get('claude');
Driver.prototype.send = async function send({ text }) {
  const t = this.thread;
  const role = t.meta.role ?? 'worker';
  const tool = (name, args) => world.host.callTool(t, name, args);
  t.session('s1');
  const { turn } = t;
  await play[role]?.({ text, t, tool, put: (file, words) => put(t.meta.cwd, file, words) });
  if (role === 'orchestrator') t.item({ id: `m-${Math.random()}`, type: 'text', text: 'ok' });
  if (t.turn === turn) await t.turnEnded();
};
const verdict = (state) => async ({ text, tool }) => void (await tool('verdict', { criteria: Array.from({ length: /Criteria:\n([\s\S]*?)\n\n/.exec(text)[1].split('\n').length }, (_x, i) => ({ n: i + 1, state, proof: 'a.txt:1 shows it' })), problems: [] }));
/** One job with one item, which writes a file; finished as soon as it is ready. */
const conduct = (title, folder, { finish = {}, ...more } = {}) => {
  play.reviewer = verdict('met');
  play.worker = async ({ put: write }) => write(`${title}.txt`, `${title}\n`);
  play.orchestrator = async ({ text, tool }) => {
    if (/User: go/.test(text)) assert.equal((await tool('job', { title, goal: 'a', criteria: ['a is there'], folder, items: [{ title: `${title} a`, prompt: 'a', criteria: ['a is there'] }], ...more })).ok, true);
    const ready = /All parts of job (j_\S+)/.exec(text)?.[1];
    if (ready) await tool('finish_job', { job: ready, summary: 'All there.', ...finish });
  };
};
const boot = async () => (await v.api('GET', '/api/bootstrap')).body;
const job = async (title) => (await boot()).ultra.jobs.find((j) => j.title === title);
// Long, since a whole job on a busy machine took more than 12 s; it ends as soon as it is there.
const wait = (title, what, fn) => until(async () => fn(await job(title)), 30_000).catch(async (err) => assert.fail(`${title}, ${what}: ${err.message}: ${JSON.stringify(await job(title))}`));
const over = (title) => wait(title, 'over', (j) => (j?.state === 'done' ? j : null));
const need = (title, re) => wait(title, `asks ${re}`, (j) => j?.needs.find((n) => n.kind === 'deploy' && re.test(n.title)));
const pick = async (n, re) => {
  const option = n.options.findIndex((o) => re.test(o));
  assert.notEqual(option, -1, `${re} in ${n.options}`);
  assert.equal((await v.api('POST', '/api/questions/answer', { session: 'ultra', id: n.id, option })).status, 200);
};
const say = (text) => v.api('POST', '/api/say', { text });
const told = async (re) => (await boot()).transcript.some((e) => re.test(e.text));
const set = (ultra) => v.api('PUT', '/api/settings', { orchestrator: { ultra } });
const start = async () => {
  v = await startVicar(world, { brain: true, ultraTimes });
  await v.signIn();
};

before(async () => {
  await start();
  await v.api('PUT', '/api/settings', { orchestrator: { agent: 'claude', ultra: true, tidyHours: 0 }, sessions: { agent: 'claude' } });
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

test('checked, merged and pushed work is deployed without a question, checked and reported', async () => {
  const { root, live, there } = repo('plain', { remote: true });
  conduct('Plain', root);
  play.reviewer = async (o) => {
    assert.deepEqual(live(), [], 'nothing goes live before the check is over');
    await verdict('met')(o);
  };
  await say('go');
  const j = await over('Plain');
  assert.deepEqual(live(), [j.merged.commit], 'once, and exactly what was merged');
  assert.equal(there(), j.merged.commit);
  assert.equal((await boot()).transcript.some((e) => e.need), false, 'nothing was asked');
  assert.match(j.deployed, /^Deployed, the service runs$/);
  assert.ok(await told(/Merged into main · Pushed to origin\/main · Deployed, the service runs/));
  assert.ok((await v.api('GET', '/api/audit?q=ultra.deploy')).body.items.length);
});

test('"do not deploy" wins, whether you say it or the orchestrator knows it from the rules', async () => {
  const { root, live } = repo('held');
  conduct('Said', root); // the orchestrator missed it
  await say('go, es soll aber nicht gedeployt werden');
  assert.match((await over('Said')).deployed, /Not deployed, as you wanted/);
  assert.equal(fs.existsSync(path.join(root, 'Said.txt')), true, 'merged all the same');
  conduct('Ruled', root, { deploy: false });
  await say('go');
  await over('Ruled');
  assert.deepEqual(live(), []);
});

test('without a clear way you are asked; the answer is run as it was shown and remembered', async () => {
  const { root, live } = repo('unclear', { way: null, files: { 'README.md': 'Run `sh deploy <name>` or `sh tools/deploy.sh all`.\n' } });
  conduct('Unclear', root, { finish: { deploy: 'sh made-up.sh' } });
  await say('go');
  let n = await need('Unclear', /How is the project deployed/);
  assert.deepEqual(n.options, ['Deploy with: sh made-up.sh', 'Deploy with: sh tools/deploy.sh all', 'This project is not deployed', 'Not this time']);
  assert.deepEqual(live(), [], 'a suggestion runs nothing');
  // In your own words: shown once more, exactly as it would run.
  play.orchestrator = async ({ text, tool }) => /User: with/.test(text) && void (await tool('job', { id: (await job('Unclear')).id, need: n.id, answer: 'sh live.sh' }));
  await say('with sh live.sh');
  n = await wait('Unclear', 'own words', (j) => j.needs.find((x) => x.options[0] === 'Deploy with: sh live.sh'));
  assert.deepEqual(live(), []);
  await pick(n, /^Deploy with/);
  await pick(await need('Unclear', /see after a deployment/), /checks that itself/);
  await over('Unclear');
  assert.equal(live().length, 1);
  conduct('Again', root);
  await say('go');
  assert.match((await over('Again')).deployed, /^Deployed/);
  assert.equal(live().length, 2, 'without a question this time');
});

test('a project that is not deployed is asked about once', async () => {
  const { root, live } = repo('library', { way: null });
  conduct('Library', root);
  await say('go');
  await pick(await need('Library', /found no way/), /is not deployed/);
  assert.equal((await over('Library')).deployed, null);
  conduct('Library 2', root);
  await say('go');
  await over('Library 2');
  assert.deepEqual(live(), []);
});

test('a way that the job itself brought or changed is not established', async () => {
  const { root, live } = repo('changed', { way: null, files: { 'package.json': JSON.stringify({ scripts: { deploy: 'sh live.sh' } }) } });
  conduct('Changed', root);
  play.worker = async ({ put: write }) => write('package.json', JSON.stringify({ scripts: { deploy: 'sh live.sh && true' } }));
  await say('go');
  const n = await need('Changed', /How is the project deployed/);
  assert.deepEqual([n.options[0], live()], ['Deploy with: npm run deploy', []]);
  await pick(n, /Not this time/);
  await over('Changed');
  assert.deepEqual(live(), []);
});

test('defects you accepted, and what lies in the folder unchecked, do not go live by themselves', async () => {
  const { root, live } = repo('open');
  conduct('Open', root);
  play.reviewer = verdict('missing');
  await say('go');
  const rests = await wait('Open', 'rests', (j) => (j?.state === 'gave_up' ? j : null));
  assert.equal((await v.api('POST', `/api/jobs/${rests.id}/defects`, { action: 'accept' })).body.ok, true);
  await pick(await wait('Open', 'merge', (j) => j?.needs.find((n) => n.kind === 'merge')), /^Merge$/);
  assert.match((await over('Open')).deployed, /not everything in it passed its check/);
  assert.deepEqual(live(), []);

  conduct('Dirty', root);
  put(root, 'yours.txt', 'half done\n');
  await say('go');
  const n = await need('Dirty', /Deploy it\?/);
  assert.match(n.detail, /yours\.txt/);
  assert.deepEqual(live(), []);
  fs.rmSync(path.join(root, 'yours.txt'));
  await pick(n, /Look again/);
  // The folder is clean now, but the defects of the job before are still in it.
  const below = await wait('Dirty', 'what is below', (j) => j.needs.find((x) => x.id !== n.id));
  assert.match(below.detail, /“Open” \(\w{8}\): not everything in it passed/);
  assert.doesNotMatch(below.detail, /yours\.txt/);
  assert.deepEqual(live(), []);
  await pick(below, /all the same/);
  assert.match((await over('Dirty')).deployed, /service runs/);
  assert.equal(live().length, 1);
  conduct('After', root);
  await say('go');
  assert.match((await over('After')).deployed, /service runs/);
  assert.equal(live().length, 2, 'it is live with your yes: not asked again');
});

test('"do not deploy" counts, too, when you write it to the first agent of work that rests with defects', async () => {
  const { root, live } = repo('rested');
  conduct('Rested', root);
  play.reviewer = verdict('missing');
  let first = null;
  const { worker } = play;
  play.worker = (o) => ((first ??= o.t.id), worker(o));
  await say('go');
  const j = await wait('Rested', 'rests', (x) => (x?.state === 'gave_up' ? x : null));
  assert.notEqual(j.items[0].thread, `local/${first}`, 'a fresh agent had taken over');
  play.reviewer = verdict('met');
  assert.equal((await v.api('POST', `/api/threads/${encodeURIComponent(`local/${first}`)}/send`, { text: 'Go on, but do not deploy it.' })).status, 200);
  const done = await over('Rested');
  assert.ok(done.merged);
  assert.match(done.deployed, /as you wanted/);
  assert.deepEqual(live(), []);
});

test('"do not deploy" counts in the thread of an agent that was replaced while the job goes on', async () => {
  const { root, live } = repo('replaced');
  conduct('Replaced', root);
  let first = null;
  let said = null;
  const { worker } = play;
  play.worker = async (o) => {
    first ??= o.t.id;
    // The fresh agent is at work when you write to the one before it.
    if (o.t.id !== first) said ??= (await v.api('POST', `/api/threads/${encodeURIComponent(`local/${first}`)}/send`, { text: 'Do not deploy it.' })).status;
    return worker(o);
  };
  play.reviewer = (o) => verdict(said ? 'met' : 'missing')(o);
  await say('go');
  assert.match((await over('Replaced')).deployed, /as you wanted/);
  assert.equal(said, 200);
  assert.deepEqual(live(), []);
});

/** A job with two parts that do not depend on each other: the second never gets done, and you leave it out. */
const partly = async (title, root) => {
  conduct(title, root);
  const { orchestrator } = play;
  const parts = ['one', 'two'].map((p) => ({ title: `${title} ${p}`, prompt: `part ${p}`, criteria: [`${p} is there`] }));
  const lost = new Set();
  let heard = '';
  play.orchestrator = async (o) => {
    if (/User: go/.test(o.text)) return void assert.equal((await o.tool('job', { title, goal: 'both', criteria: ['both are there'], folder: root, items: parts })).ok, true);
    if (/All parts of job/.test(o.text)) heard = o.text;
    return orchestrator(o);
  };
  play.worker = async ({ text, t, put: write }) => {
    if (/part two/.test(text)) lost.add(t);
    if (lost.has(t)) return void (await t.turnEnded({ state: 'error', error: 'no way on' }));
    write(`${title}.txt`, 'one\n');
  };
  await say('go');
  await pick(await wait(title, 'stuck', (j) => j?.needs.find((n) => n.kind === 'stuck')), /^Leave it out$/);
  return () => heard;
};

test('a part you left out keeps the rest from going live by itself, also with the next job', async () => {
  const { root, live } = repo('partly');
  const heard = await partly('Partly', root);
  let n = await need('Partly', /Deploy it\?/);
  assert.match(n.detail, /Not finished, and left out by you: “Partly two”/);
  assert.match(heard(), /Left out by the user[^\n]*"Partly two"/);
  assert.equal(fs.existsSync(path.join(root, 'Partly.txt')), true, 'what passed is merged');
  assert.deepEqual(live(), []);
  // Not decided yet: the next job lies on top and names it.
  conduct('Upon', root);
  await say('go');
  const upon = await need('Upon', /Deploy it\?/);
  assert.match(upon.detail, /“Partly” \(\w{8}\): a part of its job was left out/);
  assert.deepEqual(live(), []);
  await pick(upon, /Not this time/);
  await over('Upon');
  n = await need('Partly', /Deploy it\?/);
  await pick(n, /Not this time/);
  assert.match((await over('Partly')).deployed, /Not deployed/);
  assert.deepEqual(live(), []);
});

test('a part you left out leads to a question before a push that deploys', async () => {
  const flow = '.github/workflows/site.yml';
  const { root, there } = repo('partly-push', { way: null, remote: true, files: { [flow]: 'on: push\njobs:\n  x:\n    steps:\n      - run: npm run deploy\n' } });
  const old = there();
  await partly('Partly push', root);
  const n = await wait('Partly push', 'push', (j) => j?.needs.find((x) => x.kind === 'push'));
  assert.match(n.detail, /sets off a deployment[\s\S]*left out by you: “Partly push two”/);
  assert.equal(there(), old);
  await pick(n, /Leave it unpushed/);
  await over('Partly push');
  assert.equal(there(), old);
});

test('"don’t make it live" holds the job when the orchestrator misses it, also said later', async () => {
  const { root, live } = repo('other-words');
  conduct('Worded', root);
  await say("go, but don't make it live");
  assert.match((await over('Worded')).deployed, /Not deployed, as you wanted/);
  const later = repo('other-words-later');
  let go;
  const met = new Promise((resolve) => (go = resolve));
  conduct('Worded later', later.root);
  play.reviewer = async (o) => (await met, verdict('met')(o));
  await say('go');
  await wait('Worded later', 'being checked', (j) => j?.items[0].state === 'checking');
  await say("don't push it live");
  go();
  const n = await need('Worded later', /Deploy it\?/);
  assert.match(n.detail, /“don't push it live”/);
  await pick(n, /Not this time/);
  await over('Worded later');
  assert.deepEqual([live(), later.live()], [[], []]);
});

test('work you held back does not go live with the next job, also when its job is gone from the list', async () => {
  const { root, live } = repo('below');
  conduct('Held', root);
  await say('go, but do not deploy it');
  const { id } = await over('Held');
  assert.equal((await v.api('DELETE', `/api/jobs/${id}`)).status, 200);
  await v.stop();
  await start();
  conduct('On top', root);
  await say('go');
  let n = await need('On top', /Deploy it\?/);
  assert.match(n.detail, /“Held” \(\w{8}\): you did not want it deployed/);
  assert.deepEqual(live(), []);
  await pick(n, /Not this time/);
  await over('On top');
  conduct('On top 2', root);
  await say('go');
  n = await need('On top 2', /Deploy it\?/);
  assert.match(n.detail, /“Held”[\s\S]*“On top”/);
  await pick(n, /all the same/);
  assert.match((await over('On top 2')).deployed, /service runs/);
  assert.equal(live().length, 1);
});

test('held work does not get out with the push of the next job, nor live through its pipeline', async () => {
  const flow = '.github/workflows/site.yml';
  const { root, there } = repo('below-push', { way: null, remote: true, files: { [flow]: 'on: push\njobs:\n  x:\n    steps:\n      - run: npm run deploy\n' } });
  const old = there();
  const asked = (title) => wait(title, 'push', (j) => j?.needs.find((x) => x.kind === 'push'));
  conduct('Kept', root, { push: false, deploy: false });
  await say('go');
  await over('Kept');
  conduct('Next', root);
  await say('go');
  let n = await asked('Next');
  assert.match(n.detail, /did not want pushed would go along:\n“Kept”/);
  assert.match(n.detail, /kept from going live would go along:\n“Kept” .*you did not want it deployed/);
  assert.equal(there(), old);
  fs.writeFileSync(path.join(dir, 'gh-runs'), `${flow}\tcompleted\tsuccess\thttps://example.com/4\n`);
  await pick(n, /^Push$/);
  const j = await over('Next');
  assert.match(j.deployed, /pipeline went through/);
  assert.equal(there(), j.merged.commit);
});

test('a declared command runs after the pipeline of the push, and only when that went through', async () => {
  const flow = '.github/workflows/image.yml';
  const { root, live, there } = repo('both', { remote: true, files: { [flow]: 'on: push\njobs:\n  x:\n    steps:\n      - run: docker push example.com/x\n' } });
  const runs = (...r) => fs.writeFileSync(path.join(dir, 'gh-runs'), `${[flow, ...r].join('\t')}\n`);
  runs('in_progress', '', 'https://example.com/5');
  conduct('Both', root);
  await say('go');
  const { merged } = await wait('Both', 'pushed', (j) => j?.state === 'deploying' && j.pushed && j);
  assert.equal(there(), merged.commit);
  assert.deepEqual(live(), [], 'it waits for the pipeline');
  runs('completed', 'success', 'https://example.com/5');
  assert.match((await over('Both')).deployed, /^Deployed, the service runs, the pipeline of the push went through$/);
  assert.deepEqual(live(), [merged.commit]);

  runs('completed', 'failure', 'https://example.com/6');
  conduct('Both 2', root);
  await say('go');
  const n = await need('Both 2', /deployment failed/);
  assert.match(n.detail, /image\.yml: failure[\s\S]*own deploy command was not run/);
  assert.equal(live().length, 1);
  await pick(n, /Leave it/);
  await over('Both 2');
});

test('a deployment that fails is reported, also when only the service does not come up', async () => {
  const { root, live } = repo('failing', { way: { ...WAY, command: 'sh live.sh; echo no space left; test -e ../go', health: 'test -e ../up' } });
  conduct('Failing', root);
  await say('go');
  let n = await need('Failing', /deployment failed/);
  assert.match(n.detail, /exit code 1[\s\S]*no space left/);
  assert.equal(live().length, 1, 'not tried again by itself');
  fs.writeFileSync(path.join(dir, 'go'), '');
  await pick(n, /Deploy again/);
  n = await wait('Failing', 'health', (j) => j?.needs.find((x) => /does not answer/.test(x.detail)));
  assert.equal(live().length, 2);
  fs.writeFileSync(path.join(dir, 'up'), '');
  await pick(n, /Look again/);
  assert.match((await over('Failing')).deployed, /service runs/);
  assert.equal(live().length, 2, 'looking again deploys nothing');
});

test('a broken .vicar.json leads to a question, not to another way; "deploy": false counts all the same', async () => {
  const files = { 'package.json': JSON.stringify({ scripts: { deploy: 'sh live.sh' } }) };
  const broken = repo('broken', { way: null, files: { ...files, '.vicar.json': '{"deploy": "false"}' } });
  conduct('Unreadable', broken.root);
  await say('go');
  const n = await need('Unreadable', /How is the project deployed/);
  assert.match(n.detail, /\.vicar\.json: /);
  await pick(n, /Not this time/);
  await over('Unreadable');
  const link = repo('link', { way: null, files });
  fs.symlinkSync('package.json', path.join(link.root, '.vicar.json'));
  git(link.root, 'add', '-A');
  git(link.root, 'commit', '-qm', 'link');
  conduct('Linked', link.root);
  await say('go');
  const l = await need('Linked', /How is the project deployed/);
  assert.match(l.detail, /\.vicar\.json: it cannot be read/);
  await pick(l, /Not this time/);
  await over('Linked');
  const off = repo('switched-off', { way: null, files: { ...files, '.vicar.json': '{"deploy": false, "actions": [{"name": "x", "command": "sh live.sh", "deploy": "yes"}]}' } });
  conduct('Switched off', off.root);
  await say('go');
  await over('Switched off');
  assert.deepEqual([broken.live(), link.live(), off.live()], [[], [], []]);
});

test('a no in a list holds the job; "ask me first" leads to the question, whatever the orchestrator makes of it', async () => {
  const { root, live } = repo('terms');
  conduct('Listed', root);
  await say('go. Do not:\n- change the database\n- deploy');
  assert.match((await over('Listed')).deployed, /Not deployed, as you wanted/);
  const { root: other, live: there } = repo('asked first');
  conduct('Terms', other);
  await say('go, and ask me before you deploy');
  const n = await need('Terms', /Deploy it\?/);
  assert.match(n.detail, /You said: “go, and ask me before you deploy”/);
  assert.deepEqual([live(), there()], [[], []]);
  await pick(n, /all the same/);
  const j = await over('Terms');
  assert.match(j.deployed, /service runs/);
  assert.deepEqual(there(), [j.merged.commit]);
  conduct('Clear', other);
  await say('go and deploy it');
  assert.match((await over('Clear')).deployed, /service runs/);
});

test('every word of yours counts: in a message of its own, a later change, an answer, a thread', async () => {
  const { root, live } = repo('words');
  let go;
  const hold = (title) => {
    conduct(title, root);
    const until_ = new Promise((resolve) => (go = resolve));
    play.reviewer = async (o) => (await until_, verdict('met')(o));
    return say('go').then(() => wait(title, 'being checked', (j) => j?.items[0].state === 'checking' && j));
  };
  // The orchestrator does nothing with it; it may mean this job, so you are asked.
  await hold('Alone');
  await say('and please do not deploy that');
  go();
  let n = await need('Alone', /Deploy it\?/);
  assert.match(n.detail, /You said meanwhile: “and please do not deploy that”/);
  await pick(n, /Not this time/);
  await over('Alone');
  // It took up nothing from it either: the next job asks as well. Then it is settled.
  conduct('Next one', root);
  await say('go');
  n = await need('Next one', /Deploy it\?/);
  assert.match(n.detail, /You said meanwhile/);
  await pick(n, /all the same/);
  assert.match((await over('Next one')).deployed, /service runs/);
  assert.equal(live().length, 1);
  // A change of the job, whose words the orchestrator did not pass on.
  const { id } = await hold('Changed later');
  play.orchestrator = async ({ text, tool }) => /User: note/.test(text) && void (await tool('job', { id, assumptions: ['blue'] }));
  await say('note that it is blue, and do not deploy it');
  await wait('Changed later', 'noted', (j) => j.assumptions.length);
  go();
  assert.match((await over('Changed later')).deployed, /Not deployed, as you wanted/);
  // Written to its agent.
  const { items } = await hold('In its thread');
  assert.equal((await v.api('POST', `/api/threads/${encodeURIComponent(items[0].thread)}/send`, { text: 'nice, but do not deploy it' })).status, 200);
  go();
  assert.match((await over('In its thread')).deployed, /Not deployed, as you wanted/);
  // The answer to a question about it.
  const asked = await hold('Asked');
  play.orchestrator = async ({ text, tool }) => {
    if (/User: put/.test(text)) await tool('ask_user', { question: 'Which colour?', why: 'the paint', job: asked.id });
    if (/User: blue/.test(text)) await tool('job', { need: (await job('Asked')).needs[0].id, answer: 'blue' });
  };
  await say('put the question');
  await wait('Asked', 'question', (j) => j.needs.find((x) => x.kind === 'ask'));
  await say('blue, and do not deploy it');
  await wait('Asked', 'answered', (j) => !j.needs.length);
  go();
  assert.match((await over('Asked')).deployed, /Not deployed, as you wanted/);
  assert.equal(live().length, 1);
});

test('a tapped "do not deploy" counts like a spoken one: on the phone, in the thread and to the orchestrator', async () => {
  const { root, live } = repo('taps');
  const tap = async (session, id, option) => assert.equal((await v.api('POST', '/api/questions/answer', { session, id, option })).status, 200);
  /** A job whose agent asks before it goes on; `by` answers. */
  const asks = async (title, question, options, by) => {
    conduct(title, root);
    const { worker } = play;
    play.worker = async (o) => {
      await o.t.ask({ kind: 'question', title: question, questions: [{ question, options: options.map((label) => ({ label })) }] });
      await worker(o);
    };
    await say('go');
    const { thread } = (await wait(title, 'its agent asks', (j) => j?.items[0].thread && world.get(j.items[0].thread)?.summary().asks.length && j)).items[0];
    const { id } = world.get(thread).summary().asks[0];
    await until(async () => JSON.stringify((await boot()).fleet).includes(id));
    await by(thread, id);
  };
  await asks('Tapped', 'It is ready. What about the server?', ['Go on', 'Do not deploy it'], (thread, id) => tap(thread, id, 1));
  assert.match((await over('Tapped')).deployed, /Not deployed, as you wanted/);

  // A bare "no" gets its meaning from the question, so you are asked.
  const question = 'Shall it be deployed afterwards?';
  const byWeb = async (thread, ask) => assert.equal((await v.api('POST', `/api/threads/${encodeURIComponent(thread)}/answer`, { ask, reply: { answers: { [question]: 'No' } } })).status, 200);
  for (const [title, by] of [['No on the phone', (thread, id) => tap(thread, id, 1)], ['No in the thread', byWeb]]) {
    await asks(title, question, ['Yes', 'No'], by);
    const n = await need(title, /Deploy it\?/);
    assert.match(n.detail, /Shall it be deployed afterwards\? – No/);
    await pick(n, /Not this time/);
    await over(title);
  }

  // The orchestrator's own question, without a job; it makes nothing of the answer.
  for (const [title, options, quote] of [['Own question', ['Go on', 'Do not deploy'], /“Do not deploy”/], ['Own question, no', ['Yes', 'No'], /afterwards\? – No”/]]) {
    let go;
    conduct(title, root);
    const met = new Promise((resolve) => (go = resolve));
    play.reviewer = async (o) => (await met, verdict('met')(o));
    await say('go');
    await wait(title, 'being checked', (j) => j?.items[0].state === 'checking');
    const { orchestrator } = play;
    play.orchestrator = async (o) => {
      if (/User: ask away/.test(o.text)) assert.equal((await o.tool('ask_user', { question, options, why: 'the server' })).ok, true);
      else await orchestrator(o);
    };
    await say('ask away');
    const q = await until(async () => (await boot()).orchestrator.question);
    await tap('orchestrator', q.id, 1);
    go();
    const n = await need(title, /Deploy it\?/);
    assert.match(n.detail, quote);
    await pick(n, /Not this time/);
    await over(title);
  }
  assert.equal(live().length, 0);
});

test('a bare no is about the question it answers', () => {
  for (const [q, a] of [['Shall I deploy it?', 'No'], ['Soll das live gehen?', 'Nein'], ['Deploy now?', ['Not now']], ['Deploy now?', 'Später']]) assert.equal(noToDeploying({ [q]: a })?.how, 'unclear', `${q} ${a}`);
  for (const [q, a] of [['Shall I deploy it?', 'Yes'], ['Shall I add a test?', 'No'], ['Shall I rename the deploy script?', 'No']]) assert.equal(noToDeploying({ [q]: a }), null, `${q} ${a}`);
  for (const none of [undefined, null, {}]) assert.equal(noToDeploying(none), null);
});

const slow = { ...WAY, command: 'sh live.sh; while [ ! -e "../$(basename "$PWD").go" ]; do sleep 0.05; done' };

test('talk about deploying that is no clear go-ahead leads to the question, in a message of its own as well', async () => {
  const { root, live } = repo('vague');
  let go;
  conduct('Vague', root);
  const met = new Promise((resolve) => (go = resolve));
  play.reviewer = async (o) => (await met, verdict('met')(o));
  await say('go');
  await wait('Vague', 'being checked', (j) => j?.items[0].state === 'checking');
  // The orchestrator does nothing with either; the later one does not replace the first.
  await say('Das Deployment macht Mike');
  await say('deploy am Freitag');
  go();
  let n = await need('Vague', /Deploy it\?/);
  assert.match(n.detail, /“Das Deployment macht Mike”[\s\S]*“deploy am Freitag”/);
  assert.equal(live().length, 0);
  await pick(n, /Not this time/);
  await over('Vague');
  // Said while no job was open: the next one asks, and your yes settles it.
  await say('deployment is up to the ops team');
  conduct('Vague 2', root);
  await say('go');
  n = await need('Vague 2', /Deploy it\?/);
  assert.match(n.detail, /“deployment is up to the ops team”/);
  assert.equal(live().length, 0);
  await pick(n, /all the same/);
  assert.match((await over('Vague 2')).deployed, /service runs/);
  conduct('Vague 3', root);
  await say('go');
  assert.match((await over('Vague 3')).deployed, /service runs/);
  assert.equal(live().length, 2);
});

test('the answer to how a project is deployed is no unclear talk that makes this or the next job ask', async () => {
  const { root, live } = repo('answered', { way: null });
  conduct('Answered', root);
  await say('go');
  let n = await need('Answered', /How is the project deployed/);
  assert.equal(aboutDeploy('deploy it with sh live.sh').how, 'unclear');
  play.orchestrator = async ({ text, tool }) => /User: deploy it with/.test(text) && void (await tool('job', { need: n.id, answer: 'sh live.sh' }));
  await say('deploy it with sh live.sh');
  n = await wait('Answered', 'own words', (j) => j.needs.find((x) => x.options[0] === 'Deploy with: sh live.sh'));
  await pick(n, /^Deploy with/);
  await pick(await need('Answered', /see after a deployment/), /checks that itself/);
  await over('Answered');
  assert.equal(live().length, 1);
  conduct('Answered 2', root);
  await say('go');
  await over('Answered 2');
  assert.equal(live().length, 2);
});

test('an answer releases only what was said with it, and one that lets nothing go releases nothing', () => {
  const settle = (choice, said, talk) => {
    const at = (text) => ({ unclear: [{ text, at: 1 }] });
    const [job, other] = [at(talk), at(talk)];
    const jobs = { ...at(talk), open: () => [job, other] };
    Supervisor.prototype.understood.call({ jobs }, job, { data: { choices: [choice] } }, choice ? 0 : -1, said);
    return [job, other, jobs].map((x) => x.unclear.length);
  };
  const mike = 'Das Deployment macht Mike';
  assert.deepEqual(settle({ do: 'grant' }, 'deploy it anyway', 'deploy it anyway'), [0, 0, 0]);
  assert.deepEqual(settle({ do: 'grant' }, '', mike), [1, 1, 1]);
  assert.deepEqual(settle({ do: 'skip' }, mike, mike), [1, 1, 1]);
  assert.deepEqual(settle(null, mike, mike), [0, 1, 1]);
  assert.deepEqual(settle({ do: 'run', command: 'sh live.sh' }, '', 'deploy with sh live.sh'), [0, 0, 0]);
  assert.deepEqual(settle({ do: 'run', command: 'deploy' }, '', 'deploy am Freitag'), [1, 1, 1], 'a word is no command you named');
});

test('deploying Vicar restarts it in the middle: the command goes on, and Vicar reports when it is back', async () => {
  const { root, live } = repo('itself', { way: slow });
  conduct('Itself', root);
  await say('go');
  await until(() => live().length === 1, 12_000);
  await wait('Itself', 'deploying', (j) => j.state === 'deploying');
  await v.stop();
  fs.writeFileSync(`${root}.go`, '');
  await start();
  assert.match((await over('Itself')).deployed, /service runs, Vicar restarted meanwhile and is back/);
  assert.equal(live().length, 1, 'not deployed twice');
  assert.ok(await told(/Deployed, the service runs, Vicar restarted meanwhile/));
});

/** A service with a certificate of its own, as Vicar has it: { url, stop }. */
async function selfSigned() {
  const { private: key, cert } = await selfsigned.generate([{ name: 'commonName', value: 'test' }], { keySize: 2048 });
  const server = https.createServer({ key, cert }, (_req, res) => res.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `https://127.0.0.1:${server.address().port}/`, stop: () => (server.closeAllConnections(), new Promise((r) => server.close(r))) };
}

test('Vicar deploys itself and is looked at by its https address with a self-signed certificate', async () => {
  const service = await selfSigned();
  try {
    const { root, live } = repo('itself-tls', { way: { ...slow, health: service.url } });
    conduct('Itself TLS', root);
    await say('go');
    await until(() => live().length === 1, 12_000);
    await wait('Itself TLS', 'deploying', (j) => j.state === 'deploying');
    await v.stop();
    fs.writeFileSync(`${root}.go`, '');
    await start();
    assert.match((await over('Itself TLS')).deployed, /^Deployed, the service runs, its certificate is not trusted.*, Vicar restarted meanwhile/);
    // The same look on its own: an address with a password is not tried without a valid certificate.
    const exec = async (script) => (await promisify(execFile)('sh', ['-c', script])).stdout;
    const at = (health) => look({ state: 'health', health, good: 0 }, { exec });
    assert.equal((await at(service.url)).state, 'done');
    const secret = await at(service.url.replace('//', '//me:pw@'));
    assert.deepEqual([secret.state, /certificate/i.test(secret.needs[0].detail)], ['failed', true]);
    await service.stop();
    assert.equal((await at(service.url)).state, 'failed', 'down is down');
  } finally {
    await service.stop().catch(() => {});
  }
});

test('"this project is not deployed" gives way to your word and to what the project declares later', async () => {
  const { root, live } = repo('never', { way: null });
  const run = (title, words = 'go') => (conduct(title, root), say(words));
  await run('Never 1');
  await pick(await need('Never 1', /found no way/), /is not deployed/);
  assert.equal((await over('Never 1')).deployed, null);
  await run('Never 2');
  assert.match((await over('Never 2')).deployed, /you said once that this project is not deployed/);
  await run('Never 3', 'go and deploy it');
  await pick(await need('Never 3', /How is the project deployed/), /is not deployed/);
  await over('Never 3');
  assert.deepEqual(live(), []);
  put(root, '.vicar.json', JSON.stringify({ actions: [WAY] }));
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'declared');
  await run('Never 4');
  assert.match((await over('Never 4')).deployed, /service runs/);
  assert.equal(live().length, 1);
});

test('several declared ways, and none is wanted: that answer stays until the declaration changes', async () => {
  const { root, live } = repo('two-ways', { way: null, files: { '.vicar.json': JSON.stringify({ actions: [WAY, { ...WAY, name: 'B', command: 'sh live.sh b' }] }) } });
  conduct('Two 1', root);
  await say('go');
  await pick(await need('Two 1', /How is the project deployed/), /is not deployed/);
  await over('Two 1');
  conduct('Two 2', root);
  await say('go');
  assert.match((await over('Two 2')).deployed, /you said once/);
  assert.deepEqual(live(), []);
});

test('a wrong command and a wrong check can be corrected, and a failed command does not run again unasked', async () => {
  const { root, live } = repo('typo', { way: null, files: { 'README.md': 'Run `sh deploy.sh` or `sh ./deploy.sh`.\n' } });
  const answers = async (title, n, words, first) => {
    play.orchestrator = async ({ text, tool }) => /User: use/.test(text) && void (await tool('job', { need: n.id, answer: words }));
    await say(`use ${words}`);
    await pick(await wait(title, words, (j) => j.needs.find((x) => x.options[0] === `${first}: ${words}`)), new RegExp(`^${first}`));
  };
  conduct('Typo', root);
  await say('go');
  await pick(await need('Typo', /How is/), /sh deploy\.sh$/);
  await pick(await need('Typo', /see after/), /checks that itself/);
  let n = await need('Typo', /deployment failed/);
  await pick(n, /Leave it/);
  assert.match((await over('Typo')).deployed, /The deployment failed/);
  conduct('Typo 2', root);
  await say('go');
  n = await need('Typo 2', /How is/);
  assert.equal(n.options[0], 'Deploy with: sh deploy.sh', 'only offered');
  await pick(n, /sh deploy\.sh$/);
  await pick(await need('Typo 2', /deployment failed/), /Deploy in another way/);
  await answers('Typo 2', await need('Typo 2', /How is/), 'sh live.sh', 'Deploy with');
  await answers('Typo 2', await need('Typo 2', /see after/), 'test -e ../nowhere', 'Check with');
  n = await need('Typo 2', /deployment failed/);
  assert.equal(live().length, 1);
  await pick(n, /Check in another way/);
  await answers('Typo 2', await need('Typo 2', /see after/), HEALTH, 'Check with');
  assert.match((await over('Typo 2')).deployed, /service runs/);
  assert.equal(live().length, 1, 'only looked at anew');
  conduct('Typo 3', root);
  await say('go');
  assert.match((await over('Typo 3')).deployed, /service runs/);
  assert.equal(live().length, 2, 'both answers are remembered');
  // What never fails can be taken back as well.
  const place = { machine: 'local', cwd: root };
  const said = async () => (await v.api('GET', `/api/actions/deploy?${new URLSearchParams(place)}`)).body.said;
  assert.equal((await said()).command, 'sh live.sh');
  assert.ok((await said()).health.includes(HEALTH));
  assert.equal((await v.api('POST', '/api/actions/deploy/forget', place)).status, 200);
  assert.equal(await said(), null);
  conduct('Typo 4', root);
  await say('go');
  await pick(await need('Typo 4', /How is/), /Not this time/);
  await over('Typo 4');
  assert.equal(live().length, 2);
});

test('the check of a pipeline can be corrected after it failed', async () => {
  const r = await look({ kind: 'pipeline', state: 'health', health: 'h', good: 0 }, { exec: async () => assert.fail('down') });
  assert.ok(labels(r).includes('Check in another way'));
  assert.deepEqual(r.needs[0].data.choices.find((c) => c.do === 'check').way.key, 'push');
});

test('nothing is merged into the folder while a deployment runs there, and none begins during a merge', async () => {
  const { root, live, there } = repo('shared', { way: { ...WAY, command: 'sh live.sh; ls > ../shared.saw; while [ ! -e ../shared.go ]; do sleep 0.05; done; ls >> ../shared.saw; test -e ../shared.fine' }, remote: true });
  const merged = (title) => fs.existsSync(path.join(root, `${title}.txt`));
  const saw = () => fs.readFileSync(`${root}.saw`, 'utf8');
  conduct('First', root);
  await say('go');
  await until(() => live().length === 1, 12_000);
  conduct('Second', root);
  await say('go, but do not deploy it');
  await wait('Second', 'checked', (j) => j?.summary);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(merged('Second'), false, 'it waits for the command');
  fs.writeFileSync(`${root}.go`, '');
  const n = await need('First', /deployment failed/);
  assert.doesNotMatch(saw(), /Second/);
  await over('Second');

  // Now the other way round: the next one is about to be merged and waits for the server.
  fs.writeFileSync(path.join(dir, 'slow-pack'), `#!/bin/sh\n: > "${root}.fetching"\ni=0; while [ ! -e "${root}.fetched" ] && [ $i -lt 200 ]; do i=$((i+1)); sleep 0.05; done\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
  git(root, 'config', 'remote.origin.uploadpack', path.join(dir, 'slow-pack'));
  conduct('Third', root);
  await say('go, but do not deploy it');
  await until(() => fs.existsSync(`${root}.fetching`), 12_000);
  await pick(n, /Deploy again/);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(merged('Third'), false);
  const early = (await job('First')).needs;
  assert.deepEqual([live().length, early], [1, []], 'not begun, and not asked before it is known what is in the folder');
  fs.writeFileSync(`${root}.fetched`, '');
  const third = await over('Third');
  assert.equal(there(), third.merged.commit);
  const along = await need('First', /Deploy it\?/);
  assert.match(along.detail, /“Second”.*did not want it deployed\n“Third”.*did not want it deployed/);
  assert.equal(live().length, 1);
  fs.writeFileSync(`${root}.fine`, '');
  await pick(along, /all the same/);
  assert.match((await over('First')).deployed, /service runs/);
});

test('its thread deleted in the middle: reported as failed, and other jobs go on', async () => {
  const { root, live } = repo('deleted', { way: slow });
  conduct('Deleted', root);
  await say('go');
  await until(() => live().length === 1, 12_000);
  const { items } = await wait('Deleted', 'deploying', (j) => j.state === 'deploying' && j);
  assert.equal((await v.api('DELETE', `/api/threads/${encodeURIComponent(items[0].thread)}`)).status, 200);
  const n = await need('Deleted', /deployment failed/);
  assert.match(n.detail, /is not known[\s\S]*thread it ran in is gone/);
  fs.writeFileSync(`${root}.go`, '');
  conduct('After it', root);
  await say('go');
  assert.match((await over('After it')).deployed, /service runs/);
  await pick(n, /Leave it/);
  assert.match((await over('Deleted')).deployed, /state of the service is not known/);
});

test('a project that cannot be looked at before the deployment is a question', async () => {
  const { root, live } = repo('unread');
  conduct('Unread', root, { merge: false });
  await say('go');
  const m = await wait('Unread', 'merge', (j) => j?.needs.find((x) => x.kind === 'merge'));
  // Merged, and then a git that cannot say what is in the folder.
  put(root, '.git/hooks/post-merge', '#!/bin/sh\nprintf broken > .git/index\n');
  fs.chmodSync(path.join(root, '.git/hooks/post-merge'), 0o755);
  await pick(m, /^Merge$/);
  const n = await wait('Unread', 'asks', (j) => j.needs[0]);
  assert.deepEqual(live(), []);
  assert.match(n.title, /Deploy it\?|How is/);
});

test('switched off in the middle, the deployment is still followed and reported; none begins', async () => {
  const { root, live } = repo('off', { way: slow });
  conduct('Off', root);
  await say('go');
  await until(() => live().length === 1, 12_000);
  await set(false);
  fs.writeFileSync(`${root}.go`, '');
  assert.match((await over('Off')).deployed, /service runs/);
  await set(true);
});

test('a push that sets off a pipeline follows the same rule', async () => {
  const flow = '.github/workflows/site.yml';
  const { root, live, there } = repo('pipeline', { way: null, remote: true, files: { [flow]: 'on:\n  push:\n    branches: [main]\njobs:\n  x:\n    steps:\n      - run: npm run deploy\n' } });
  const old = there();
  const runs = (...r) => fs.writeFileSync(path.join(dir, 'gh-runs'), `${[flow, ...r].join('\t')}\n`);
  runs('in_progress', '', 'https://example.com/1');
  conduct('Pipeline', root);
  await say('go');
  const n = await need('Pipeline', /see after a deployment/);
  assert.equal(there(), old, 'asked before the push');
  await pick(n, /pipeline’s result is enough/);
  await wait('Pipeline', 'deploying', (j) => j.state === 'deploying' && j.pushed);
  runs('completed', 'success', 'https://example.com/1');
  assert.match((await over('Pipeline')).deployed, /the pipeline went through/);
  assert.deepEqual(live(), []);

  // From now on without a question, and a pipeline that fails is told.
  runs('completed', 'failure', 'https://example.com/2');
  conduct('Pipeline 2', root);
  await say('go');
  const bad = await need('Pipeline 2', /deployment failed/);
  assert.match(bad.detail, /site\.yml: failure https:\/\/example\.com\/2/);
  await pick(bad, /Leave it/);
  assert.match((await over('Pipeline 2')).deployed, /deployment failed/);

  // One that the job changed is a new way.
  conduct('Pipeline 3', root);
  const before = there();
  play.worker = async ({ t }) => fs.appendFileSync(path.join(t.meta.cwd, flow), '      - run: npm run more\n');
  await say('go');
  const push = await wait('Pipeline 3', 'push', (j) => j?.needs.find((x) => x.kind === 'push'));
  assert.match(push.detail, /sets off a deployment/);
  assert.equal(there(), before);
  await pick(push, /Leave it unpushed/);
  await over('Pipeline 3');
});

/** You merge the agent's branch yourself while its work is being checked; `mine` is what you do besides. */
const byHand = (title, root, mine, how = ['--ff-only']) => {
  conduct(title, root);
  let merged = false;
  play.reviewer = async (o) => {
    const branch = git(root, 'branch', '--list', 'vicar/*', '--sort=-committerdate', '--format=%(refname:short)').split('\n')[0];
    if (!merged) git(root, 'merge', '-q', ...how, branch);
    if (!merged) mine?.();
    merged = true;
    await verdict('met')(o);
  };
};
const commitAll = (root, message) => (git(root, 'add', '-A'), git(root, 'commit', '-qm', message));

test('merged by hand, with commits of yours on top: those do not go live unasked', async () => {
  for (const [name, remote, how] of [['hand', false, ['--ff-only']], ['hand-noff', false, ['--no-ff', '--no-edit']], ['hand-pushed', true, ['--ff-only']]]) {
    const { root, live } = repo(name, { remote });
    byHand(name, root, () => {
      put(root, 'yours.txt', 'nobody checked this\n');
      commitAll(root, 'yours');
      if (remote) git(root, 'push', '-q', 'origin', 'main');
    }, how);
    // Where it is on the server already, yours are brought into the copy and checked along.
    const old = play.worker;
    play.worker = async (o) => (/got new commits/.test(o.text) ? void git(o.t.meta.cwd, 'merge', '-q', '--no-edit', 'origin/main') : old(o));
    await say('go');
    if (remote) {
      const j = await over(name);
      assert.deepEqual(live(), [j.merged.commit]);
      continue;
    }
    const n = await need(name, /Deploy it\?/);
    assert.match(n.detail, /commits that Vicar did not check/, name);
    assert.deepEqual(live(), [], name);
    await pick(n, /all the same/);
    assert.match((await over(name)).deployed, /service runs/);
    assert.equal(live().length, 1);
  }
});

test('commits of yours that reach the server between the merge and the look at it are asked about', async () => {
  const { root, live } = repo('between', { remote: true });
  conduct('Between', root);
  put(root, '.git/hooks/pre-push', '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(root, '.git/hooks/pre-push'), 0o755);
  await say('go');
  const n = await wait('Between', 'push', (j) => j?.needs.find((x) => x.kind === 'push'));
  fs.rmSync(path.join(root, '.git/hooks/pre-push'));
  put(root, 'yours.txt', 'x\n');
  commitAll(root, 'yours');
  git(root, 'push', '-q', 'origin', 'main');
  await pick(n, /Try again/);
  const d = await need('Between', /Deploy it\?/);
  assert.match(d.detail, /commits that Vicar did not check/);
  assert.deepEqual(live(), []);
  await pick(d, /Not this time/);
  await over('Between');
});

test('merged by hand and nothing else: only the way from before the job counts', async () => {
  const { root, live } = repo('hand-way', { way: null, files: { 'package.json': JSON.stringify({ scripts: { deploy: 'sh live.sh' } }) } });
  byHand('Hand way', root);
  // Changed in the first of two commits: the state right before the last one has it already.
  play.worker = async ({ t, put: write }) => {
    write('package.json', JSON.stringify({ scripts: { deploy: 'sh live.sh && true' } }));
    commitAll(t.meta.cwd, 'one');
    write('b.txt', 'b\n');
    commitAll(t.meta.cwd, 'two');
  };
  await say('go');
  const n = await need('Hand way', /How is the project deployed/);
  assert.deepEqual(live(), []);
  await pick(n, /Not this time/);
  await over('Hand way');

  const plain = repo('hand-plain');
  byHand('Hand plain', plain.root);
  await say('go');
  assert.match((await over('Hand plain')).deployed, /service runs/);
  assert.equal(plain.live().length, 1, 'exactly what was checked: no question');
});

test('"push it, but do not deploy" is no yes to a push that deploys, however often it is said', async () => {
  const flow = '.github/workflows/site.yml';
  const { root, there } = repo('push-no', { way: null, remote: true, files: { [flow]: 'on: push\njobs:\n  x:\n    steps:\n      - run: npm run deploy\n' } });
  const old = there();
  fs.writeFileSync(path.join(dir, 'gh-runs'), `${flow}\tcompleted\tsuccess\thttps://example.com/9\n`);
  put(root, 'yours.txt', 'x\n');
  commitAll(root, 'yours');
  conduct('Push no', root);
  await say('go');
  let n = await wait('Push no', 'push', (j) => j?.needs.find((x) => x.kind === 'push'));
  assert.match(n.detail, /did not check[\s\S]*sets off a deployment/);
  const results = [];
  play.orchestrator = async ({ text, tool }) => /User: .*push/.test(text) && void results.push(await tool('job', { need: (await job('Push no')).needs[0].id, answer: 'Push' }));
  for (const words of ['push it, but do not deploy', 'push it, but do not deploy', 'push it, but ask me before you deploy']) {
    const { id } = n;
    await say(words);
    n = await wait('Push no', `asked again after "${words}"`, (j) => j.needs.find((x) => x.kind === 'push' && x.id !== id));
    assert.match(n.detail, /You do not want it deployed/);
    assert.equal(there(), old, words);
  }
  await until(() => results.length === 3);
  for (const r of results) assert.match(JSON.stringify(r), /Not pushed: the push would deploy it/);
  // With that in view, a yes without a "but" is one.
  await pick(n, /^Push$/);
  assert.equal((await over('Push no')).pushed, 'origin/main');
  assert.notEqual(there(), old);
});

test('"push it, but do not deploy" pushes where the push deploys nothing', async () => {
  const { root, live, there } = repo('push-only', { remote: true });
  put(root, 'yours.txt', 'x\n');
  commitAll(root, 'yours');
  conduct('Push only', root);
  await say('go');
  await wait('Push only', 'push', (j) => j?.needs.find((x) => x.kind === 'push'));
  play.orchestrator = async ({ text, tool }) => /User: push/.test(text) && void (await tool('job', { need: (await job('Push only')).needs[0].id, answer: 'Push' }));
  await say('push it, but do not deploy');
  const j = await over('Push only');
  assert.match(j.deployed, /Not deployed, as you wanted/);
  assert.equal(there(), j.merged.commit);
  assert.deepEqual(live(), []);
});

test('how to see that it runs counts only for the way it was said about', async () => {
  const flow = '.github/workflows/site.yml';
  const { root, live } = repo('ways', { way: null, remote: true, files: { [flow]: 'on: push\njobs:\n  x:\n    steps:\n      - run: npm run deploy\n' } });
  const change = (fn) => {
    fn();
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'yours');
    git(root, 'push', '-q', 'origin', 'main');
  };
  const next = async (title) => (conduct(title, root), await say('go'));
  fs.writeFileSync(path.join(dir, 'gh-runs'), `${flow}\tcompleted\tsuccess\thttps://example.com/7\n`);
  await next('Way 1');
  await pick(await need('Way 1', /see after a deployment/), /pipeline’s result is enough/);
  await over('Way 1');
  // The pipeline goes, a script comes: its first run has to be asked about.
  const script = (deploy) => put(root, 'package.json', JSON.stringify({ scripts: { deploy } }));
  change(() => (fs.rmSync(path.join(root, flow)), script('sh live.sh')));
  await next('Way 2');
  let n = await need('Way 2', /see after a deployment/);
  assert.match(n.detail, /^Deploy with: npm run deploy\n/);
  assert.deepEqual(live(), []);
  await pick(n, /checks that itself/);
  assert.match((await over('Way 2')).deployed, /command checked it/);
  await next('Way 3');
  await over('Way 3');
  assert.equal(live().length, 2, 'remembered for this one');
  // The same name with something else behind it, and another command.
  change(() => script('sh live.sh && true'));
  await next('Way 4');
  await pick(await need('Way 4', /see after a deployment/), /Not this time/);
  await over('Way 4');
  change(() => put(root, '.vicar.json', JSON.stringify({ actions: [{ name: 'Deploy', command: 'sh live.sh', deploy: true }] })));
  await next('Way 5');
  n = await need('Way 5', /see after a deployment/);
  assert.equal(live().length, 2);
  // In your own words, it is still about this command.
  play.orchestrator = async ({ text, tool }) => /User: check/.test(text) && void (await tool('job', { id: (await job('Way 5')).id, need: n.id, answer: 'test -e live.sh' }));
  await say('check with test -e live.sh');
  await pick(await wait('Way 5', 'own words', (j) => j.needs.find((x) => /^Check with/.test(x.options[0]))), /^Check with: test -e/);
  const doubt = await need('Way 5', /Deploy it\?/);
  await pick(doubt, /all the same/);
  assert.match((await over('Way 5')).deployed, /service runs/);
  assert.equal(live().length, 3);
});

test('after the merge a job takes no more work: a fix is a new job, and "deploy again" takes it along', async () => {
  const { root, live, there } = repo('fixed', { way: { ...WAY, command: 'sh live.sh; test -e Fix.txt' }, remote: true });
  conduct('Broken', root);
  await say('go');
  const n = await need('Broken', /deployment failed/);
  const { id, merged } = await job('Broken');
  const got = [];
  play.orchestrator = async ({ text, tool }) => {
    if (!/User: repair/.test(text)) return;
    // Added while it is being merged, it would be lost as well.
    const tools = new ToolRunner({ fleet: {}, ultra: { enabled: true, finishing: { has: () => true }, jobs: { get: () => ({ id: 'j', hold: {}, grant: {} }) } } });
    assert.match((await tools.run('job', { id: 'j', items: [{ title: 'x', prompt: 'x', criteria: ['x'] }] }, { turnKind: 'user' })).text, /being finished and merged right now/);
    got.push(await tool('job', { id, items: [{ title: 'More', prompt: 'x', criteria: ['x'] }] }), await tool('verify_job', { job: id }));
  };
  await say('repair it');
  await until(() => got.length === 2);
  assert.deepEqual(got.map((r) => r.ok), [false, false]);
  assert.match(got[0].text, /merged already.*new job/);
  assert.equal((await job('Broken')).items.length, 1);
  // The fix is merged and pushed by a job of its own, so the server is ahead of the first one.
  conduct('Fix', root);
  await say('go, but do not deploy yet');
  const fix = await over('Fix');
  assert.equal(there(), fix.merged.commit);
  assert.deepEqual(live(), [merged.commit]);
  await pick(n, /Deploy again/);
  // You said of the fix that it is not to go live yet, and this button did not name it.
  const along = await wait('Broken', 'along', (j) => j.needs.find((x) => x.id !== n.id));
  assert.match(along.detail, /“Fix” \(\w{8}\): you did not want it deployed/);
  assert.deepEqual(live(), [merged.commit]);
  await pick(along, /all the same/);
  assert.match((await over('Broken')).deployed, /service runs/);
  assert.deepEqual(live(), [merged.commit, fix.merged.commit]);
});

test('what others pushed after it does not hold up a decision about a deployment', async () => {
  const { root, live, there } = repo('ahead', { way: null, remote: true });
  for (const [title, answer] of [['Ahead', /Not this time/], ['Ahead 2', /is not deployed/]]) {
    conduct(title, root);
    await say('go');
    const n = await need(title, /How is the project deployed/);
    put(root, `${title} later.txt`, 'x\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'later');
    git(root, 'push', '-q', 'origin', 'main');
    await pick(n, answer);
    const j = await over(title);
    assert.equal(j.pushed, 'origin/main');
    assert.notEqual(there(), j.merged.commit);
  }
  assert.deepEqual(live(), []);
});

test('pushed along with something else, its pipeline is followed all the same', async () => {
  const flow = '.github/workflows/site.yml';
  const { root } = repo('along', { way: null, remote: true, files: { [flow]: 'on: push\njobs:\n  x:\n    steps:\n      - run: npm run deploy\n' } });
  conduct('Along', root);
  await say('go');
  const n = await need('Along', /see after a deployment/);
  fs.writeFileSync(path.join(dir, 'gh-runs'), `${flow}\tcompleted\tsuccess\thttps://example.com/3\n`);
  put(root, 'yours.txt', 'x\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'yours');
  git(root, 'push', '-q', 'origin', 'main');
  await pick(n, /pipeline’s result is enough/);
  assert.match((await over('Along')).deployed, /the pipeline went through/);
});

// The last one with the server: from here on Vicar trusts nothing it knew before.
test('what Vicar knew about deployments was damaged: it asks', async () => {
  const { root, live } = repo('damaged');
  const data = process.env.VICAR_DATA_DIR;
  await v.stop();
  for (const f of ['jobs.json', 'actions.json']) fs.writeFileSync(path.join(data, f), '{ damaged');
  await start();
  await v.stop(); // it is still known after another start
  await start();
  conduct('Damaged', root);
  await say('go');
  await pick(await need('Damaged', /How is the project deployed/), /^Deploy with/);
  const n = await need('Damaged', /Deploy it\?/);
  assert.match(n.detail, /list of jobs was damaged/);
  assert.deepEqual(live(), []);
  await pick(n, /all the same/);
  await over('Damaged');
  conduct('Damaged 2', root);
  await say('go');
  assert.match((await over('Damaged 2')).deployed, /service runs/);
  assert.equal(live().length, 2);
});

// --- the parts ------------------------------------------------------------------------

test('what counts as the way of a project', () => {
  const ways = (files, locks) => waysOf(files, locks).ways.map((w) => w.command);
  const pkg = JSON.stringify({ scripts: { deploy: 'x', test: 'y' } });
  assert.deepEqual(ways({ 'package.json': pkg }), ['npm run deploy']);
  assert.deepEqual(ways({ 'package.json': pkg }, ['pnpm-lock.yaml']), ['pnpm run deploy']);
  assert.deepEqual(ways({ Makefile: 'deploy: build\n\tx\n\ntest:\n\ty\n' }), ['make deploy']);
  assert.deepEqual(ways({ Makefile: 'deploy := x\n' }), []);
  assert.equal(ways({ 'package.json': pkg, Makefile: 'deploy:\n\tx\n' }).length, 2, 'two are not clear');
  assert.deepEqual(ways({ 'package.json': pkg, '.vicar.json': JSON.stringify({ actions: [WAY] }) }), [WAY.command], 'what it declares counts first');
  assert.equal(waysOf({ 'package.json': pkg, '.vicar.json': '{"deploy": false}' }).none, true);
  // What a text mentions is only ever a suggestion.
  const text = waysOf({ 'README.md': 'Use `deploy <name>`, never `sudo cp deploy/x.service /etc`.\n```sh\n$ ship deploy all # now\n```\n' });
  assert.deepEqual([text.ways, text.offers], [[], ['ship deploy all']]);
  assert.notEqual(waysOf({ 'package.json': pkg }).ways[0].def, waysOf({ 'package.json': JSON.stringify({ scripts: { predeploy: 'z', deploy: 'x' } }) }).ways[0].def);
  // It never runs as a check or in every new copy.
  assert.deepEqual(parseActions(JSON.stringify({ actions: [{ ...WAY, check: true, onCopy: true }] })), [{ ...WAY, onCopy: false }]);
});

test('a deployment that cannot be understood is unclear: never the next best way, and never against "deploy": false', () => {
  const others = { 'package.json': JSON.stringify({ scripts: { deploy: 'x' } }), Makefile: 'deploy:\n\tx\n' };
  const at = (text) => waysOf({ ...others, '.vicar.json': text });
  const act = (...actions) => JSON.stringify({ actions });
  const bad = [null, '', '{', '[]', 'null', '"x"', '{"actions": {}}', '{"actions": null}', '{"deploy": "false"}', '{"deploy": null}', '{"deploy": true}', '{"Deploy": false}',
    act(null), act({ name: 'x' }), act({ ...WAY, deploy: 'true' }), act({ ...WAY, deploy: 1 }), act({ ...WAY, health: 5 }), act({ ...WAY, health: '' }), act({ name: 'a', command: 'b', health: 'c' }), act({ name: 'a', command: 'b', Deploy: true }), act(WAY, { name: 'Tests' }), act(WAY, WAY), act({ ...WAY, command: 'a\u202eb' })];
  for (const text of bad) {
    const w = at(text);
    assert.deepEqual([w.ways, w.none, typeof w.unclear], [[], false, 'string'], String(text));
  }
  for (const text of ['{"deploy": false}', '{"deploy": false, "actions": 5}', JSON.stringify({ deploy: false, actions: [null, WAY] })]) assert.deepEqual([at(text).none, at(text).ways], [true, []], text);
  assert.equal(at(act({ name: 'Tests', command: 'x', check: true })).ways.length, 2, 'one that says nothing about it leaves the others');
  for (const files of [{ 'package.json': '{' }, { 'package.json': null }, { 'package.json': '[]' }, { 'package.json': '{"scripts": 1}' }, { 'package.json': '{"scripts": {"deploy": 1}}' }, { ...others, GNUmakefile: null }]) assert.ok(waysOf(files).unclear, JSON.stringify(files));
  assert.ok(waysOf(others, null).unclear, 'which package manager is unknown');
  assert.equal(waysOf({ 'package.json': others['package.json'] }, ['yarn.lock', 'pnpm-lock.yaml']).ways.length, 2);
});

test('what is said about deploying', () => {
  for (const t of ['do not deploy', 'fix it, but don’t deploy it', 'Bitte noch nicht deployen', 'Do not push, merge or deploy', 'do not push, merge, or deploy', 'Nichts pushen, deployen oder löschen', 'kein Deployment', 'nicht live bringen', 'without deploying', 'deploy das bitte nicht', 'noch nicht live', 'hold off on deploying', 'I deploy it myself', 'das Deployen mache ich selbst', 'deploy it later']) assert.equal(forbidsDeploy(t), true, t);
  for (const t of ['fix it', 'deploy it without asking', 'do not ask before you deploy', 'do not push the tests, then deploy', 'Der Live-Chart geht nicht, reparier das', 'the publish button does not work', 'npm run deploy --no-verify', '', undefined]) assert.equal(forbidsDeploy(t), false, String(t));
  // Every form of the verb, and a "no" that comes after it.
  const no = ['Bau das ein, es soll aber nicht gedeployt werden', 'nicht gedeployed', 'gedeployt wird das noch nicht', 'darf nicht redeployt werden', 'ohne es zu deployen', 'it must not be deployed', 'nicht ausgeliefert', 'soll noch nicht ausgerollt werden', 'ohne es auszurollen', 'nicht auszuliefern', 'Rolle das noch nicht aus', 'liefere es bitte nicht aus', 'Veröffentliche das nicht', 'ausgerollt wird das erst später', 'soll nicht veröffentlicht werden', 'nicht gereleast', 'must not be released', 'should not be rolled out', "shouldn't be rolled out yet", 'no rollout', "don't roll it out", 'must not be taken live', 'it should not be live yet', 'darf nicht live gestellt werden', 'soll nicht livegehen', 'nicht in Produktion', 'not into production', 'weder gepusht noch gedeployt', 'es soll nicht gepusht, gemergt oder ausgeliefert werden', 'neither pushed nor released', 'on production do not roll it out'];
  assert.deepEqual(no.filter((t) => !forbidsDeploy(t) || wantsDeploy(t)), []);
  const fine = ['es soll gedeployt werden', 'es wird gedeployt, ohne zu fragen', 'it can be released', 'rolle das aus', 'The rollout page does not load', 'Das Backend liefert nicht alle Zeilen aus der Tabelle', 'the released version does not start', 'Die Release Notes stimmen nicht', 'Die Rolle wird nicht gespeichert'];
  assert.deepEqual(fine.filter(forbidsDeploy), []);
  assert.deepEqual(['das kann jetzt gedeployt werden', 'it can be released now', 'es wurde gedeployt', 'wurde es ausgeliefert?', 'das darf nicht gedeployt werden'].map(wantsDeploy), [true, true, false, false, false]);
  assert.deepEqual(['nicht gemerged', 'nicht gemergt'].map((t) => forbidden(t).merge), [true, true]);
  assert.deepEqual(['deploy it', 'bitte deployen', 'did you deploy it?', 'do not deploy'].map(wantsDeploy), [true, true, false, false]);
  assert.equal(isHeld({ hold: { merge: false }, request: 'nicht deployen' }), true, 'a job from before this version');
  assert.equal(isHeld({ hold: { deploy: false }, request: 'nicht deployen' }), false, 'you said otherwise later');
});

test('a no carries over commas and lists, a condition leads to a question, and only a clear go-ahead to neither', () => {
  const said = {
    no: ["Don't change the database, run migrations or deploy","Do not touch the server, or deploy anything","Do not, under any circumstances, deploy","Do not:\n- push\n- deploy","Please don't:\n\n1. push\n2. deploy","Do not:\npush\ndeploy","Do not\n- push\n- deploy","do not push the branch\nor deploy","Don't push. Or deploy.","Do not push; merge; deploy","Ändere nichts an der Datenbank, führe keine Migration aus oder deploye","Bitte nicht:\n* pushen\n* deployen","Bitte nicht die Datenbank ändern, migrieren oder deployen","Fass den Server nicht an, oder deploy irgendwas","do everything but deploy","mach alles außer deployen","Deployen ist verboten","Deployment: nein","deployment: no","don't ship it","You are not to touch the DB, run migrations or deploy","Avoid database changes, migrations and deployments","No migrations, no restarts, no deployment","fix the login. The deploy script is broken, do not deploy.","nicht online stellen","Do not run migrations, touch prod data, deploy","Never touch the server, never deploy"],
    ask: ["Ask me before you deploy","Frag mich vor dem Deployen","Deploy erst, wenn ich es sage","Do not deploy without asking me","Don't deploy until I say so","deploy it, but ask me first","Deploy it. But ask me first.","Let me look at it before it goes live","Bitte vorher mit mir abstimmen, bevor du deployst","Nicht ohne meine Freigabe deployen","Wait for my ok, then deploy","Zeig mir das Ergebnis, bevor es live geht","I want to see it before you deploy","deploy only after my approval","Bevor du deployst, sag mir Bescheid","Deploy nicht, bevor ich es gesehen habe","Tell me before deploying","Before deploying:\n- ask me","Can you show it to me before you deploy?","Deploy nur nach Rücksprache","Nicht deployen, ohne mich zu fragen","Fix it. Get my approval before anything goes out"],
    unclear: ["The deployment needs a second pair of eyes","deploy it once Mike agrees","Das Deployment macht Mike","deploy am Freitag","Deployment nach Absprache","Should it be deployed?","Don't change the tests, and deploy it","deployment is up to the ops team","Deploy it if the boss is happy","deploy to staging","- do not push\n- merge\n- deploy"],
    ok: ['es soll gedeployt werden', 'es wird gedeployt, ohne zu fragen', 'it can be released', 'rolle das aus', 'The rollout page does not load', 'Das Backend liefert nicht alle Zeilen aus der Tabelle', 'the released version does not start', 'Die Release Notes stimmen nicht', 'Die Rolle wird nicht gespeichert','fix it', 'deploy it without asking', 'do not ask before you deploy', "Don't ask me before you deploy",'do not push the tests, then deploy', 'Der Live-Chart geht nicht, reparier das', 'the publish button does not work', 'npm run deploy --no-verify', '', undefined,"Fix the login and deploy it","The login does not work, fix it and deploy it.","Der Login geht nicht, reparier das und deploye es danach","deploy it when everything is done","Bau das ein und deploye es, wenn alles fertig ist","can you fix it and deploy it for me?","deploy without asking me","Frag nicht, deploy einfach","I want you to fix the header and deploy it","Fix the deploy script","Deploy das bitte, sobald die Tests grün sind","did you deploy it?","Do not forget to deploy","Mach es fertig und bring es live","Fix the header:\n- red\n- bigger\n\nThen deploy it.","Don't use red. Deploy it.","Auf Produktion geht der Login kaputt, reparier das","ask me if something is unclear"],
  };
  for (const [how, list] of Object.entries(said)) for (const t of list) assert.equal(aboutDeploy(t)?.how ?? 'ok', how, String(t));
  assert.deepEqual([...said.no, ...said.ask, ...said.unclear].filter(wantsDeploy), []);
});

test('a no is found in other words for going live, and one about what is live leads to a question', () => {
  const said = {
    no: ["Fix it, but don't make it live","don't push it live","Don’t make this live yet","do not make the new version live","never set it live","fix it without making it live","it must not be made live","Do not merge, push or make it live","Do not:\n- touch the tests\n- make it live","don't get it live today","don't switch it live","don't turn this live","don't send it live","I don't want it live","I do not want this to be live yet","mach das nicht gleich live","Mach es noch nicht live","Bitte nicht live machen","nicht live pushen","push das nicht live","schalte es nicht sofort live","das soll nicht gleich live","schieb es noch nicht live","don't launch it live","don't let it go live","dont make it live","you shouldn't push it live","don't push anything live","don't push the change live"],
    ask: ["don't make it live until I say so","make it live, but ask me first","don't push it live without my ok","frag mich, bevor du es live machst"],
    unclear: ["leave production alone","Don't touch the live site","keep it off the live server","don't launch it","don't upload it","Nicht einspielen","don't put it on the server","spiel es nicht auf den Server","Produktion bleibt unberührt","don't touch production","nicht hochladen","Do not:\n- touch production","keep it away from the customers, don't give it to users"],
    ok: ["make it live","fix it and push it live","The live chart does not load, fix it","don't break the live preview","make the live preview faster","make the counter red","push it","Fix the crash in production","the login does not work on the live site, fix it","leave the tests alone","Do not change the colours of the live view","Der Live-Chart soll nicht flackern","mach es fertig und mach es live","the upload does not work","where do the users live?","push it live without asking","Der Server startet nicht","Lass die Tests in Ruhe","don't use red. Make it live."],
  };
  for (const [how, list] of Object.entries(said)) for (const t of list) assert.equal(aboutDeploy(t)?.how ?? 'ok', how, t);
  assert.deepEqual([...said.no, ...said.ask, ...said.unclear].filter(wantsDeploy), []);
  assert.deepEqual(['make it live', 'push it live', 'can you make it live?', 'is it live?'].map(wantsDeploy), [true, true, true, false]);
});

test('outside of a job, and with Ultra off, a deployment asks as before', () => {
  const run = { folder: '/srv/shop', command: 'npm run deploy' };
  for (const ultra of [true, false]) for (const kind of ['user', 'event']) assert.equal(decide('run_command', run, { kind, ultra, routine: () => false }), 'confirm');
  assert.ok(decide('finish_job', { job: 'j_1', deploy: 'x' }, { kind: 'user', ultra: false }).refuse);
});

/** Look at a deployment in the state `d` until it has an end, with a machine that answers as told. */
async function look(d, { items = {}, exec = async () => '', times = {}, status = 'online', gone = false, rounds = 6 } = {}) {
  const out = { needs: [], done: 0, ran: 0 };
  const call = async (m) => {
    if (gone) throw Object.assign(new Error('This thread is gone'), { code: 'not_found' });
    if (items.error) throw items.error;
    return m === 'thread.item' ? (items.item ?? null) : m === 'thread.read' ? { items: items.list ?? [] } : void (out.ran += 1);
  };
  const machine = status && { status, label: 'box', call, exec };
  const j = { title: 'X', items: [], merged: { root: '/srv/x', commit: 'a'.repeat(40), into: 'main' }, over: null, deploy: { kind: 'command', command: 'c', startedAt: 1000, boot: 'before', ...d } };
  const ultra = { active: true, enabled: true, finishing: new Set(), look() {}, note() {}, progress() {}, done: () => ((j.over = 'done'), (out.done += 1)), fleet: { get: () => machine }, actions: { of: () => null, rememberDeploy() {} }, jobs: { items: [j], open: () => (j.over ? [] : [j]), save() {}, went() {}, need: (_j, n) => out.needs.push(n) } };
  const deployer = new Deployer({ ultra, times: { healthGap: 0, health: 0, deployPoll: 60_000, ...times } });
  for (let i = 0; i < rounds && !j.over && j.deploy && !out.needs.length; i++) await deployer.go(j);
  deployer.stop();
  return { ...out, job: j, state: j.deploy?.state, blocks: deployer.busy() };
}
const labels = (r) => r.needs[0]?.options;

test('cut off together with the host: the service has to answer, and what is not certain is said', async () => {
  const cut = { status: 'stopped' };
  // It answers, but that may be the old one, also when Vicar itself restarted meanwhile.
  const answers = await look({ state: 'running', health: 'h' }, { items: { item: cut } });
  assert.deepEqual([answers.state, answers.done, answers.blocks], ['unknown', 0, false]);
  assert.match(answers.needs[0].detail, /not known[\s\S]*service answers, but whether the new version runs is not certain/);
  assert.equal((await look({ state: 'running', health: '' }, { items: { item: cut } })).state, 'unknown', 'nobody can say');
  assert.equal((await look({ state: 'running', health: 'h' }, { items: { item: cut }, exec: async () => assert.fail('down') })).state, 'failed');
  assert.equal((await look({ state: 'running', health: 'h' }, { items: { item: { status: 'stopped', code: 143 } } })).state, 'failed', 'you stopped it');
});

test('handed over without an answer: it is found again, and never run twice by itself', async () => {
  const done = { status: 'done' };
  const begun = await look({ state: 'starting', health: 'h' }, { items: { item: done, list: [{ id: 'x', action: true, detail: 'c', at: 1001 }] } });
  assert.deepEqual([begun.done, begun.ran, begun.state], [1, 0, 'done']);
  // The clock of the other machine is behind; an earlier run of the same command is not this one.
  const late = { id: 'new', action: true, detail: 'c', at: 1 };
  const behind = await look({ state: 'starting', health: 'h', ran: ['old'] }, { items: { item: done, list: [{ ...late, id: 'old' }, late] } });
  assert.deepEqual([behind.done, behind.ran, behind.job.deploy.item], [1, 0, 'new']);
  for (const list of [[], [{ ...late, id: 'old', at: 9e15 }]]) {
    const not = await look({ state: 'starting', health: 'h', ran: ['old'], error: 'Too many commands' }, { items: { list } });
    assert.deepEqual([not.state, not.ran, not.blocks], ['failed', 0, false]);
    assert.match(not.needs[0].detail, /did not begin[\s\S]*Too many commands/);
    assert.ok(labels(not).includes('Deploy again'));
  }
});

test('each state of a deployment has an end, whatever goes wrong with looking, and blocks nothing then', async () => {
  const ends = (r, state, why) => {
    assert.deepEqual([r.state, r.blocks, r.done, r.needs.length], [state, false, 0, 1], why);
    assert.match(r.needs[0].title, /deployment failed/);
    if (state === 'unknown') assert.match(r.needs[0].detail, /^Whether the service runs, and in which version, is not known/);
  };
  const flow = '.github/workflows/x.yml';
  const pipe = { kind: 'pipeline', files: [flow], commit: 'a'.repeat(40) };
  const short = { deploy: 0, pipeline: 0, health: 0, appear: 0 };
  const error = new Error('no answer');
  // Its thread is deleted: at once, not at the end of the time.
  for (const state of ['starting', 'running']) ends(await look({ state, startedAt: Date.now() }, { gone: true, rounds: 1 }), 'unknown', `${state}, gone`);
  // Looking fails; the machine is offline or not there any more.
  for (const [state, more] of [['starting', {}], ['running', {}], ['health', { health: 'h' }], ['pushing', pipe], ['pipeline', pipe]])
    for (const how of [{ status: 'offline' }, { status: null }, ...(['starting', 'running'].includes(state) ? [{ items: { error } }] : [])]) {
      const r = await look({ state, ...more }, { ...how, times: short });
      ends(r, 'unknown', `${state}, ${JSON.stringify(how)}`);
      assert.ok(labels(r).includes('Look again'));
      const early = await look({ state, ...more, startedAt: Date.now() }, { ...how, times: { deploy: 60_000, pipeline: 60_000, health: 60_000 } });
      assert.deepEqual([early.state, early.needs.length, early.blocks], [state, 0, true], 'not before its time');
    }
  // Back after a long time away: the machine gets a moment to connect first.
  assert.equal((await look({ state: 'running' }, { status: 'offline', times: { deploy: 60_000, lost: 30_000 } })).needs.length, 0);
  ends(await look({ state: 'pushing', ...pipe }, { exec: async () => { throw error; }, times: short }), 'unknown', 'nobody can say whether the push arrived');
  ends(await look({ state: 'running' }, { items: { item: null } }), 'unknown', 'no record');
  ends(await look({ state: 'running' }, { items: { item: { status: 'odd' } } }), 'unknown', 'a state nobody knows');
  ends(await look({ state: 'running' }, { items: { item: { status: 'running' } }, times: short }), 'unknown', 'too long');
});

test('a pipeline went through only when all of it was seen to', async () => {
  const flows = ['.github/workflows/a.yml', '.github/workflows/b.yml'];
  const row = (f, status, conclusion) => `${f}\t${status}\t${conclusion}\thttps://example.com/1`;
  const at = (files, out, more = {}, times = { appear: 0 }) => look({ kind: 'pipeline', state: 'pipeline', files, commit: 'a'.repeat(40), startedAt: Date.now(), health: '', ...more }, { exec: async () => out(), times, rounds: 3 });
  const good = () => flows.map((f) => row(f, 'completed', 'success')).join('\n');
  assert.equal((await at(flows, good)).state, 'done');
  assert.equal((await at(flows, () => row(flows[0], 'completed', 'success'), {}, { appear: 60_000 })).state, 'pipeline', 'the other one may still show up');
  // Not seen, or nothing ran: said so, never "deployed".
  for (const [files, out] of [[flows, () => { throw new Error('no gh'); }], [[flows[0], 'vercel.json'], good], [flows, () => ''], [flows, () => flows.map((f) => row(f, 'completed', 'skipped')).join('\n')]]) {
    const r = await at(files, out);
    assert.deepEqual([r.state, r.blocks], ['unknown', false]);
    assert.match(r.job.deployed, /cannot see from here/);
  }
  // gh fails in the middle: the pipeline that was seen still runs.
  assert.equal((await at(flows, () => { throw new Error('no gh'); }, { seen: true })).state, 'pipeline');
  assert.equal((await at(flows, () => { throw new Error('no gh'); }, { seen: true, startedAt: 1000 })).state, 'unknown');
  // The project's own command after it: not by itself when the outcome is unseen.
  const follow = await at(flows, () => { throw new Error('no gh'); }, { follow: true });
  assert.deepEqual([follow.job.deploy, follow.job.unseen], [null, true]);
});
