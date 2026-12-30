// The first start after Ultra: what its data still holds becomes ordinary
// tasks and messages. Nothing crashes, blocks, is lost or done twice, and
// nothing is merged, pushed or deployed by the update.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dir, until } from './app-helpers.js';
import { git, has, put, repo, stage } from './play.js';

let s;
const at = Date.now() - 3_600_000;
const data = (name) => path.join(process.env.VICAR_DATA_DIR, name);
const write = (name, value) => fs.writeFileSync(data(name), typeof value === 'string' ? value : JSON.stringify(value));
const read = (name) => JSON.parse(fs.readFileSync(data(name), 'utf8'));
before(async () => (s = await stage()));
after(() => s.end());

/** A thread of the old kind, in its copy, with committed work. */
async function part(title, root, file) {
  s.play.worker = async ({ put }) => put(file, 'a\n');
  await s.give(title, root);
  await s.checked(title);
  const { cwd } = s.thread(title).meta;
  return { id: s.id(title), cwd, stamp: { head: git(cwd, 'rev-parse', 'HEAD'), tree: git(cwd, 'rev-parse', 'HEAD^{tree}') } };
}
const evidence = (p, more = {}) => ({ ok: true, level: 'normal', files: 1, stamp: p.stamp, checks: [{ name: 'Tests', ok: true }], reviewers: [{ agent: 'codex', ok: true }], criteria: [], findings: [], notes: [], at, ...more });
const item = (id, title, more) => ({ id, title, prompt: `Do ${title}, with every detail`, criteria: ['x'], agent: null, kind: 'work', after: null, thread: null, threads: [], state: 'waiting', rounds: 0, ...more });
const job = (id, root, items, more) => ({ id, title: id, goal: `Goal of ${id}`, criteria: ['x'], assumptions: [], machineId: 'local', cwd: root, root, source: 'user', request: 'please', grant: {}, hold: {}, items, needs: [], wakes: [], notes: [], summary: '', over: null, createdAt: at, updatedAt: at, ...more });
const need = (kind, title, more) => ({ id: `n_${kind}`, kind, title, detail: 'why', options: ['Yes', 'No'], item: null, data: null, at, ...more });

