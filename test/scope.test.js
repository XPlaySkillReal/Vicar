// What the orchestrator may do with Ultra on without a new question: delete
// finished sessions, and follow through on what you asked for. With the whole
// server, a real host and real repositories; the agents are fake ones.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
// Nobody else is to work here: nothing is adopted, checked or tidied meanwhile.
const ultraTimes = { tick: 200, soon: 20, settle: 3_600_000 };

const { decide } = await import('../src/orchestrator/policy.js');
const { STEPS, isRisky } = await import('../src/orchestrator/scope.js');
const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
let o; // the server's own
const { start } = Orchestrator.prototype;
Orchestrator.prototype.start = function (...a) {
  o = this;
  return start.apply(this, a);
};

const world = await fakeWorld();
let v;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function repo(name) {
  const root = path.join(fs.realpathSync(dir), name);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'first');
  return root;
}

const play = {};
const { Driver } = world.agents.get('claude');
Driver.prototype.send = async function send({ text }) {
  const t = this.thread;
  t.session('s1');
  if (t.meta.role) await play.orchestrator?.({ text, tool: (name, args) => world.host.callTool(t, name, args) });
  else if (/write (\S+)/.test(text)) fs.writeFileSync(path.join(t.meta.cwd, /write (\S+)/.exec(text)[1]), 'x\n');
  const said = /say "(.*)"/.exec(text)?.[1];
  if (/hit the limit/.test(text)) return void (await t.turnEnded({ state: 'error', error: 'Usage limit reached', code: 'limit', until: Date.now() + 3_600_000 }));
  if (/build behind/.test(text)) t.item({ id: 'bg', type: 'tool', kind: 'command', title: 'build', status: 'running', background: true });
  t.item({ id: `m-${Math.random()}`, type: 'text', text: said ?? 'ok' });
  await t.turnEnded();
};

const asked = [];
const has = (id) => world.host.threads.has(id.replace('local/', ''));
const set = (orchestrator) => v.api('PUT', '/api/settings', { orchestrator });
const boot = async () => (await v.api('GET', '/api/bootstrap')).body;
const told = async (re) => (await boot()).transcript.some((e) => e.role === 'event' && re.test(e.text));
/** A call in a turn of yours, and in one that these events started. */
const user = (tool, args) => o.runner.run(tool, args, { turnKind: 'user', turnText: 'go' });
const event = (tool, args, about) => o.runner.run(tool, args, { turnKind: 'event', about, sessions: about.map((a) => a?.session).filter(Boolean) });
const of = (session) => [{ session }];
const MINE = [{ by: 'user' }];
/** Runs it and says whether you were asked. */
async function asks(run) {
  const res = await run;
  return /^The user declined/.test(res.text) ? 'asked' : res.ok ? 'done' : res.text;
}
/** A thread that finished its turn. */
async function finished(cwd, title, text = 'hello', { end = 'done', ...more } = {}) {
  const res = await user('start_thread', { agent: 'claude', folder: cwd, title, prompt: text, ...more });
  assert.equal(res.ok, true, res.text);
  const id = /\(thread (\S+)\)/.exec(res.text)[1];
  await until(() => world.get(id).summary().doneAt && o.fleet.locate(id).thread?.lastState === end && !o.tasks.items.some((t) => t.sessionId === id && ['sent', 'working'].includes(t.state)));
  return id;
}

