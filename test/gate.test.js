// From a wish to a checked result: the orchestrator's one turn, the copy, the
// project's checks, one look at the diff, and what they find goes back once.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dir, until } from './app-helpers.js';
import { CHECK, git, has, put, repo, stage } from './play.js';

let s;
before(async () => (s = await stage()));
after(() => s.end());

test('one wish, one turn of the orchestrator: checked, looked at once, told by Vicar itself', async () => {
  const root = repo('shop');
  await s.allow(root);
  s.play.worker = async ({ put }) => put('a.js', 'a\n'); // not committed
  const text = await s.give('Letters', root, 'Write a.js');
  assert.match(text, /in a copy of the project/);
  const t = await s.checked('Letters');
  assert.deepEqual([t.gate.files, t.gate.checks, t.gate.look, t.gate.into, t.gate.to], [1, [{ name: 'Tests', ok: true }], 'clean', 'main', ['merge']]);
  const { cwd } = s.thread('Letters').meta;
  assert.equal(git(cwd, 'status', '--porcelain'), '', 'what was left over is committed');
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), t.gate.head);
  assert.equal(has(root, 'a.js'), false, 'nothing in the project before you say so');
  // What the agent got: the wish, and what Vicar sees to itself.
  assert.match(s.seen.worker[0], /^Write a\.js\n\n\[Vicar\] Commit your work on this branch[^]*Do not push, merge or deploy[^]*one sentence in English/);
  assert.equal(s.looks.length, 1);
  assert.match(s.looks[0].input.task, /^Write a\.js$/);
  assert.match(s.looks[0].input.diff, /\+a/);
  assert.equal(s.looks[0].model, 'haiku');
  const [said] = await until(async () => ((await s.told(/“Letters”/)).length ? s.told(/“Letters”/) : null));
  assert.match(said.text, /^“Letters”: It is there now\.\n[^]*files changed: 1\n[^]*passed: Tests[^]*found nothing/);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(s.seen.orchestrator.length, 1, 'a finished agent costs no turn');

  // With the next thing you say, the orchestrator knows both.
  s.play.orchestrator = null;
  await s.say('how is it going');
  await until(() => s.seen.orchestrator.length === 2);
  assert.match(s.seen.orchestrator[1], /Told the user since your last turn:\n> “Letters”: It is there now\./);
  assert.match(s.seen.orchestrator[1], /- result local\/\S+ "Letters": ready \| files changed: 1/);
});

test('a failed check goes back once, with its output; what is left then waits for you', async () => {
  const root = repo('broken');
  await s.allow(root);
  const from = s.seen.worker.length;
  let turns = 0;
  s.play.worker = async ({ put }) => put('broken', `${++turns}\n`);
  await s.give('Broken', root);
  const t = await s.when('Broken', (x) => x.gate?.at && x.sent);
  assert.equal(turns, 2);
  assert.match(s.seen.worker[from + 1], /^\[Vicar\] A check of your work found this:\n\n- Tests fails:\n> Exit code 1\./);
  assert.equal(t.gate.checks[0].ok, false);
  assert.equal(t.gate.look, 'skipped', 'no model looks at what does not pass');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(turns, 2, 'and not again by itself');
  const said = await s.told(/“Broken”/);
  assert.equal(said.length, 1);
  assert.doesNotMatch(said[0].text, /look at the changes/, 'it was not its turn');

  // You have it fixed: that is a new instruction, with one message back again.
  s.play.worker = async ({ t: thread }) => (turns++, fs.rmSync(path.join(thread.meta.cwd, 'broken')), put(thread.meta.cwd, 'fine.js', 'x\n'));
  assert.equal((await s.post('Broken', 'fix')).status, 200);
  const fixed = await s.when('Broken', (x) => x.gate?.at && x.gate.checks[0]?.ok);
  assert.deepEqual([turns, fixed.gate.look], [3, 'clean']);
});