test('open jobs, plans and settings of the old version', async () => {
  const root = repo('old');
  await s.allow(root);
  const [passed, rests, works, moved, merged, live] = [await part('Passed', root, 'a.js'), await part('Rests', root, 'b.js'), await part('Works', root, 'c.js'), await part('Moved on', root, 'd.js'), await part('Merged', root, 'e.js'), await part('Live', root, 'f.js')];
  git(root, 'merge', '-q', '--no-ff', '-m', 'Merged', merged.stamp.head);
  const commit = git(root, 'rev-parse', 'HEAD');
  await s.v.stop();
  put(moved.cwd, 'd.js', 'changed since\n');

  // As the old version left it, with things in it that nobody can read.
  const tasks = read('tasks.json').map(({ gate, ...t }) => t);
  write('tasks.json', tasks);
  write('jobs.json', {
    since: at,
    back: [{ id: 'j_back', title: 'Kept back', machineId: 'local', merged: { into: 'main', commit, root, at }, hold: { deploy: true }, over: 'done' }],
    off: [works.id],
    closed: { x: { at } },
    jobs: [
      job('j_passed', root, [item('i1', 'Passed', { state: 'passed', thread: passed.id, cwd: passed.cwd, evidence: evidence(passed) })], { needs: [need('merge', 'Merge it?')] }),
      job('j_rests', root, [item('i1', 'Rests', { state: 'gave_up', thread: rests.id, cwd: rests.cwd, evidence: evidence(rests, { ok: false, findings: [{ key: 'c:1', text: 'The limit is off by one.' }] }) }), item('i2', 'Never begun', { after: 'i1' })]),
      job('j_works', root, [item('i1', 'Works', { state: 'checking', awaits: { until: null }, thread: works.id, cwd: works.cwd })], { needs: [need('ask', 'Which color?')] }),
      job('j_moved', root, [item('i1', 'Moved on', { state: 'passed', thread: moved.id, cwd: moved.cwd, evidence: evidence(moved) })]),
      job('j_merged', root, [item('i1', 'Merged', { state: 'passed', thread: merged.id, cwd: merged.cwd, evidence: evidence(merged) })], { merged: { into: 'main', commit, head: merged.stamp.head, root, at }, needs: [need('deploy', 'How is it deployed?')] }),
      // In the middle of a deployment whose thread says nothing about it any more.
      job('j_live', root, [item('i1', 'Live', { state: 'passed', thread: live.id, cwd: live.cwd, evidence: evidence(live) })], { merged: { into: 'main', commit, head: live.stamp.head, root, at }, deploy: { state: 'running', kind: 'command', command: 'sh live.sh', health: '', thread: live.id.replace('local/', ''), item: 'gone' } }),
      job('j_gone', root, [item('i1', 'Gone', { state: 'working', thread: 'local/t_gone' })]),
      job('j_done', root, [item('i1', 'Done', { state: 'passed' })], { over: 'done' }),
      { id: 'j_odd', title: 'Odd', items: [{ thread: 5, after: {} }, null, 'x'], needs: 'x', merged: 7 },
      null,
      'nonsense',
    ],
  });
  write('plans.json', [
    { id: 'p_unasked', run: { do: 'send_message', args: { thread: works.id, prompt: 'go on' } }, command: 'send_message', what: 'go on by itself', follow: true, from: { by: 'job' }, at: Date.now() + 9e6, createdAt: at },
    { id: 'p_mine', run: { do: 'start_thread', args: { folder: root, prompt: 'nightly', agent: 'default', worktree: true, job: 'j_1' } }, command: 'start_thread', what: 'nightly', from: { by: 'user' }, at: Date.now() + 9e6, createdAt: at },
  ]);
  const settings = read('settings.json');
  delete settings.orchestrator.look;
  write('settings.json', { ...settings, orchestrator: { ...settings.orchestrator, ultra: false, tidyHours: 24 }, notifications: { ...settings.notifications, speakUntracked: undefined, report: 'tasks' } });
  const reviewer = await s.world.host.call('thread.create', { agent: 'claude', cwd: root, title: 'Review', role: 'reviewer' });
  const threads = s.world.host.threads.size;
  const [gives, looks] = [s.seen.worker.length, s.looks.length];
  s.play.worker = async () => assert.fail('no agent is started or written to by the update');

  await s.start();
  assert.equal((await s.checked('Passed')).gate.look, 'clean');
  assert.deepEqual((await s.when('Passed', (t) => t.gate.turn)).gate.to, ['merge']);
  const open = await s.checked('Rests');
  assert.deepEqual([open.gate.look, open.sent], [['The limit is off by one.'], true]);
  await s.checked('Works');
  const again = await s.when('Moved on', (t) => t.gate?.at && !t.gate.taken);
  assert.notEqual(again.gate.head, moved.stamp.head, 'checked anew: its files are not as they were');
  assert.equal(s.looks.length, looks + 2, 'one look each for what was open, none for what was found out before');
  const done = await s.when('Merged', (t) => t.land?.merged);
  assert.deepEqual([done.land.merged.commit, done.land.step, done.land.pushed], [commit, undefined, undefined]);
  const lost = await s.when('Live', (t) => t.land && !t.land.step);
  assert.match(lost.land.error, /not recorded any more/, 'not known, and never started again');

  // Nothing is lost, and nothing is done by the update itself.
  const { transcript, plans, settings: now } = await s.boot();
  const said = transcript.filter((e) => e.id.startsWith('e_takeover_')).map((e) => e.text);
  for (const re of [/Not started before this update[^]*Do Never begun, with every detail/, /question open[^]*Which color\?/, /not pushed or deployed[^]*Kept back/, /without asking you[^]*go on by itself/]) assert.equal(said.filter((t) => re.test(t)).length, 1, String(re));
  assert.deepEqual(plans.map((p) => [p.id, p.command]), [['p_mine', 'work']]);
  assert.deepEqual(read('plans.json')[0].run, { do: 'work', args: { folder: root, prompt: 'nightly', agent: 'default', here: false } });
  assert.deepEqual([now.orchestrator.ultra, now.orchestrator.tidyHours, now.notifications.report, now.notifications.speakUntracked], [undefined, 0, undefined, false]);
  assert.equal(git(root, 'rev-parse', 'HEAD'), commit);
  assert.equal(has(root, 'a.js'), false);
  assert.equal(s.seen.worker.length, gives);
  await until(() => !s.world.host.threads.has(reviewer.id));
  assert.equal(s.world.host.threads.size, threads - 1, 'only the thread of the old review is gone');
  assert.deepEqual([fs.existsSync(data('jobs.json')), fs.existsSync(data('jobs.old.json'))], [false, true]);

  // They go on like any other: merged with one button.
  await s.land('Passed', 'merge');
  await s.when('Passed', (t) => t.land?.merged);
  assert.equal(has(root, 'a.js'), true);

  // Cut off before the file was put aside: the same again makes nothing twice.
  await s.v.stop();
  const count = read('tasks.json').length;
  fs.renameSync(data('jobs.old.json'), data('jobs.json'));
  await s.start();
  assert.equal(read('tasks.json').length, count);
  assert.equal((await s.boot()).transcript.filter((e) => e.id.startsWith('e_takeover_')).length, said.length);
});

test('a damaged list of jobs is put aside, and Vicar starts', async () => {
  await s.v.stop();
  write('jobs.json', '{"jobs": [');
  await s.start();
  assert.equal((await s.boot()).damaged.length, 1);
  await s.say('hello');
  await until(async () => (await s.boot()).transcript.at(-1).text === 'ok');
});

test('settings of the old orchestrator: what they meant is kept, and nothing is deleted that was not before', async () => {
  const { Settings } = await import('../src/config.js');
  const load = (value) => {
    const file = path.join(dir, `settings-${Math.random()}.json`);
    fs.writeFileSync(file, JSON.stringify(value));
    return new Settings(file).get();
  };
  const at = (value) => {
    const { orchestrator: o, notifications: n } = load(value);
    assert.deepEqual([o.ultra, n.report, n.summarize], [undefined, undefined, undefined]);
    return [o.tidyHours, n.speakUntracked];
  };
  assert.deepEqual(at({}), [0, true]);
  assert.deepEqual(at({ orchestrator: { ultra: true, tidyHours: 72 }, notifications: { report: 'all' } }), [72, true]);
  assert.deepEqual(at({ orchestrator: { ultra: true }, notifications: { report: 'tasks' } }), [24, false]);
  assert.deepEqual(at({ orchestrator: { ultra: false, tidyHours: 24 }, notifications: { summarize: 'off' } }), [0, false]);
  assert.equal(load({ orchestrator: { ultra: true } }).orchestrator.look, 'small');
});