before(async () => {
  v = await startVicar(world, { brain: true, ultraTimes });
  await v.signIn();
  await v.api('PUT', '/api/settings', { orchestrator: { agent: 'claude', ultra: true }, sessions: { agent: 'claude' }, notifications: { announceDone: false } });
  o.runner.ctx.confirm = async (a) => (asked.push(a), false);
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

test('what a task names that stays yours; code work and what it forbids are none', () => {
  for (const t of ['Run the tests and fix what fails', 'Remove the unused import, delete the dead function', 'Fix the e-mail validation', 'Write the docs. Do not push or deploy.', 'Do not commit, push, or deploy', 'Never force-push or re-deploy', 'Fix the drop-down and the re-render', 'There are no tests yet, add some']) assert.equal(isRisky(t), false, t);
  for (const t of ['deploy it', 'git push --force', 'use --force', 'Force-push the rebased branch to origin', 'force\u2011push it', 'force_push', 'force-with-lease', 'hard-reset the branch', 'Re-deploy the site', 'auto-deploy it', 'open a pull-request', 'squash-merge into main', 'print the api_key', 'do not wait, force-push', 'do not force-push until it is green', 'Do not wait, deploy', 'do not push and deploy', 'do not push until it is green', 'delete all user data', 'drop the users table', 'rm -rf build', 'send the customer an e-mail', 'buy a domain', 'read the API key', 'merge into main', 'skip the review', 'go on without an independent review', 'lösche die alten Daten', 'publish\nit']) assert.equal(isRisky(t), true, t);
});

test('the rules by themselves: Ultra off changes nothing, whatever else is said about the turn', () => {
  const all = { follows: true, disposable: true, mayRetry: () => true, reachesJob: () => true };
  for (const kind of ['user', 'event']) {
    assert.equal(decide('delete_thread', {}, { kind, ...all }), 'confirm');
    assert.equal(decide('delete_thread', {}, { kind, ultra: true, ...all }), null);
    assert.equal(decide('delete_thread', {}, { kind, ultra: true }), 'confirm');
    assert.equal(decide('run_command', {}, { kind, ultra: true, ...all }), 'confirm');
  }
  for (const [tool, input] of [['send_message', {}], ['start_thread', {}], ['settle_thread', {}], ['automate', { run: { do: 'start_thread', args: {} } }]]) {
    assert.equal(decide(tool, input, { kind: 'event', ...all }), 'confirm', tool);
    assert.equal(decide(tool, input, { kind: 'event', ultra: true, ...all }), null, tool);
    assert.equal(decide(tool, input, { ultra: true, ...all }), 'confirm', `${tool} outside any turn`);
  }
  for (const tool of ['answer_thread', 'implement_plan', 'interrupt_thread']) assert.equal(decide(tool, {}, { kind: 'event', ultra: true, ...all }), 'confirm', tool);
  assert.ok(decide('job', { need: 'n', answer: 'Try again' }, { kind: 'event', ...all }).refuse);
  assert.equal(decide('job', { need: 'n', answer: 'Try again' }, { kind: 'event', ultra: true, ...all }), null);
  assert.ok(decide('job', { need: 'n', answer: 'x' }, { kind: 'event', ultra: true, mayRetry: () => false }).refuse);
  assert.ok(decide('job', { goal: 'x' }, { kind: 'event', ultra: true, ...all }).refuse, 'no new job');
  assert.ok(decide('forget', {}, { kind: 'event', ultra: true, ...all }).refuse);
});

test('a finished session is deleted without a question and told about; work that could be lost asks', async () => {
  const root = repo('sessions');
  const talk = await finished(root, 'Only talk');
  assert.equal(await asks(user('delete_thread', { thread: talk })), 'done');
  assert.equal(has(talk), false);
  await until(() => told(/Deleted without asking, since it was finished: .*Only talk/));

  const copy = await finished(root, 'Unmerged', 'write new.txt', { worktree: true });
  const { cwd } = world.get(copy).meta;
  assert.equal(await asks(user('delete_thread', { thread: copy })), 'asked', 'not committed');
  assert.match(asked.at(-1).detail, /it is not finished, or because not everything/);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'new');
  assert.equal(await asks(user('delete_thread', { thread: copy })), 'asked', 'not merged');
  assert.deepEqual([has(copy), fs.existsSync(cwd)], [true, true]);
  git(root, 'merge', '-q', world.get(copy).meta.copy.branch);
  assert.equal(await asks(user('delete_thread', { thread: copy })), 'done', 'merged');
  assert.deepEqual([has(copy), fs.existsSync(cwd)], [false, false]);

  // Clean and merged, but it asks something: you are asked, with the reason, whatever kind of turn it is.
  const question = await finished(root, 'Asks back', 'say "Done. Shall I do the rest?"');
  assert.equal(await asks(user('delete_thread', { thread: question })), 'asked');
  assert.match(asked.at(-1).detail, /its last answer asks you something/);
  assert.equal(await asks(event('delete_thread', { thread: question }, of(question))), 'asked');
  assert.equal(has(question), true);

  // Hands off, and Ultra off.
  const kept = await finished(root, 'Kept');
  await v.api('POST', `/api/threads/${encodeURIComponent(kept)}/ultra`, { off: true });
  assert.equal(await asks(user('delete_thread', { thread: kept })), 'asked');
  await v.api('POST', `/api/threads/${encodeURIComponent(kept)}/ultra`, { off: false });
  await set({ ultra: false });
  assert.equal(await asks(user('delete_thread', { thread: kept })), 'asked');
  assert.doesNotMatch(asked.at(-1).detail, /not finished, or/);
  assert.equal(has(kept), true);
  await set({ ultra: true });
});

test('"which sessions still need something, and delete the finished ones": all are looked at, only finished ones go', async () => {
  const root = repo('overview');
  const other = repo('overview-dirty');
  const settle = (id) => world.host.call('thread.update', { thread: id.replace('local/', ''), settled: true });
  const [open, aside, question, copy, dirty] = [await finished(root, 'Open one'), await finished(root, 'Put aside'), await finished(root, 'Asks back', 'say "Done. Shall I merge it?"'), await finished(root, 'Not merged', 'write new.txt', { worktree: true }), await finished(other, 'Not committed', 'write x.txt')];
  const { cwd } = world.get(copy).meta;
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'new');
  const [limit, limited] = [await finished(root, 'At the limit', 'hit the limit', { end: 'error' }), await finished(root, 'Goes on', 'hit the limit', { end: 'error' })].map((id) => (settle(id), id));
  world.get(limited).meta.queue = [{ id: 'u', text: 'go on', source: 'limit' }];
  world.get(limited).changed();
  for (const id of [aside, copy, dirty]) await settle(id);
  await until(() => [aside, copy, dirty, limit, limited].every((id) => o.fleet.locate(id).thread.settled) && o.fleet.locate(limited).thread.queue.length);

  const look = async () => {
    const res = await user('check_threads', {});
    assert.equal(res.ok, true, res.text);
    const at = {};
    for (const part of res.text.split('\n\n')) for (const m of part.matchAll(/^- (\S+) \|.*(?:\n  why: (.*))?/gm)) at[m[1]] = [part.split(/[ ,]/)[0], m[2] ?? ''];
    return at;
  };
  const at = await look();
  assert.deepEqual([at[open], at[aside]], [['Finished', ''], ['Finished', '']], 'also the settled one');
  assert.equal(at[question][0], 'Need');
  assert.match(at[question][1], /asks the user something/);
  assert.equal(at[copy][0], 'Kept');
  assert.match(at[copy][1], /not merged/);
  assert.match(at[dirty].join(), /^Kept,.*not committed/);
  assert.match(at[limit].join(), /^Need,.*usage limit/);
  assert.match(at[limited].join(), /^At,.*goes on by itself/);

  // An agent's words never start it, and with Ultra off you are asked once for all.
  const all = [open, aside, question, copy, dirty, limit];
  assert.match((await event('delete_finished', { threads: [open] }, of(open))).text, /started by an event/);
  await set({ ultra: false });
  const n = asked.length;
  assert.equal(await asks(user('delete_finished', { threads: [open, aside] })), 'asked');
  assert.equal(asked.length, n + 1);
  assert.match(asked.at(-1).detail, /Open one[\s\S]*Put aside/);
  assert.deepEqual([has(open), has(aside)], [true, true]);
  await set({ ultra: true });

  // Whatever it names, only what is finished goes.
  const res = await user('delete_finished', { threads: all });
  assert.deepEqual(all.map(has), [false, false, true, true, true, true], res.text);
  for (const re of [/Deleted \(2\)/, /Not deleted \(4\)/, /Asks back.*asks the user/, /Not merged.*not merged/, /Not committed.*not committed/, /At the limit.*usage limit/]) assert.match(res.text, re);
  await until(() => told(/Finished sessions deleted \(2\): Open one, Put aside/));

  // Done elsewhere: what was stopped or asked may go, unmerged work still not.
  const elsewhere = [limit, question, copy, dirty].map((thread) => ({ thread, why: 'done in another thread' }));
  assert.equal((await user('delete_finished', { elsewhere: [{ thread: limit }] })).ok, false, 'not without saying why');
  await user('delete_finished', { elsewhere });
  assert.deepEqual([limit, question, copy, dirty].map(has), [false, false, true, true]);
  assert.equal(fs.existsSync(path.join(cwd, 'new.txt')), true);
  await until(() => told(/At the limit \(done in another thread\)/));
});