test('what the look finds goes back once; the answer of the agent is looked at with it', async () => {
  const root = repo('looked');
  await s.allow(root);
  const from = s.looks.length;
  s.find(() => (s.looks.length === from + 1 ? [{ where: 'a.js:1', what: 'It is off by one.' }] : []));
  s.play.worker = async ({ text, put, say }) => {
    if (/A check of your work/.test(text)) return say('The first point is wrong: one is right here.');
    put('a.js', '1\n');
  };
  await s.give('Looked', root);
  const t = await s.when('Looked', (x) => x.sent && x.gate?.at);
  assert.equal(t.gate.look, 'clean');
  assert.equal(s.looks.length, from + 2);
  assert.match(s.looks.at(-1).input.answer_to_earlier_findings, /one is right here/);
  assert.equal(s.looks.at(-1).input.earlier_findings, '- a.js:1: It is off by one.');
  assert.match(s.looks.at(-1).system, /This is the second look/);
  assert.doesNotMatch(s.looks.at(-2).system, /second look/);
  assert.match(s.seen.worker.at(-1), /- a\.js:1: It is off by one\.\n[^]*leave the code as it is and say why/);
  s.find([]);

  // A question of yours changes no file: nothing is run or looked at again.
  s.play.worker = async ({ say }) => say('Because it counts from one.');
  assert.equal((await s.post('Looked', 'send', { text: 'Why one?' })).status, 200);
  const later = await s.when('Looked', (x) => x.gate?.known);
  assert.deepEqual([later.gate.look, s.looks.length], ['clean', from + 2]);
});

test('what the look itself calls rare, old or minor sends nothing back; it sees the code as it is, with what surrounds the change', async () => {
  const before = Array.from({ length: 70 }, (_, i) => `line ${i}\n`).join('');
  const root = repo('corner', { files: { 'big.js': before } });
  await s.allow(root);
  const from = s.looks.length;
  const turns = s.seen.worker.length;
  s.find(['rare', 'before', 'minor'].map((kind) => ({ where: 'big.js:71', what: `A ${kind} thing.`, kind })));
  s.play.worker = async ({ put }) => put('big.js', `${before}say('a\\n');\n`);
  await s.give('Corner', root);
  const { gate, sent } = await s.checked('Corner');
  assert.deepEqual([gate.look, Boolean(sent), s.looks.length, s.seen.worker.length], ['clean', false, from + 1, turns + 1]);
  const { diff } = s.looks.at(-1).input;
  assert.match(diff, /\+say\('a\\n'\);/, 'no backslash doubled');
  assert.match(diff, / line 11\n/);
  assert.doesNotMatch(diff, / line 5\n/);
  s.find([]);
});

test('after a failed check the look is a first one; one that you ask for, too', async () => {
  const root = repo('late');
  await s.allow(root);
  s.play.worker = async ({ text, put, t }) => (/A check of your work/.test(text) ? fs.rmSync(path.join(t.meta.cwd, 'broken')) : (put('broken', 'x\n'), put('a.js', 'a\n')));
  s.find([{ where: 'a.js:1', what: 'It is wrong.' }]);
  await s.give('Late', root);
  const t = await s.when('Late', (x) => x.sent && x.gate?.at);
  assert.deepEqual([t.gate.look, s.looks.at(-1).input.earlier_findings], [['a.js:1: It is wrong.'], undefined]);

  // Handed to the agent by you, the next look judges its answer, also when no file changed.
  s.find([]);
  s.play.worker = async ({ say }) => say('It is right: a has to be there.');
  const from = s.looks.length;
  assert.equal((await s.post('Late', 'fix')).status, 200);
  const fixed = await s.when('Late', (x) => x.gate?.at && x.gate.look === 'clean');
  assert.deepEqual([fixed.gate.look, s.looks.length], ['clean', from + 1]);
  assert.match(s.looks.at(-1).input.answer_to_earlier_findings, /a has to be there/);
  assert.equal((await s.post('Late', 'check')).status, 200);
  await until(() => s.looks.length === from + 2);
  assert.equal(s.looks.at(-1).input.earlier_findings, undefined);
  await s.checked('Late');
});

test('commands the project wants to run wait for your yes, once per project; the rest is there already', async () => {
  const root = repo('unsure');
  s.play.worker = async ({ put }) => put('a.js', 'a\n');
  await s.give('Unsure', root);
  const t = await s.checked('Unsure');
  assert.deepEqual([t.gate.ask.commands, t.gate.checks, t.gate.look], [[CHECK], [], 'clean']);
  assert.equal((await s.post('Unsure', 'checks', { commands: ['rm -rf /'] })).status, 409, 'only what you were shown');
  assert.equal((await s.post('Unsure', 'checks', { commands: [CHECK] })).status, 200);
  const now = await s.when('Unsure', (x) => x.gate?.at && x.gate.checks.length);
  assert.deepEqual([now.gate.checks[0].ok, now.gate.ask], [true, undefined]);

  const other = repo('never');
  await s.give('Never', other);
  await s.checked('Never');
  assert.equal((await s.post('Never', 'checks', { commands: null })).status, 200);
});

