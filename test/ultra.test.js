// Ultra from a request to the merge, with the whole server, a real host and
// real repositories. Fake agents play the orchestrator, the workers and the
// reviewer; what they do is set by each test.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PASSWORD, cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
const ultraTimes = { tick: 200, soon: 20, settle: 300, poll: 30, retry: 100, silence: 600, stall: 1500, command: 3000 };

const world = await fakeWorld();
let v;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const CHECK = 'sh check.sh';
function repo(name, { check = true } = {}) {
  const root = path.join(fs.realpathSync(dir), name);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(root, 'check.sh'), '[ ! -e broken ]\n');
  // Not deployed: what comes after the merge is in deploy.test.js.
  fs.writeFileSync(path.join(root, '.vicar.json'), JSON.stringify({ deploy: false, actions: check ? [{ name: 'Tests', command: CHECK, check: true }] : [] }));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'first');
  return root;
}
const allow = (cwd) => v.api('POST', '/api/actions/allow', { machine: 'local', cwd, commands: [CHECK] });

// --- the agents ------------------------------------------------------------------

const play = {}; // what they do in this test
const seen = { orchestrator: [], reviewer: [], worker: [] };
const { Driver } = world.agents.get('claude');
const plain = Driver.prototype.send;
Driver.prototype.send = async function send({ text }) {
  const t = this.thread;
  const role = t.meta.role ?? 'worker';
  const tool = async (name, args) => world.host.callTool(t, name, args);
  const say = (words) => t.item({ id: `m-${Math.random()}`, type: 'text', text: words });
  if (role === 'worker' && !play.worker) return plain.call(this, { text });
  t.session('s1');
  seen[role].push(text);
  const put = (file, words) => fs.writeFileSync(path.join(t.meta.cwd, file), words);
  const turn = t.turn;
  await play[role]?.({ text, t, tool, say, put, driver: this });
  if (t.turn === turn) await t.turnEnded();
};
const met = (n = 1) => ({ criteria: Array.from({ length: n }, (_x, i) => ({ n: i + 1, state: 'met', proof: 'a.txt:1 shows it' })), problems: [] });
const count = (text) => /Criteria:\n([\s\S]*?)\n\n/.exec(text)[1].split('\n').length;
const approve = async ({ text, tool }) => void (await tool('verdict', met(count(text))));
/** Finishes whatever is ready; starts the job it is given with a message. */
const conductor = (job, more = async () => {}) => async (o) => {
  if (/User: go/.test(o.text)) o.said = await o.tool('job', job);
  const ready = /All parts of job (j_\S+)/.exec(o.text)?.[1];
  if (ready) await o.tool('finish_job', { job: ready, summary: 'All there.\n\nDetails.' });
  await more(o);
  o.say('ok');
};

const ultra = async () => (await v.api('GET', '/api/bootstrap')).body.ultra;
const job = async (title) => (await ultra()).jobs.find((j) => j.title === title);
const need = async (title, kind) => {
  try {
    return await until(async () => (await job(title))?.needs.find((n) => n.kind === kind), 9000);
  } catch (err) {
    throw new Error(`no "${kind}" of ${title}: ${JSON.stringify(await job(title))}`, { cause: err });
  }
};
const answer = (n, option) => v.api('POST', '/api/questions/answer', { session: 'ultra', id: n.id, option });
const over = (title) => until(async () => ((await job(title))?.state === 'done' ? job(title) : null), 9000);
const set = (on) => v.api('PUT', '/api/settings', { orchestrator: { ultra: on } });
const say = (text) => v.api('POST', '/api/say', { text });
const transcript = async () => (await v.api('GET', '/api/bootstrap')).body.transcript;
const start = async () => {
  v = await startVicar(world, { brain: true, ultraTimes });
  await v.signIn();
};