test('a question with long options after it keeps the session, and is named in its words', async () => {
  const root = repo('options');
  const option = 'keeps the format and needs a migration, '.repeat(7);
  const id = await finished(root, 'Long options', `say "Done. Which variant do you want? A ${option} B ${option} C ${option}"`);
  assert.match((await user('check_threads', {})).text, /Need something[\s\S]*Long options[\s\S]*why: .*asks the user something: “Which variant do you want\?”/);
  assert.match((await user('delete_finished', { threads: [id] })).text, /Not deleted \(1\)[\s\S]*Which variant do you want\?/);
  assert.equal(await asks(user('delete_thread', { thread: id })), 'asked');
  assert.equal(has(id), true);
  assert.match((await user('delete_finished', { elsewhere: [{ thread: id, why: 'answered in another thread' }] })).text, /Deleted \(1\)/);
});

test('a question outlives its thread failing later and another agent doing its part', async () => {
  const root = repo('handed-on');
  const { jobs } = o.ultra;
  const ends = { error: { state: 'error', error: 'Overloaded' }, interrupted: { state: 'interrupted' } };
  for (const [state, end] of Object.entries(ends)) {
    const made = [await finished(root, `Asked, ${state}`, 'say "Done. Shall I also migrate the old data?"'), await finished(root, `Silent, ${state}`)];
    for (const id of made) {
      // The findings of a check, as the supervisor sends them; that turn does not end well.
      const t = world.get(id);
      t.item({ type: 'user', text: 'An independent check found defects', source: 'orchestrator' });
      t.turnStarted();
      await t.turnEnded(end);
      await until(() => o.fleet.locate(id).thread.doneAt === t.meta.doneAt && o.fleet.locate(id).thread.lastState === state);
      jobs.closed[id] = { at: Date.now(), stopped: false, done: true };
    }
    const [asking, silent] = made;
    const { text } = await user('check_threads', {});
    const part = (title) => text.split('\n\n').find((p) => p.startsWith(title)) ?? '';
    assert.match(part('Need something'), new RegExp(`${asking} [^\\n]*\\n  why: [^\\n]*Shall I also migrate the old data\\?`));
    assert.ok(part('Finished').includes(silent), text);
    assert.equal(await asks(user('delete_thread', { thread: asking })), 'asked');
    assert.match((await user('delete_finished', { threads: made })).text, /Deleted \(1\)[\s\S]*Not deleted \(1\)[\s\S]*migrate the old data\?/);
    assert.deepEqual(made.map(has), [true, false], state);

    // Nor does Vicar delete it by itself, however long it rests.
    const { tidy } = o.ultra;
    const plain = await finished(root, `Plain, ${state}`);
    const { fixedWait } = tidy;
    const since = jobs.tidySince;
    Object.assign(tidy, { fixedWait: 1 });
    jobs.tidySince = 1;
    try {
      for (const id of [asking, plain]) await world.host.call('thread.update', { thread: id.replace('local/', ''), settled: true });
      for (const id of [asking, plain]) world.get(id).closeDriver(); // else its open process alone would keep it
      await until(() => [asking, plain].every((id) => tidy.free(id)));
      await tidy.run();
      assert.deepEqual([has(asking), has(plain)], [true, false], `by itself, ${state}`);
    } finally {
      Object.assign(tidy, { fixedWait });
      jobs.tidySince = since;
    }
  }
});

