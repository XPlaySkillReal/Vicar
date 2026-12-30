// Bringing a checked result into the project: merge, push, deploy, as far as
// you want it. "live" is a file next to the project that its own script writes.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { until } from './app-helpers.js';
import { CHECK, git, has, put, repo, stage } from './play.js';

const TESTS = { name: 'Tests', command: CHECK, check: true };
const LIVE = 'sh live.sh';
const SCRIPT = '[ ! -e "../$(basename "$PWD").down" ] || { echo "no route"; exit 3; }\ngit rev-parse HEAD >> "../$(basename "$PWD").live"\n';
const DEPLOY = { name: 'Deploy', command: LIVE, deploy: true, health: 'test -s "../$(basename "$PWD").live"' };
const live = (root) => (fs.existsSync(`${root}.live`) ? fs.readFileSync(`${root}.live`, 'utf8').trim().split('\n') : []);
const there = (root) => git(`${root}.git`, 'rev-parse', 'main');

let s;
before(async () => (s = await stage()));
after(() => s.end());

/** A checked result, ready to land. */
async function ready(title, root, file = `${title}.js`.toLowerCase()) {
  s.play.worker = async ({ put }) => put(file, 'a\n');
  await s.give(title, root);
  return s.checked(title);
}
const landed = (title) => s.when(title, (t) => t.land && !t.land.step && !t.land.error && !t.land.ask);
const stopped = (title) => s.when(title, (t) => t.land?.error || t.land?.ask);

test('merge, then push of the same work; said each time, without a turn of the orchestrator', async () => {
  const root = repo('shop', { remote: true });
  await s.allow(root);
  const t = await ready('Shop', root);
  assert.deepEqual(t.gate.to, ['merge', 'push']);
  await s.land('Shop', 'merge');
  const { land } = await landed('Shop');
  assert.equal(land.merged.into, 'main');
  assert.equal(git(root, 'rev-parse', 'HEAD^2'), t.gate.head, 'exactly what was checked');
  assert.equal(git(root, 'log', '-1', '--format=%s').startsWith('Merge vicar/shop'), true);
  assert.notEqual(there(root), land.merged.commit);
  await s.land('Shop', 'push');
  assert.equal((await s.when('Shop', (x) => x.land.pushed)).land.pushed, 'origin/main');
  assert.equal(there(root), land.merged.commit);
  await until(async () => (await s.told(/“Shop”: merged into main, pushed to origin\/main\./)).length);
  assert.equal(s.seen.orchestrator.length, 1);
});

test('the orchestrator lands when you say so: a merge at once, a push only after your yes', async () => {
  const root = repo('said', { remote: true });
  await s.allow(root);
  await ready('Said', root);
  const id = s.id('Said');
  let res;
  s.play.orchestrator = async ({ tool }) => (res = await tool('land', { thread: id, to: 'merge' }));
  await s.say('merge it');
  await landed('Said');
  assert.equal(res.ok, true);
  s.play.orchestrator = async ({ tool }) => (res = await tool('land', { thread: id, to: 'push' }));
  await s.say('push it');
  const [confirm] = await until(async () => ((await s.boot()).orchestrator.confirms.length ? (await s.boot()).orchestrator.confirms : null));
  assert.match(confirm.title, /^Push Claude Code "Said"/);
  await s.say('no');
  await until(() => /declined/.test(res.text));
  assert.equal((await s.task('Said')).land.pushed, undefined);
});

test('files changed after the check: checked again before the merge, and not merged when that fails', async () => {
  const root = repo('later');
  await s.allow(root);
  await ready('Later', root);
  put(s.thread('Later').meta.cwd, 'broken', 'x\n');
  await s.land('Later', 'merge');
  const { land } = await stopped('Later');
  assert.match(land.error, /checks no longer pass/);
  assert.equal(has(root, 'later.js'), false);
});