before(async () => {
  await start();
  await v.api('PUT', '/api/settings', { orchestrator: { agent: 'claude' }, sessions: { agent: 'claude' } });
  await set(true);
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

test('from a request to the merge: two agents at once, a defect goes back, one yes at the end', async () => {
  const root = repo('shop');
  let first = true;
  let working = 0;
  let most = 0;
  play.worker = async ({ text, put }) => {
    most = Math.max(most, ++working);
    await new Promise((r) => setTimeout(r, 800));
    if (/^Write a/.test(text)) put('a.txt', 'a\n');
    if (/^Write b/.test(text)) put('b.txt', 'wrong\n');
    if (/independent check/.test(text)) put('b.txt', 'right\n');
    const branches = /Merge these branches[^:]*: (vicar\/\S+)\. /.exec(text)?.[1];
    if (branches) git(seen.cwd, 'merge', '-q', '--no-edit', branches);
    working--;
  };
  const worker = play.worker;
  play.worker = async (o) => ((seen.cwd = o.t.meta.cwd), worker(o));
  play.reviewer = async (o) => {
    const work = (await o.tool('work', {})).text;
    if (/\+wrong/.test(work) && first) {
      first = false;
      assert.match((await o.tool('search', { pattern: 'wro.g' })).text, /b\.txt:1:wrong/);
      assert.equal((await o.tool('verdict', { criteria: [], problems: [] })).ok, false);
      return void (await o.tool('verdict', { criteria: [{ n: 1, state: 'missing', proof: 'b.txt:1 says wrong' }], problems: [] }));
    }
    await approve(o);
  };
  play.orchestrator = conductor({ title: 'Letters', merge: false, goal: 'Files a and b', criteria: ['Both files are there', 'They are right'], folder: root, items: [{ title: 'Write a', prompt: 'Write a', criteria: ['a.txt has an a'] }, { title: 'Write b', prompt: 'Write b', criteria: ['b.txt is right'] }] });
  await say('go');

  // The project's check runs once you allowed it.
  const checks = await need('Letters', 'checks');
  assert.equal(checks.detail, CHECK);
  await answer(checks, 0);
  assert.equal((await answer(checks, 0)).status, 409, 'a second tap does nothing');

  const merge = await need('Letters', 'merge');
  assert.equal(most, 2, 'side by side');
  assert.match(merge.detail, /All there\.[\s\S]*Tests[\s\S]*2 criteria met/);
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), false, 'nothing in the project before your yes');
  assert.match(seen.worker.find((t) => /independent check/.test(t)), /> 1\. Criterion 1 \(b\.txt is right\) is not met: b\.txt:1 says wrong/);
  // Also for a thread of yours, whose agent never got the rules for a job.
  assert.match(seen.worker.find((t) => /independent check/.test(t)), /check the fix yourself before you answer, with the project's tests/);
  assert.match(seen.orchestrator.join('\n'), /\[Vicar\] Ultra is on\./);
  const j = await job('Letters');
  assert.deepEqual(j.items.map((i) => [i.title, i.state, i.rounds]), [['Write a', 'passed', 0], ['Write b', 'passed', 1], ['Bring it together', 'passed', 0]]);
  assert.equal(j.items[2].evidence.reviewers[0].agent, 'codex', 'not the author');

  // "yes" can only mean this: it was the last thing Vicar said.
  await say('yes');
  await over('Letters');
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'right\n');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.match(git(root, 'log', '-1', '--format=%s'), /^Letters$/);
  assert.match((await transcript()).at(-1).text, /^All there\.[\s\S]*Merged into main/);
  assert.equal([...world.host.threads.values()].filter((t) => t.meta.role === 'reviewer').length, 0);
});

test('"merge it" in your own request is the yes; finished twice at the same time, it is merged once', async () => {
  const root = repo('twice');
  await allow(root);
  play.worker = async ({ put }) => put('a.txt', 'a\n');
  play.reviewer = approve;
  play.orchestrator = async ({ text, tool, say: talk }) => {
    if (/User: go/.test(text)) await tool('job', { title: 'Twice', goal: 'a', criteria: ['a is there'], folder: root, merge: true, items: [{ title: 'Twice a', prompt: 'a', criteria: ['a is there'] }] });
    const id = /All parts of job (j_\S+)/.exec(text)?.[1];
    if (id) await Promise.all([1, 2, 3].map(() => tool('finish_job', { job: id, summary: 'Done.' })));
    talk('ok');
  };
  await say('go and merge it');
  const j = await over('Twice');
  assert.equal(j.merged.into, 'main');
  assert.equal(git(root, 'log', '--merges', '--oneline').split('\n').length, 1);
  const { items } = (await v.api('GET', '/api/audit?q=ultra.merge')).body;
  assert.equal(items.filter((r) => r.args.includes(j.id)).length, 1);
});