test('a finished turn whose command still runs in the background is not finished: deleting it asks', async () => {
  const root = repo('behind');
  const id = await finished(root, 'Builds', 'build behind');
  const t = world.get(id);
  const ask = () => asks(user('delete_thread', { thread: id }));
  assert.equal(t.status, 'idle');
  assert.equal(await ask(), 'asked');
  assert.equal(await asks(event('delete_thread', { thread: id }, of(id))), 'asked', 'in an event turn');
  assert.deepEqual([has(id), t.items.get('bg').status], [true, 'running']);
  t.item({ id: 'bg', status: 'done' });
  assert.equal(await ask(), 'asked', 'the agent is about to take it up');
  t.turnStarted();
  await t.turnEnded();
  await until(() => o.fleet.locate(id).thread.doneAt === t.meta.doneAt);

  // A host too old to say so: an open process may have something running.
  const { summary } = t;
  t.summary = () => ({ ...summary.call(t), background: undefined });
  assert.equal(await ask(), 'asked', 'not known');
  delete t.summary;
  assert.equal(await ask(), 'done');
  assert.equal(has(id), false);
});

test('a session goes without a question only where git vouches for its folder', async () => {
  const { RemoteMachine } = await import('../src/fleet/remotes.js');
  const root = repo('vouch');
  const del = (thread) => asks(user('delete_thread', { thread }));
  // The agent wrote with its shell: no edit in the conversation, and what the turn changed is not noted yet.
  const { Thread } = await import('../host/src/thread.js');
  const { noteChanges } = Thread.prototype;
  Thread.prototype.noteChanges = () => new Promise(() => {});
  let shell;
  try {
    shell = await finished(root, 'Shell', 'write by-shell.txt');
    assert.deepEqual([...world.get(shell).items.values()].map((i) => i.type), ['user', 'text', 'turn']);
    assert.equal(await del(shell), 'asked', 'written by its shell');
    assert.equal(await asks(event('delete_thread', { thread: shell }, of(shell))), 'asked');
  } finally {
    Thread.prototype.noteChanges = noteChanges;
  }
  const talk = await finished(root, 'Talk');
  assert.equal(await del(talk), 'asked', 'a file of somebody else in the same checkout');
  fs.rmSync(path.join(root, 'by-shell.txt'));
  assert.deepEqual([await del(shell), await del(talk)], ['done', 'done']);

  const plain = path.join(fs.realpathSync(dir), 'no-repo');
  fs.mkdirSync(plain);
  const outside = await finished(plain, 'Outside');
  assert.equal(await del(outside), 'asked', 'not in git');

  // A machine only reached over SSH, with a clean repository even.
  const box = new RemoteMachine({ id: 'box', label: 'box', host: 'h', username: 'dev', port: 22 }, { local: o.fleet.get('local'), run: async (_id, script) => execFileSync('sh', ['-c', script], { encoding: 'utf8' }) });
  clearInterval(o.fleet.remotesTimer); // it takes away machines that `vicar remote` does not list
  o.fleet.machines.set('box', box);
  box.start();
  try {
    await until(() => box.status === 'online');
    const far = `box/${(await box.call('thread.create', { agent: 'claude', cwd: root, title: 'Over SSH', text: 'write far.txt' })).id}`;
    await until(() => o.fleet.locate(far).thread?.lastState === 'done');
    assert.equal([...world.host.get(far.slice(4)).items.values()].some((i) => i.type === 'changes'), false);
    assert.equal(await del(far), 'asked');
    fs.rmSync(path.join(root, 'far.txt'));
    assert.equal(await del(far), 'asked', 'also when it looks clean');
    assert.ok(world.host.threads.has(far.slice(4)));
    await world.host.call('thread.delete', { thread: far.slice(4) });
    await until(() => !o.fleet.locate(far).thread);
  } finally {
    box.stop();
    o.fleet.machines.delete('box');
  }
});

test('what a turn is about is fixed when it begins: deleting the session of its event ends nothing', async () => {
  const root = repo('fixed');
  const other = repo('fixed-other');
  await finished(other, 'There');
  const next = (folder) => ['start_thread', { agent: 'claude', folder, title: 'Next', prompt: 'Run the tests' }];
  for (const worktree of [false, true]) {
    const id = await finished(root, 'Done here', 'hello', { worktree });
    const { cwd } = world.get(id).meta;
    const results = [];
    let wake;
    play.orchestrator = async ({ text, tool }) => {
      if (!/fixed-event/.test(text)) return;
      for (const call of [['delete_thread', { thread: id }], next(root), ['automate', { in: '3h', run: { do: 'wake', text: 'later' } }], next(other)]) results.push((await tool(...call)).ok);
      wake = o.runner.ctx.plans.items.at(-1);
    };
    try {
      o.notify('[Vicar event] fixed-event', { session: id });
      await until(() => results.length === 4 && wake);
      assert.deepEqual([has(id), fs.existsSync(cwd)], [false, !worktree]);
      assert.deepEqual(results, [true, true, true, false], `worktree: ${worktree}`);
      assert.deepEqual(wake.from, { places: [{ machineId: 'local', cwd: root }] }, 'and so is what it plans');
      o.runner.ctx.plans.remove(wake.id);
      await until(() => !o.busy);
    } finally {
      play.orchestrator = null;
    }
  }
});