test('a commit of yours while the checks run: it begins again with what is there now, and nothing goes back', async () => {
  const root = repo('moving');
  await s.allow(root);
  const from = s.seen.worker.length;
  s.play.worker = async ({ put }) => put('a.js', 'a\n');
  const { Gate } = await import('../src/orchestrator/gate.js');
  const real = Gate.prototype.check;
  let runs = 0;
  Gate.prototype.check = async function (machine, thread, dir, signal) {
    if (thread.title === 'Moving' && runs++ === 0) git(dir, 'commit', '--allow-empty', '-qm', 'Yours');
    return real.call(this, machine, thread, dir, signal);
  };
  try {
    await s.give('Moving', root);
    const t = await s.checked('Moving');
    assert.deepEqual([runs, t.gate.look, t.gate.problems, t.gate.head], [2, 'clean', [], git(s.thread('Moving').meta.cwd, 'rev-parse', 'HEAD')]);
    assert.equal(s.seen.worker.length, from + 1);
  } finally {
    Gate.prototype.check = real;
  }
});

test('a check that passes the second time is said to be unreliable', async () => {
  const root = repo('flaky', { files: { 'check.sh': 'c="$(git rev-parse --git-dir)/ran"; [ -e "$c" ] || { touch "$c"; exit 1; }\n' } });
  await s.allow(root);
  s.play.worker = async ({ put }) => put('a.js', 'a\n');
  await s.give('Flaky', root);
  const { gate } = await s.checked('Flaky');
  assert.deepEqual(gate.checks, [{ name: 'Tests', ok: true, flaky: true }]);
});

test('no look at texts only, at credentials, without Claude Code, or when it is off: nothing waits for it', async () => {
  const root = repo('skips');
  await s.allow(root);
  const from = s.looks.length;
  const run = async (title, file, text) => {
    s.play.worker = async ({ put }) => put(file, text);
    await s.give(title, root);
    return (await s.checked(title)).gate;
  };
  assert.equal((await run('Texts', 'README.md', 'hello\n')).why, 'texts');
  const secret = await run('Secret', 'config.js', `const key = 'ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}';\n`);
  assert.deepEqual([secret.why, secret.file], ['secret', 'config.js']);
  assert.equal(s.looks.length, from, 'neither went to a model');
  s.find({ code: 1, stdout: '', stderr: 'Not logged in' });
  assert.equal((await run('Signed out', 'b.js', 'b\n')).why, 'login');
  s.find([]);
  await s.v.api('PUT', '/api/settings', { orchestrator: { look: 'off' } });
  assert.equal((await run('Off', 'c.js', 'c\n')).why, 'off');
  await s.v.api('PUT', '/api/settings', { orchestrator: { look: 'small' } });
  assert.equal(s.looks.length, from + 1);
});

test('without changed files the answer is the result: no check, no look', async () => {
  const root = repo('asked');
  await s.allow(root);
  const from = s.looks.length;
  s.play.worker = async ({ say }) => say('There are four.\n\nOne, two, three, four.');
  await s.give('Count', root);
  const t = await s.checked('Count');
  assert.deepEqual([t.gate.files, t.gate.checks, s.looks.length], [0, [], from]);
  const [said] = await until(async () => ((await s.told(/“Count”/)).length ? s.told(/“Count”/) : null));
  assert.match(said.text, /^“Count”: There are four\.\n[^]*One, two, three, four/);
});

test('a folder without git: the agent works in it, and Vicar says that it checked nothing', async () => {
  const plain = path.join(fs.realpathSync(dir), 'plain');
  fs.mkdirSync(plain);
  s.play.worker = async ({ put }) => put('a.txt', 'a\n');
  assert.match(await s.give('Plain', plain), /works in the folder itself/);
  assert.equal((await s.checked('Plain')).gate.files, null);
  assert.equal(has(plain, 'a.txt'), true);
});

