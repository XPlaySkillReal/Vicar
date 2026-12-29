// The last step of a job of Ultra: deploying what was checked and merged. With
// the whole server, a real host and real repositories; "live" is a file next
// to them that the project's own script writes.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

const bin = path.join(dir, 'bin');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null', PATH: `${bin}:${process.env.PATH}` });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
// A gh that knows one pipeline: its answer lies in a file.
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n[ "$1" = api ] && cat "${dir}/gh-runs"\n`, { mode: 0o755 });
const ultraTimes = { tick: 100, soon: 20, settle: 300, poll: 30, retry: 100, silence: 300, tidy: 60_000, deployPoll: 50, health: 700, healthGap: 60, appear: 60_000 };

const { waysOf, isHeld, Deployer } = await import('../src/orchestrator/deploy.js');
const { ToolRunner, forbidsDeploy, wantsDeploy } = await import('../src/orchestrator/tools.js');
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
const wait = (title, what, fn) => until(async () => fn(await job(title)), 12_000).catch(async (err) => assert.fail(`${title}, ${what}: ${err.message}: ${JSON.stringify(await job(title))}`));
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
  await say('go, but do not deploy it');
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
  const rounds = await wait('Open', 'rounds', (j) => j?.needs.find((n) => n.kind === 'rounds'));
  await pick(rounds, /Accept/);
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

const slow = { ...WAY, command: 'sh live.sh; while [ ! -e "../$(basename "$PWD").go" ]; do sleep 0.05; done' };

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

test('what is said about deploying', () => {
  for (const t of ['do not deploy', 'fix it, but don’t deploy it', 'Bitte noch nicht deployen', 'Do not push, merge or deploy', 'do not push, merge, or deploy', 'Nichts pushen, deployen oder löschen', 'kein Deployment', 'nicht live bringen', 'without deploying', 'deploy das bitte nicht']) assert.equal(forbidsDeploy(t), true, t);
  for (const t of ['fix it', 'deploy it without asking', 'do not ask before you deploy', 'do not push the tests, then deploy', 'Der Live-Chart geht nicht, reparier das', 'the publish button does not work', '', undefined]) assert.equal(forbidsDeploy(t), false, String(t));
  assert.deepEqual(['deploy it', 'bitte deployen', 'did you deploy it?', 'do not deploy'].map(wantsDeploy), [true, true, false, false]);
  assert.equal(isHeld({ hold: { merge: false }, request: 'nicht deployen' }), true, 'a job from before this version');
  assert.equal(isHeld({ hold: { deploy: false }, request: 'nicht deployen' }), false, 'you said otherwise later');
});

test('outside of a job, and with Ultra off, a deployment asks as before', () => {
  const run = { folder: '/srv/shop', command: 'npm run deploy' };
  for (const ultra of [true, false]) for (const kind of ['user', 'event']) assert.equal(decide('run_command', run, { kind, ultra, routine: () => false }), 'confirm');
  assert.ok(decide('finish_job', { job: 'j_1', deploy: 'x' }, { kind: 'user', ultra: false }).refuse);
});

test('cut off together with the host: the service has to answer, and what is not certain is said', async () => {
  const look = async (d, { items = {}, exec = async () => '' } = {}) => {
    const out = { needs: [], done: 0, ran: 0 };
    const machine = { status: 'online', call: async (m) => (m === 'thread.item' ? items.item : m === 'thread.read' ? { items: items.list ?? [] } : void (out.ran += 1)), exec };
    const j = { title: 'X', merged: { root: '/srv/x' }, over: null, deploy: { kind: 'command', command: 'c', startedAt: 1000, boot: 'before', ...d } };
    const ultra = { active: true, enabled: true, finishing: new Set(), look() {}, note() {}, progress() {}, done: () => ((j.over = 'done'), (out.done += 1)), fleet: { get: () => machine }, jobs: { save() {}, went() {}, need: (_j, n) => out.needs.push(n.title) } };
    const deployer = new Deployer({ ultra, times: { healthGap: 0, health: 0, deployPoll: 60_000 } });
    for (let i = 0; i < 4 && !j.over && j.deploy && !out.needs.length; i++) await deployer.go(j);
    deployer.stop();
    return { ...out, job: j };
  };
  const cut = { status: 'stopped' };
  assert.match((await look({ state: 'running', health: 'h' }, { items: { item: cut } })).job.deployed, /Vicar restarted/);
  assert.equal((await look({ state: 'running', health: '' }, { items: { item: cut } })).needs.length, 1, 'nobody can say');
  assert.equal((await look({ state: 'running', health: 'h' }, { items: { item: cut }, exec: async () => assert.fail('down') })).needs.length, 1);
  assert.equal((await look({ state: 'running', health: 'h' }, { items: { item: { status: 'stopped', code: 143 } } })).needs.length, 1, 'you stopped it');
  // Noted, but Vicar went down before it knew whether the command began.
  const begun = await look({ state: 'starting', health: 'h' }, { items: { item: { status: 'done' }, list: [{ id: 'x', action: true, detail: 'c', at: 1001 }] } });
  assert.deepEqual([begun.done, begun.ran], [1, 0]);
  // The clock of the other machine is behind; an earlier run of the same command is not this one.
  const late = { id: 'new', action: true, detail: 'c', at: 1 };
  const behind = await look({ state: 'starting', health: 'h', ran: ['old'] }, { items: { item: { status: 'done' }, list: [{ ...late, id: 'old' }, late] } });
  assert.deepEqual([behind.done, behind.ran, behind.job.deploy.item], [1, 0, 'new']);
  assert.equal((await look({ state: 'starting', health: 'h', ran: ['old'] }, { items: { list: [{ ...late, id: 'old', at: 9e15 }] } })).job.deploy, null);
  const not = await look({ state: 'starting', health: 'h' });
  assert.deepEqual([not.job.deploy, not.ran], [null, 0]);
});