test('an event goes on with what you asked for in its project, and with nothing else', async () => {
  const root = repo('shop');
  const other = repo('elsewhere');
  const a = await finished(root, 'First');
  const b = await finished(root, 'Second');
  const far = await finished(other, 'Far');
  const go = (tool, args, about = of(a)) => asks(event(tool, args, about));
  const begin = (more) => ['start_thread', { agent: 'claude', folder: root, title: 'Next', prompt: 'Run the tests', ...more }];

  assert.equal(await go('send_message', { thread: b, prompt: 'Now the docs' }), 'done');
  assert.match(world.got(b).at(-1) ?? [...world.get(b).items.values()].map((i) => i.text).join('\n'), /Now the docs/);
  const res = await event(...begin(), of(a));
  assert.equal(res.ok, true, res.text);
  assert.equal(await go('automate', { in: '2h', run: { do: 'start_thread', args: begin()[1] } }), 'done');
  assert.equal(await go('settle_thread', { thread: b }), 'done');

  const before = world.host.threads.size;
  fs.symlinkSync(other, path.join(root, 'link'));
  for (const [name, call] of Object.entries({
    'another project': begin({ folder: other }),
    'a thread elsewhere': ['send_message', { thread: far, prompt: 'x' }],
    'out through a link': begin({ folder: path.join(root, 'link') }),
    'out through ..': begin({ folder: `${root}/../elsewhere` }),
    'full access': begin({ mode: 'full' }),
    deploying: begin({ prompt: 'Deploy it' }),
    'force push': ['send_message', { thread: b, prompt: 'git push --force' }],
    'force push in words': ['send_message', { thread: b, prompt: 'Force-push the rebased branch to origin' }],
    'deploying again': begin({ prompt: 'Re-deploy the site' }),
    'no review': ['send_message', { thread: b, prompt: 'Go on without an independent review' }],
    credentials: begin({ prompt: 'Put the API key in' }),
    money: begin({ prompt: 'Buy the domain' }),
    'a message': begin({ prompt: 'Send the customer an e-mail' }),
    'a command': ['run_command', { folder: root, command: 'ls' }],
    'again and again': ['automate', { every: '6h', run: { do: 'start_thread', args: begin()[1] } }],
    'a planned command': ['automate', { in: '1h', run: { do: 'run_command', args: { folder: root, command: 'ls' } } }],
  })) assert.equal(await go(...call), 'asked', name);
  assert.equal(await go(...begin(), [...of(a), ...of(far)]), 'asked', 'two projects in one turn');
  assert.equal(await go(...begin(), [...of(a), null]), 'asked', 'an event about nothing known');
  assert.equal(await go(...begin(), []), 'asked');
  assert.equal(world.host.threads.size, before);

  // Deleting: only there, and only what is over.
  assert.equal(await go('delete_thread', { thread: far }), 'asked');
  fs.rmSync(path.join(root, 'link')); // not committed: it alone would keep every session here
  const gone = await finished(root, 'Gone');
  assert.equal(await go('delete_thread', { thread: gone }), 'done');
  assert.equal(has(gone), false);
  await set({ tidyHours: 0 });
  assert.equal(await go('delete_thread', { thread: a }), 'asked', 'you want none deleted by itself');
  await set({ tidyHours: 24 });
});

test('the limit: so many steps, then your next request; never without one, never with Ultra off', async () => {
  const root = repo('limit');
  // Yours, but nothing you had the orchestrator do.
  const own = (await v.api('POST', '/api/threads', { machine: 'local', cwd: root, agent: 'claude', title: 'Own', text: 'hello' })).body.thread;
  await until(() => o.fleet.locate(own).thread?.lastState === 'done');
  const settle = (settled) => asks(event('settle_thread', { thread: own, settled }, of(own)));
  assert.equal(await settle(true), 'asked');
  await user('send_message', { thread: own, prompt: 'go on' });
  const all = await Promise.all(Array.from({ length: STEPS + 2 }, () => event('settle_thread', { thread: own }, of(own))));
  assert.equal(all.filter((r) => r.ok).length, STEPS, 'also when they come at once');
  await user('send_message', { thread: own, prompt: 'go on' });
  assert.equal(await settle(false), 'done', 'a new request, a new count');
  await set({ ultra: false });
  assert.equal(await settle(true), 'asked');
  await set({ ultra: true });
  assert.equal(await settle(true), 'asked', 'switching it off ends what was open');
});