test('work in the project folder itself: that files changed there unchecked is said, and nothing when none did', async () => {
  const root = repo('here');
  await s.allow(root);
  s.play.worker = async ({ put, t }) => (put('broken', 'x\n'), git(t.meta.cwd, 'add', '-A'), git(t.meta.cwd, 'commit', '-qm', 'broken'));
  await s.give('Here', root, 'Break it', { here: true });
  const t = await s.checked('Here');
  assert.deepEqual([t.gate.unchecked, t.gate.checks, t.gate.files], [true, [], null]);
  const [said] = await until(async () => ((await s.told(/“Here”/)).length ? s.told(/“Here”/) : null));
  assert.match(said.text, /- files changed in the project folder itself, where Vicar checks nothing/);
  s.play.worker = async ({ say }) => say('There are two.');
  await s.give('Only read', root, 'Count them', { here: true });
  assert.equal((await s.checked('Only read')).gate.unchecked, undefined);
  assert.doesNotMatch((await until(async () => ((await s.told(/“Only read”/)).length ? s.told(/“Only read”/) : null)))[0].text, /files changed/);
  // How it was before could not be read, here for want of a repository: then nobody can say that nothing changed.
  const bare = path.join(path.dirname(root), 'bare');
  put(bare, 'a.txt', 'a\n');
  s.play.worker = async ({ t: thread }) => (git(thread.meta.cwd, 'init', '-q'), git(thread.meta.cwd, 'add', '-A'), git(thread.meta.cwd, 'commit', '-qm', 'first'));
  await s.give('Not known', bare, 'Make a repository', { here: true });
  assert.equal((await s.checked('Not known')).gate.unchecked, 'unknown');
  // Nor when it cannot be read any more.
  const gone = repo('gone');
  s.play.worker = async ({ t: thread }) => fs.rmSync(path.join(thread.meta.cwd, '.git'), { recursive: true });
  await s.give('Gone', gone, 'Make a mess', { here: true });
  assert.equal((await s.checked('Gone')).gate.unchecked, 'unknown');
});

test('a plan carried out in a new thread of the folder itself: that nobody checked it is said', async () => {
  const root = repo('planned');
  await s.allow(root);
  s.play.worker = async ({ t, text, put }) => (/^plan/.test(text) ? t.proposePlan('# Do it') : put('a.js', 'a\n'));
  await s.world.thread({ cwd: root, title: 'Planned', plan: true, text: 'plan' });
  await until(() => s.thread('Planned')?.meta.proposed);
  let res;
  s.play.orchestrator = async ({ tool }) => {
    res ??= await tool('answer', { thread: s.id('Planned'), carry_out: 'new_thread' });
  };
  await s.say('go ahead, in a new thread');
  const [, made] = (await until(() => res)).text.match(/\((local\/[^)]+)\)/) ?? assert.fail(res.text);
  const task = await until(async () => (await s.boot()).tasks.find((t) => t.sessionId === made && t.gate?.at));
  assert.equal(task.gate.unchecked, true);
});

test('a thread of yours is left alone until you want it looked at', async () => {
  const root = repo('mine');
  await s.allow(root);
  s.play.worker = async ({ put }) => put('a.js', 'a\n');
  const made = await s.v.api('POST', '/api/threads', { machine: 'local', cwd: root, title: 'Mine', text: 'Write a' });
  assert.equal(made.status, 200);
  await until(() => s.thread('Mine')?.meta.doneAt);
  assert.equal(has(root, 'a.js'), true);
  assert.equal(git(root, 'status', '--porcelain'), '?? a.js');
  assert.equal(await s.task('Mine'), undefined);
  assert.equal((await s.post('Mine', 'check')).status, 200);
  const { gate } = await s.checked('Mine');
  assert.deepEqual([gate.files, gate.own, gate.look], [1, false, 'clean']);
  assert.equal(git(root, 'status', '--porcelain'), '?? a.js', 'your folder: nothing is committed there');
  assert.equal((await s.post('Mine', 'land', { to: 'merge' })).status, 409);
  // From then on Vicar says whether files changed there; after a question it does not claim not to know.
  for (const [work, unchecked] of [[({ say }) => say('Two.'), undefined], [({ put }) => put('b.js', 'b\n'), true]]) {
    const { doneAt } = s.thread('Mine').meta;
    s.play.worker = async (o) => work(o);
    assert.equal((await s.post('Mine', 'send', { text: 'go on' })).status, 200);
    assert.equal((await s.when('Mine', (x) => x.gate?.at && x.gate.turn > doneAt)).gate.unchecked, unchecked);
  }
});

test('Vicar was off when the agent finished: checked at the next start, once', async () => {
  const root = repo('off');
  await s.allow(root);
  let release;
  s.play.worker = async ({ put }) => {
    await new Promise((r) => (release = r));
    put('a.js', 'a\n');
  };
  await s.give('Away', root);
  await until(() => release);
  const from = s.looks.length;
  await s.v.stop();
  release();
  await until(() => s.thread('Away').meta.doneAt);
  await s.start();
  const t = await s.checked('Away');
  assert.deepEqual([t.state, t.gate.look, s.looks.length], ['done', 'clean', from + 1]);
  await s.v.stop();
  await s.start();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(s.looks.length, from + 1, 'and it stands over the next one');
});