test('the project moved on: its commits come in first; a conflict goes to the agent when you want it', async () => {
  const root = repo('moved');
  await s.allow(root);
  await ready('Moved', root, 'base.txt');
  put(root, 'other.txt', 'yours\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'yours');
  await s.land('Moved', 'merge');
  await landed('Moved');
  assert.deepEqual([has(root, 'other.txt'), fs.readFileSync(`${root}/base.txt`, 'utf8')], [true, 'a\n']);

  await ready('Clash', root, 'base.txt').catch(() => {});
  s.play.worker = async ({ put }) => put('base.txt', 'theirs\n');
  await s.give('Clash 2', root);
  await s.checked('Clash 2');
  put(root, 'base.txt', 'yours\n');
  git(root, 'commit', '-qam', 'yours too');
  const head = git(root, 'rev-parse', 'HEAD');
  await s.land('Clash 2', 'merge');
  const { land } = await stopped('Clash 2');
  assert.match(land.error, /do not fit together/);
  assert.match(land.conflict, /base\.txt/);
  const { cwd } = s.thread('Clash 2').meta;
  assert.deepEqual([git(root, 'rev-parse', 'HEAD'), git(cwd, 'status', '--porcelain')], [head, ''], 'both as they were');
  s.play.worker = async ({ text, t, put }) => {
    assert.match(text, /Merge the branch main into this one, solve the conflicts/);
    try {
      git(t.meta.cwd, 'merge', '-q', 'main');
    } catch {
      put('base.txt', 'both\n');
      git(t.meta.cwd, 'commit', '-qam', 'merge main');
    }
  };
  assert.equal((await s.post('Clash 2', 'fix')).status, 200);
  await s.when('Clash 2', (t) => t.gate?.at && !t.land);
  await s.land('Clash 2', 'merge');
  await landed('Clash 2');
  assert.equal(fs.readFileSync(`${root}/base.txt`, 'utf8'), 'both\n');
});

test('commits of somebody else that would go along are shown, and go out only after your yes to exactly those', async () => {
  const root = repo('along', { remote: true });
  await s.allow(root);
  put(root, 'mine.txt', 'mine\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'not for everybody yet');
  const before = there(root);
  await ready('Along', root);
  await s.land('Along', 'push');
  const { land } = await stopped('Along');
  assert.equal(land.ask.kind, 'push');
  assert.match(land.ask.commits.join('\n'), /not for everybody yet/);
  assert.equal(land.ask.commits.length, 1, 'its own work is not among them');
  assert.equal(there(root), before);
  await s.land('Along', 'push', { commits: land.ask.head });
  await s.when('Along', (t) => t.land?.pushed);
  assert.equal(there(root), git(root, 'rev-parse', 'HEAD'));
});

test('something private in the commits: nothing is pushed, whatever you said', async () => {
  const root = repo('leaky', { remote: true });
  await s.allow(root);
  await ready('Leaky', root, '.env');
  const before = there(root);
  await s.land('Leaky', 'push');
  assert.match((await stopped('Leaky')).land.error, /private[^]*\.env/);
  assert.equal(there(root), before);
});

test('deploy: once, after your yes to the command, noted before it begins, and seen to run', async () => {
  const root = repo('web', { actions: [TESTS, DEPLOY], files: { 'live.sh': SCRIPT } });
  await s.allow(root);
  const t = await ready('Web', root);
  assert.deepEqual(t.gate.to, ['merge', 'deploy']);
  await s.land('Web', 'deploy');
  const { land } = await stopped('Web');
  assert.deepEqual([land.ask, live(root)], [{ kind: 'deploy', commands: [LIVE], suggested: null }, []]);
  await s.land('Web', 'deploy', { command: LIVE });
  const done = await s.when('Web', (x) => x.land?.deployed);
  assert.deepEqual([done.land.deployed, live(root)], [true, [done.land.merged.commit]]);

  // Allowed once, it asks no more; a failure is shown with its output and not tried again.
  fs.writeFileSync(`${root}.down`, '');
  await ready('Web 2', root);
  await s.land('Web 2', 'deploy');
  const failed = await stopped('Web 2');
  assert.match(failed.land.error, /exit code 3[^]*no route/);
  assert.ok(failed.land.merged, 'merged is merged');
  assert.equal(live(root).length, 1);
});

test('Vicar restarts while a deployment runs: it goes on in the host and is never started again', async () => {
  const root = repo('self', { actions: [TESTS, DEPLOY], files: { 'live.sh': `sleep 1\n${SCRIPT}` } });
  await s.allow(root, [CHECK, LIVE]);
  await ready('Self', root);
  await s.land('Self', 'deploy');
  await s.when('Self', (t) => t.land?.run);
  await s.v.stop();
  await s.start();
  await s.when('Self', (t) => t.land?.deployed === true);
  assert.equal(live(root).length, 1);
});

test('"always for this project" needs the password and goes that far by itself, but never with something open', async () => {
  const root = repo('auto', { remote: true });
  await s.allow(root);
  await ready('Auto', root);
  // Signed in long ago: a browser left open is not enough for this one.
  const { now } = Date;
  Date.now = () => now() + 11 * 60_000;
  const late = await s.post('Auto', 'always', { to: 'push' }).finally(() => (Date.now = now));
  assert.deepEqual([late.status, late.body.code], [403, 'password']);
  assert.equal((await s.post('Auto', 'always', { to: 'push' })).status, 200);
  await s.land('Auto', 'push');
  await landed('Auto');
  await ready('Auto 2', root);
  await s.when('Auto 2', (t) => t.land?.pushed);
  assert.equal(there(root), git(root, 'rev-parse', 'HEAD'));

  // Work of yours would go along: that asks.
  put(root, 'mine.txt', 'mine\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'mine');
  await ready('Auto 3', root);
  assert.equal((await stopped('Auto 3')).land.ask.kind, 'push');

  // Open findings: it stays where it is.
  s.find([{ where: 'x', what: 'Wrong.' }]);
  await ready('Auto 4', root);
  await s.when('Auto 4', (t) => t.sent && t.gate?.at);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await s.task('Auto 4')).land, undefined);
  s.find([]);
  assert.equal((await s.post('Auto', 'always', { to: null })).status, 200);
  await ready('Auto 5', root);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await s.task('Auto 5')).land, undefined);
});