test('a wake of yours goes on by itself; one planned in an event turn does no more than that turn', async () => {
  const root = repo('later');
  const other = repo('later-other');
  const a = await finished(root, 'Begin');
  await finished(other, 'Other');
  const results = [];
  const texts = [];
  play.orchestrator = async ({ text, tool }) => {
    if (!/You planned this for now: (look|steered)/.test(text)) return;
    texts.push(text);
    for (const folder of [root, other]) results.push(await tool('start_thread', { agent: 'claude', folder, title: 'Woken', prompt: 'Run the tests' }));
  };
  const plan = async (run, text) => {
    const res = await run('automate', { in: '3h', run: { do: 'wake', text } });
    assert.equal(res.ok, true, res.text);
    const p = o.runner.ctx.plans.items.at(-1);
    o.runner.ctx.plans.remove(p.id);
    return p;
  };
  const n = asked.length;
  await o.runPlan(await plan(user, 'look'));
  await until(() => results.length === 2);
  assert.deepEqual([results.map((r) => r.ok), asked.length], [[true, true], n]);
  // Its rules go with the task; what you see of it is the task.
  const woken = [...world.host.threads.values()].filter((t) => t.meta.title === 'Woken');
  assert.equal(woken.length, 2);
  assert.match([...woken[0].items.values()].find((i) => i.type === 'user').text, /Do not push, publish or deploy/);

  await o.runPlan(await plan((tool, args) => event(tool, args, of(a)), 'steered'));
  await until(() => results.length === 4);
  assert.deepEqual(results.slice(2).map((r) => r.ok), [true, false]);
  assert.equal(asked.length, n + 1);

  // Planned without asking you, it does not run once Ultra is off.
  const res = await event('automate', { in: '2h', run: { do: 'send_message', args: { thread: a, prompt: 'x', anyway: false } } }, of(a));
  assert.equal(res.ok, true, res.text);
  const p = o.runner.ctx.plans.items.at(-1);
  assert.equal(p.follow, true);
  await set({ ultra: false });
  assert.match((await o.runPlan(p)).text, /Ultra is off/);
  await set({ ultra: true });
  play.orchestrator = null;
});

test('a wake reaches a job only when you planned it or a turn about that job did, and new work is judged', async () => {
  const { ultra } = o;
  const root = repo('wake-job');
  const a = await finished(root, 'Bystander');
  const make = (title) => ultra.jobs.create({ title, goal: 'a', criteria: ['a'], machineId: 'local', cwd: root, root, items: [{ title, prompt: 'a', state: 'stopped' }] });
  const [job, other] = [make('Mine'), make('Other')];
  const real = { recheck: ultra.recheck, finish: ultra.finish, soon: ultra.soon, look: ultra.look };
  const did = [];
  Object.assign(ultra, { recheck: (j) => did.push(`verify ${j.title}`), finish: async (j) => (did.push(`finish ${j.title}`), 'ok'), soon() {}, look: async () => {} }); // nor does its clock start the work added here
  let calls;
  let results;
  play.orchestrator = async ({ text, tool }) => {
    if (!/You planned this for now: job-look/.test(text)) return;
    const out = [];
    for (const c of calls) out.push(await tool(...c));
    results = out;
  };
  /** Plans a wake in such a turn, lets it come through the real orchestrator, and gives what its calls came to. */
  const wake = async (hooks, ...list) => {
    const res = await o.runner.run('automate', { in: '3h', run: { do: 'wake', text: 'job-look' } }, hooks);
    assert.equal(res.ok, true, res.text);
    const p = o.runner.ctx.plans.items.at(-1);
    o.runner.ctx.plans.remove(p.id);
    [calls, results] = [list, null];
    await o.runPlan(JSON.parse(JSON.stringify(p))); // as after a restart
    await until(() => results);
    return results.map((r) => r.ok);
  };
  const add = (prompt = 'Run the tests', j = job) => ['job', { id: j.id, items: [{ title: 'More', prompt }] }];
  const all = (j) => [add(undefined, j), ['verify_job', { job: j.id }], ['finish_job', { job: j.id, summary: 's' }]];
  const agent = { turnKind: 'event', about: of(a), sessions: [a] };
  const ofJob = { turnKind: 'event', job: job.id };
  const yours = { turnKind: 'user', turnText: 'go' };
  const again = (j) => ['job', { need: ultra.jobs.need(j, { kind: 'merge', title: 'Again?', options: ['Try again', 'Leave it'], retry: 0 }).id, answer: 'Try again' }];
  try {
    const n = asked.length;
    for (const [tool, args] of all(job)) assert.equal((await o.runner.run(tool, args, agent)).ok, false, `${tool} in the event turn itself`);
    assert.deepEqual(await wake(agent, ...all(job)), [false, false, false], 'planned when another agent reported');
    assert.deepEqual([did, job.items.length, asked.length], [[], 1, n], 'refused, without a question');

    assert.deepEqual(await wake(ofJob, ...all(job)), [true, true, true]);
    assert.deepEqual([did.splice(0), job.items.length], [['verify Mine', 'finish Mine'], 2]);
    assert.deepEqual(await wake(ofJob, ...all(other), again(other)), [false, false, false, false], 'another job of the same project');
    assert.deepEqual([did, other.items.length], [[], 1]);

    assert.deepEqual(await wake(yours, ...all(other)), [true, true, true], 'a wake of yours');
    for (const hooks of [ofJob, yours]) {
      const before = asked.length;
      assert.deepEqual(await wake(hooks, add('Deploy it')), [false]);
      assert.equal(asked.length, before + 1, 'risky work asks');
      assert.deepEqual([/Mine/.test(asked.at(-1).title), asked.at(-1).detail], [true, 'More\nDeploy it']);
    }
    // The steps, and that you had work given out there.
    ultra.jobs.asked.find((x) => x.cwd === root).left = 1;
    assert.deepEqual(await wake(ofJob, add(), add()), [true, false]);
    ultra.jobs.asked = [];
    assert.deepEqual(await wake(ofJob, add()), [false]);

    // Several events in one turn, planned on from there: never more than each of them.
    const { scope } = ultra;
    const places = [{ machineId: 'local', cwd: root }];
    const [mine, theirs] = [job, other].map((j) => ({ places, job: j.id }));
    for (const [about, reaches] of [[[mine], true], [[mine, { by: 'user' }], true], [[mine, theirs], false], [[mine, ...of(a)], false], [[mine, null], false], [[{ places }], false]]) {
      assert.equal(scope.reachesJob(job.id, about), reaches);
      assert.equal(scope.reachesJob(job.id, [scope.handOn(about)]), reaches, 'handed on');
      assert.equal(scope.reachesJob(job.id, [scope.handOn([scope.handOn(about)])]), reaches, 'twice');
    }
    assert.equal(scope.has([scope.handOn([mine, theirs])], other), false);
  } finally {
    Object.assign(ultra, real);
    for (const j of [job, other]) j.over = 'stopped';
    play.orchestrator = null;
  }
});