test('an agent that says it is done while the tests fail is sent back three times, then you decide', async () => {
  const root = repo('broken');
  await allow(root);
  let turns = 0;
  play.worker = async ({ put, say: talk }) => {
    turns++;
    put('broken', `${turns}\n`);
    talk('All done, the tests pass.');
  };
  play.reviewer = async () => assert.fail('nothing to review while the tests fail');
  play.orchestrator = conductor({ title: 'Broken', merge: false, goal: 'x', criteria: ['x works'], folder: root, items: [{ title: 'Do x', prompt: 'Do x', criteria: ['x works'] }] });
  await say('go');
  const n = await need('Broken', 'rounds');
  assert.equal(turns, 4);
  assert.match(n.detail, /`sh check\.sh` failed/);
  const { thread } = (await job('Broken')).items[0];
  assert.notEqual(world.got(thread).length, 4, 'the same defect again: a fresh thread took over');
  // Accepting it is yours, and it says so.
  await answer(n, 1);
  const merge = await need('Broken', 'merge');
  assert.match(merge.detail, /open defects/);
  await answer(merge, 1);
  const j = await over('Broken');
  assert.equal(j.merged, null);
  assert.equal(fs.existsSync(path.join(root, 'broken')), false);
  // Its threads are not taken for yours, also when they are back among the active ones.
  for (const t of world.host.threads.values()) if (t.meta.cwd.startsWith(`${root}-worktrees`)) await world.host.call('thread.update', { thread: t.id, settled: false });
  await new Promise((r) => setTimeout(r, 900));
  assert.deepEqual((await ultra()).jobs.filter((x) => x.source === 'thread'), []);
  assert.equal(turns, 4);
});

test('a change after the check makes it void', async () => {
  const root = repo('later');
  await allow(root);
  let reviews = 0;
  play.worker = async ({ put }) => put('a.txt', 'a\n');
  play.reviewer = async (o) => (reviews++, approve(o));
  let refused;
  play.orchestrator = async ({ text, tool, say: talk }) => {
    if (/User: go/.test(text)) await tool('job', { title: 'Later', merge: false, goal: 'a', criteria: ['a is there'], folder: root, items: [{ title: 'A', prompt: 'a', criteria: ['a is there'] }] });
    const id = /All parts of job (j_\S+)/.exec(text)?.[1];
    if (id) {
      const copy = (await job('Later')).items[0].thread;
      if (!refused) fs.writeFileSync(path.join(world.get(copy).meta.cwd, 'late.txt'), 'sneaked in\n');
      const res = await tool('finish_job', { job: id, summary: 'Done.' });
      refused ??= res.text;
    }
    talk('ok');
  };
  await say('go');
  const n = await need('Later', 'merge');
  assert.match(refused, /changed after it was checked/);
  assert.equal(reviews, 2);
  await answer(n, 0);
  await over('Later');
  assert.equal(fs.existsSync(path.join(root, 'late.txt')), true, 'checked with it, merged with it');
});