test('a phone answers with its buttons; an old notification does nothing', async () => {
  const root = repo('phone');
  await s.allow(root);
  const t = await ready('Phone', root);
  const answer = (body) => s.v.api('POST', '/api/questions/answer', body);
  assert.equal((await answer({ session: 'result', id: `${t.id}:1`, option: 0 })).status, 409, 'about another state');
  assert.deepEqual((await answer({ session: 'result', id: `${t.id}:${t.gate.at}`, option: 0 })).body, { ok: true, answered: 'Merge' });
  await landed('Phone');
  assert.equal((await answer({ session: 'result', id: `${t.id}:${t.gate.at}`, option: 0 })).status, 409);
  assert.equal((await answer({ session: 'ultra', id: 'n_1', option: 0 })).status, 409);
});

test('what became of a deployment is read from its thread, whatever happened meanwhile, and it never runs twice', async () => {
  const { Land } = await import('../src/orchestrator/land.js');
  /** `item`: how the command stands; `list`: what the thread has; `more`: what the landing noted. */
  const look = async ({ item = null, list = [], run = {}, health = '', gone = false, exec = async () => '' }) => {
    const calls = [];
    const machine = {
      id: 'm',
      label: 'here',
      exec,
      call: async (method) => (calls.push(method), method === 'thread.item' ? item : { items: list }),
    };
    const task = { id: 't', land: { to: 'deploy', run: { command: 'c', health, before: ['old'], item: 'item', ...run } } };
    const land = new Land({ fleet: { locate: () => ({ machine, threadId: 'x', thread: gone ? null : { id: 'x' } }) }, tasks: { set: (_id, patch) => Object.assign(task, patch) }, poll: 1, healthMs: 20 });
    const to = (patch) => land.set(task, { ...task.land, ...patch });
    const error = await land.deploy('m/x', task, machine, { root: '/srv' }, to).then(() => null, (err) => err.message);
    assert.equal(calls.includes('thread.run'), false);
    return { deployed: task.land.deployed, note: task.land.note, item: task.land.run.item, error };
  };
  assert.equal((await look({ item: { status: 'done' } })).deployed, true);
  assert.match((await look({ item: { status: 'done', code: 2, output: 'boom' } })).error, /exit code 2[^]*boom/);
  assert.match((await look({ item: { status: 'stopped', code: 143 } })).error, /was stopped/);
  // Its host went down under it, as when Vicar deploys itself: it answers, but as which version?
  const cut = { status: 'stopped' };
  assert.deepEqual([(await look({ item: cut })).deployed, (await look({ item: cut, health: 'h' })).deployed], ['unknown', 'unknown']);
  const down = async () => Promise.reject(new Error('refused'));
  assert.match((await look({ item: { status: 'done' }, health: 'h', exec: down })).error, /does not answer[^]*refused/);
  assert.equal((await look({ item: { status: 'done' }, health: 'https://box.example.com/', exec: async () => 'untrusted' })).note, 'its certificate is not trusted');
  // Handed over without an answer: found again; an earlier run of the same command is not this one.
  const [old, mine] = ['old', 'new'].map((id) => ({ id, action: true, detail: 'c' }));
  assert.deepEqual(await look({ item: { status: 'done' }, list: [old, mine], run: { item: undefined } }), { deployed: true, note: undefined, item: 'new', error: null });
  assert.match((await look({ list: [old], run: { item: undefined } })).error, /did not begin/);
  assert.match((await look({ item: null })).error, /not recorded/);
  assert.match((await look({ gone: true })).error, /thread it ran in is gone/);
});