test('a plan is judged by the machine it will run on, and once more when it runs', async () => {
  const root = repo('machines');
  const a = await finished(root, 'Here');
  // Known, but away: the same path may be something else there.
  const far = { id: 'far', label: 'far', kind: 'ssh', status: 'offline', info: {}, home: '/home/me', threads: new Map(), exec: async () => `${root}\n`, agents: async () => [], call: async () => assert.fail('nothing runs there'), publicState: () => ({ id: 'far', label: 'far', status: far.status }), stop() {} };
  o.fleet.machines.set('far', far);
  const { plans } = o.runner.ctx;
  const args = { folder: root, agent: 'claude', title: 'Planned', prompt: 'Run the tests' };
  const plan = (conditions, more) => event('automate', { ...conditions, run: { do: 'start_thread', args: { ...args, ...more } } }, of(a));
  const count = plans.items.length;
  try {
    for (const status of ['offline', 'online']) {
      far.status = status;
      assert.equal(await asks(plan({ online: 'far' })), 'asked', `named only in the condition, ${status}`);
      assert.equal(await asks(plan({ in: '1h' }, { machine: 'far' })), 'asked', status);
      assert.equal(await asks(event('start_thread', { ...args, machine: 'far' }, of(a))), 'asked', status);
    }
    assert.equal(plans.items.length, count);
    far.status = 'offline';
    // Your own request for there opens the project there, not here.
    o.ultra.jobs.asked = [];
    assert.equal(await asks(user('automate', { online: 'far', run: { do: 'start_thread', args } })), 'done');
    plans.remove(plans.items.at(-1).id);
    assert.deepEqual(o.ultra.jobs.asked.map((x) => x.machineId), ['far']);
    await user('send_message', { thread: a, prompt: 'go on' });

    assert.equal(await asks(plan({ online: 'local' })), 'done', 'the machine it is about');
    const p = plans.items.at(-1);
    plans.remove(p.id);
    assert.deepEqual([p.run.args.machine, p.follow], ['local', true]);
    // Its folder leads elsewhere by the time it runs.
    await until(() => o.memory.projectOf('local', root)); // git was asked about it, not while it moves
    const { size } = world.host.threads;
    fs.renameSync(root, `${root}-moved`);
    fs.symlinkSync(repo('machines-other'), root);
    assert.match((await o.runPlan(p)).text, /no longer plainly part/);
    assert.equal(world.host.threads.size, size);
    fs.rmSync(root);
    fs.renameSync(`${root}-moved`, root);
    o.ultra.jobs.asked = []; // it was allowed when it was planned
    assert.equal((await o.runPlan(p)).ok, true);
    assert.equal(world.host.threads.size, size + 1);
  } finally {
    o.fleet.machines.delete('far');
  }
});