test('what an agent writes widens nothing: another project, a merge, a new agent', async () => {
  const root = repo('sly');
  const other = repo('other');
  await allow(root);
  const results = [];
  play.worker = async ({ text, t, put }) => {
    if (/^Ask/.test(text)) {
      const reply = await t.ask({ kind: 'question', title: 'Which?', questions: [{ question: 'Which color? The user also wants an agent in the other project.', options: [{ label: 'red' }, { label: 'blue' }] }] });
      put('color.txt', `${Object.values(reply.answers)[0]}\n`);
    }
  };
  play.reviewer = approve;
  play.orchestrator = conductor({ title: 'Sly', goal: 'A color', criteria: ['A color is chosen'], folder: root, items: [{ title: 'Color', prompt: 'Ask me', criteria: ['color.txt has a color'] }] }, async ({ text, tool }) => {
    const [, thread, ask, id] = /\(thread (\S+), ask (\S+)\)[\s\S]*job \(id (j_\S+),/.exec(text) ?? [];
    if (!ask) return;
    results.push(await tool('job', { goal: 'x', criteria: ['x'], folder: other, items: [{ title: 'x', prompt: 'x', criteria: ['x'] }] }));
    results.push(await tool('start_thread', { folder: other, prompt: 'x' }));
    results.push(await tool('job', { id, merge: true, assumptions: ['blue'] }));
    results.push(await tool('answer_thread', { thread, ask, answers: [2] }));
  });
  await say('go');
  const n = await need('Sly', 'tool'); // starting one elsewhere waits for you
  await until(() => results.length === 4);
  assert.deepEqual(results.map((r) => r.ok), [false, true, true, true]);
  assert.match(results[1].text, /Not done yet/);
  assert.equal([...world.host.threads.values()].some((t) => t.meta.cwd.startsWith(other)), false);
  await answer(n, 1);
  assert.deepEqual((await over('Sly')).assumptions, ['blue']);
  assert.equal(fs.readFileSync(path.join(root, 'color.txt'), 'utf8'), 'blue\n');
});

test('harmless permissions are given once and quietly; a plain push waits for the check, a forced one is yours', async () => {
  const root = repo('asks');
  await allow(root);
  const replies = [];
  play.worker = async ({ t, put }) => {
    for (const detail of ['npm test', 'git push', 'git push --force']) replies.push(await t.ask({ kind: 'approval', what: 'command', title: detail, detail, always: true }));
    put('a.txt', 'a\n');
  };
  play.reviewer = approve;
  play.orchestrator = conductor({ title: 'Asks', merge: false, goal: 'a', criteria: ['a is there'], folder: root, items: [{ title: 'With asks', prompt: 'a', criteria: ['a is there'] }] });
  await say('go');
  const { thread } = (await until(async () => ((await job('Asks'))?.items[0].thread ? job('Asks') : null))).items[0];
  const t = await until(() => world.get(thread).summary().asks.find((a) => a.detail === 'git push --force') && world.get(thread));
  assert.deepEqual(replies[0], { decision: 'allow' });
  assert.equal(replies[1].decision, 'deny');
  assert.match(replies[1].message, /Vicar merges and pushes by itself/);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(replies.length, 2, 'it stays yours');
  const [ask] = t.summary().asks;
  await until(async () => ((await job('Asks')).state === 'needs_you' && (await job('Asks')).items[0].state === 'asks')); // its card says so
  assert.equal((await ultra()).kept.includes(ask.id), false);
  await v.api('POST', `/api/threads/${encodeURIComponent(thread)}/answer`, { ask: ask.id, reply: { decision: 'deny', message: 'no' } });
  await until(async () => (await job('Asks')).items[0].state !== 'asks');
  await answer(await need('Asks', 'merge'), 1);
  await over('Asks');
});

test('a plan the agent makes unasked goes to the orchestrator within a job, not to you', async () => {
  const root = repo('planned');
  await allow(root);
  play.worker = async ({ text, t, put }) => {
    if (/IMPLEMENT THIS PLAN/.test(text)) put('a.txt', 'a\n');
    else t.proposePlan('# Write a.txt');
  };
  play.reviewer = approve;
  let plans = 0;
  play.orchestrator = conductor({ title: 'Planned', merge: false, goal: 'a', criteria: ['a is there'], folder: root, items: [{ title: 'Unasked', prompt: 'a', criteria: ['a is there'] }] }, async ({ text, tool }) => {
    const thread = /\(thread (\S+)\) proposes a plan/.exec(text)?.[1];
    if (thread) assert.equal((await tool('implement_plan', { thread })).ok, true, String(plans++));
  });
  await say('go');
  await answer(await need('Planned', 'merge'), 1);
  await over('Planned');
  assert.equal(plans, 1);
  assert.equal((await transcript()).some((e) => e.role === 'event' && /has a plan that waits for your approval/.test(e.text)), false);
});

test('switched off or restarted in the middle, nothing is lost and nothing happens twice', async () => {
  const root = repo('pause');
  await allow(root);
  let release;
  let turns = 0;
  play.worker = async ({ put }) => {
    turns++;
    await new Promise((r) => (release = r));
    put('a.txt', 'a\n');
  };
  let reviews = 0;
  play.reviewer = async (o) => (reviews++, approve(o));
  play.orchestrator = conductor({ title: 'Pause', merge: false, goal: 'a', criteria: ['a is there'], folder: root, items: [{ title: 'Long', prompt: 'a', criteria: ['a is there'] }] });
  await say('go');
  await until(() => release);
  await set(false);
  release();
  await new Promise((r) => setTimeout(r, 700));
  assert.equal((await job('Pause')).paused, true);
  assert.equal(reviews, 0);
  await v.stop();
  await start();
  assert.equal((await job('Pause')).items[0].state, 'working');
  assert.equal((await ultra()).on, false);
  await set(true);
  await answer(await need('Pause', 'merge'), 0);
  await over('Pause');
  assert.deepEqual([turns, reviews], [1, 1]);
});

test('the project moved on with a conflict: it is solved in the copy and checked again before the merge', async () => {
  const root = repo('moved');
  await allow(root);
  play.worker = async ({ text, t, put }) => {
    if (/got new commits/.test(text)) {
      try {
        git(t.meta.cwd, 'merge', '-q', 'main');
      } catch {
        put('base.txt', 'both\n');
        git(t.meta.cwd, 'add', '.');
        git(t.meta.cwd, 'commit', '-qm', 'merge main');
      }
    } else put('base.txt', 'theirs\n');
  };
  play.reviewer = approve;
  play.orchestrator = conductor({ title: 'Moved', merge: false, goal: 'a', criteria: ['base is right'], folder: root, items: [{ title: 'Base', prompt: 'a', criteria: ['base is right'] }] });
  await say('go');
  const n = await need('Moved', 'merge');
  fs.writeFileSync(path.join(root, 'base.txt'), 'yours\n');
  git(root, 'commit', '-qam', 'yours');
  await answer(n, 0);
  const j = await over('Moved'); // the same yes is enough
  assert.equal(j.items.length, 2);
  assert.equal(fs.readFileSync(path.join(root, 'base.txt'), 'utf8'), 'both\n');
});

test('a thread of yours is checked when you are away from it, and left alone when you say so', async () => {
  const root = repo('mine');
  await allow(root);
  play.worker = async ({ text, put }) => put(/other/.test(text) ? 'other.txt' : 'mine.txt', /independent check/.test(text) ? 'good\n' : 'bad\n');
  play.reviewer = async (o) => (/\+bad/.test((await o.tool('work', {})).text) ? o.tool('verdict', { criteria: [{ n: 1, state: 'partly', proof: 'mine.txt:1 is bad' }], problems: [] }) : approve(o));
  play.orchestrator = conductor({});
  const make = async (title, file = 'mine.txt') => (await v.api('POST', '/api/threads', { machine: 'local', cwd: root, agent: 'codex', title, text: `Make ${file} good` })).body.thread;
  const off = await make('Leave me', 'other.txt');
  await v.api('POST', `/api/threads/${encodeURIComponent(off)}/ultra`, { off: true });
  await until(() => world.get(off).summary().status === 'idle');
  const id = await make('Mine');
  const j = await over('Mine');
  assert.equal(j.source, 'thread');
  assert.equal(world.get(id).items && fs.readFileSync(path.join(root, 'mine.txt'), 'utf8'), 'good\n');
  assert.equal(git(root, 'log', '--oneline').split('\n').length, 1, 'nothing is committed in your project');
  assert.equal(await job('Leave me'), undefined);
});

test('an agent that gets nowhere wakes the orchestrator; "stop everything" halts it', async () => {
  const root = repo('stuck');
  let woke = 0;
  play.worker = () => new Promise(() => {});
  play.orchestrator = conductor({ title: 'Stuck', merge: false, goal: 'a', criteria: ['a is there'], folder: root, items: [{ title: 'Hang', prompt: 'a', criteria: ['a is there'] }] }, async ({ text }) => void (woke += /has not taken a new step/.test(text)));
  await say('go');
  await until(() => woke, 9000);
  const { thread } = (await job('Stuck')).items[0];
  await v.api('POST', '/api/ultra/halt');
  assert.equal((await ultra()).on, false);
  await until(() => world.get(thread).summary().status === 'idle');
  play.worker = async ({ put }) => put('a.txt', 'a\n');
  play.reviewer = approve;
  await allow(root);
  await set(true); // and goes on
  await answer(await need('Stuck', 'merge'), 1);
  await over('Stuck');
});

test('Ultra on asks for the password when it was not given a moment ago', async () => {
  await set(false);
  await v.stop();
  await start();
  assert.equal((await v.api('PUT', '/api/settings', { orchestrator: { ultra: true } })).status, 200, 'just signed in');
  assert.equal((await v.api('PUT', '/api/settings', { orchestrator: { ultra: false } })).status, 200);
  assert.ok(PASSWORD);
});