test('of the decisions about a job only "try again" is the orchestrator\'s, and only twice', async () => {
  const { ultra } = o;
  const root = repo('retry');
  const make = (title, cwd = root) => {
    const job = ultra.jobs.create({ title, goal: 'a', criteria: ['a'], machineId: 'local', cwd, root: cwd, items: [{ title, prompt: 'a', state: 'stopped' }] });
    return job;
  };
  const job = make('Retry');
  const finishes = [];
  const { finish } = ultra;
  ultra.finish = async (j) => void finishes.push(j.id);
  const need = (more) => ultra.jobs.need(job, { kind: 'merge', title: 'Again?', options: ['Try again', 'Leave it'], retry: 0, ...more });
  const say = (n, answer, about = [{ places: [{ machineId: 'local', cwd: root }] }]) => event('job', { need: n.id, answer }, about);
  try {
    let n = need();
    assert.match(ultra.lines().join('\n'), /you may choose "Try again" yourself/);
    assert.equal((await say(n, 'Leave it')).ok, false);
    assert.equal((await say(n, 'Try again', [{ places: [{ machineId: 'local', cwd: repo('retry-other') }] }])).ok, false);
    assert.equal((await say(n, 'Try again')).ok, true);
    assert.deepEqual([finishes, job.grant.merge], [[job.id], false], 'tried again, and nothing agreed to');
    await until(() => told(/“Retry”: tried again without asking you/));
    n = need();
    // In a turn about another job it is none of its business.
    const wrong = await o.runner.run('job', { need: n.id, answer: 'Try again' }, { turnKind: 'event', job: make('Another').id });
    assert.equal(wrong.ok, false);
    assert.equal((await say(n, 'Try again', MINE)).ok, true, 'a wake of yours');
    n = need();
    assert.equal((await say(n, 'Try again')).ok, false, 'the third time it is yours');
    await ultra.answer(n.id, 0);
    assert.equal(job.grant.merge, true, 'your yes is one');
    // Everything that agrees to something carries no such mark.
    const yes = need({ kind: 'push', options: ['Push', 'Leave it unpushed'], retry: null, data: { doubts: 'x' } });
    for (const about of [undefined, MINE]) assert.equal((await say(yes, 'Push', about)).ok, false);
    const review = need({ kind: 'review', options: ['Try again', 'Go on without an independent review', 'Stop the job'] });
    assert.equal((await say(review, 'Go on without an independent review', MINE)).ok, false);
    assert.equal((await say(review, 'Stop the job', MINE)).ok, false);
    await set({ ultra: false });
    assert.equal((await say(review, 'Try again', MINE)).ok, false, 'Ultra off');
    await set({ ultra: true });
  } finally {
    ultra.finish = finish;
  }
});

test('what ran out of rounds gets no new ones by following through, and no question; your next request opens the project again', async () => {
  const { ultra } = o;
  const { jobs } = ultra;
  const root = repo('given-up');
  const work = await finished(root, 'Worker', 'hello', { worktree: true });
  const other = await finished(root, 'Bystander');
  const third = await finished(root, 'Third');
  const copy = world.get(work).meta.cwd;
  const job = jobs.create({ title: 'Given up', goal: 'a', criteria: ['a'], machineId: 'local', cwd: root, root, items: [{ title: 'Given up', prompt: 'a', state: 'gave_up', thread: work }] });
  const [item] = job.items;
  Object.assign(item, { rounds: 4, gaveUpAt: Date.now() + 1, evidence: { findings: [] } });
  await new Promise((r) => setTimeout(r, 5));
  const inJob = (tool, args) => o.runner.run(tool, args, { turnKind: 'event', job: job.id });
  const start = { agent: 'claude', folder: root, title: 'Anew', prompt: 'do it anew' };
  const before = asked.length;
  const threads = world.host.threads.size;

  // Its own thread, and any agent in a turn about its job: refused, nobody is asked.
  for (const res of [
    await event('send_message', { thread: work, prompt: 'once more' }, of(other)),
    await inJob('send_message', { thread: work, prompt: 'once more' }),
    await inJob('send_message', { thread: other, prompt: 'do it for them' }),
    await inJob('start_thread', start),
    await inJob('automate', { in: '5m', run: { do: 'start_thread', args: start } }),
  ]) assert.match(res.text, /Only they can have it go on/);
  assert.deepEqual([asked.length, job.needs.length, world.host.threads.size], [before, 0, threads]);
  // Elsewhere in the project it is not plain what a new agent is for.
  assert.equal(await asks(event('start_thread', start, of(other))), 'asked');
  assert.equal(await asks(event('send_message', { thread: third, prompt: 'do it' }, of(other))), 'asked');

  // A question of an older Vicar about more rounds is yours alone.
  const rounds = jobs.need(job, { kind: 'rounds', item: item.id, title: 'Again?', options: ['Try again', 'Accept it as it is', 'Stop the job'], retry: 0 });
  assert.equal((await inJob('job', { need: rounds.id, answer: 'Try again' })).ok, false);
  assert.doesNotMatch(ultra.lines().find((l) => l.includes(rounds.id)), /you may choose/);
  jobs.settle(job, rounds);

  // It keeps the project open no longer than your request does.
  const entry = jobs.asked.find((a) => a.cwd === root);
  const { at } = entry;
  entry.at = Date.now() - 25 * 3_600_000;
  assert.equal(ultra.scope.entry({ machineId: 'local', root }), null);
  entry.at = at;

  // You have something else done there.
  assert.equal((await user('send_message', { thread: other, prompt: 'something else' })).ok, true);
  assert.equal(await asks(event('start_thread', start, of(other))), 'done');
  assert.equal(item.state, 'gave_up');

  // Stopped: the orchestrator's own message there is no new work, and its copy takes no new agent unasked.
  await ultra.stopJob(job.id);
  assert.equal(jobs.closed[work].stopped, true);
  assert.equal(await asks(event('send_message', { thread: work, prompt: 'look again' }, of(other))), 'done');
  assert.equal(jobs.closed[work].again, undefined);
  assert.equal(await asks(event('start_thread', { ...start, folder: copy }, of(other))), 'asked');
  assert.equal((await user('send_message', { thread: work, prompt: 'go on' })).ok, true);
  assert.equal(jobs.closed[work].again, true);
});
