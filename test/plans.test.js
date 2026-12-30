// What the orchestrator plans for later: when it runs, and when it does not.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = (process.env.VICAR_DATA_DIR = tempDir('vicar-plans-'));
const { spokenLine } = await import('../src/voice/speech.js');
const { Plans, answers, parseSpan, parseWhen } = await import('../src/orchestrator/plans.js');
const { ToolRunner, contextChanges } = await import('../src/orchestrator/tools.js');
const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');

const T0 = Date.parse('2026-03-02T07:00:00Z'); // a Monday
const MIN = 60_000;
let n = 0;

function make({ file = path.join(dir, `p${++n}.json`), confirmDangerous = true } = {}) {
  const machines = [{ id: 'local', label: 'here', status: 'online' }, { id: 'm1', label: 'build', status: 'offline' }];
  const sessions = [{ id: 'local/t1', threadId: 't1', agent: 'claude', name: 'shop', machine: 'here', machineId: 'local', status: 'working' }];
  const fleet = {
    list: () => machines,
    get: (id) => machines.find((m) => m.id === id) ?? null,
    findMachine: (ref) => machines.find((m) => m.id === ref || m.label === ref) ?? null,
    sessions: () => sessions,
    locate: (id) => ({ machine: machines.find((m) => id.startsWith(`${m.id}/`) && m.status === 'online') ?? null }),
    resolve: (ref) => {
      const s = sessions.find((x) => x.id === ref || x.name === ref);
      if (!s) throw new Error(`No thread matches "${ref}".`);
      return { session: s, machine: machines[0], thread: { id: s.threadId, ...w.thread } };
    },
  };
  const w = { now: T0, ran: [], trouble: [], up: false, asked: [], result: { ok: true, text: '' }, machines, sessions, file };
  const plans = new Plans({
    file, fleet, zone: () => 'UTC', now: () => w.now,
    probe: async () => w.up,
    execute: async (p) => (w.ran.push(p), w.result),
    obstacle: () => w.obstacle ?? null,
  });
  plans.on('trouble', ({ text }) => w.trouble.push(text));
  const runner = new ToolRunner({ fleet, plans, settings: { get: () => ({ orchestrator: { confirmDangerous } }) }, confirm: async (a) => (w.asked.push(a), w.yes ?? true) });
  const automate = (args, turnKind = 'user') => runner.run('automate', args, { turnKind });
  const go = async (minutes) => {
    w.now += minutes * MIN;
    await plans.tick();
    await new Promise((r) => setImmediate(r));
  };
  return { plans, w, automate, go };
}

const say = (text) => ({ do: 'say', text });
const wake = (text) => ({ do: 'wake', text });
const start = (prompt, more) => ({ do: 'work', args: { agent: 'claude', folder: '/srv/a', machine: 'here', prompt, ...more } });
const send = (prompt) => ({ do: 'work', args: { thread: 'shop', prompt } });

test('times are the user\'s, across a clock change too', () => {
  const at = (t, zone = 'Europe/Berlin', now = T0) => new Date(parseWhen(t, zone, now)).toISOString();
  assert.equal(at('22:00'), '2026-03-02T21:00:00.000Z');
  assert.equal(at('07:30'), '2026-03-03T06:30:00.000Z', 'over today, so tomorrow');
  assert.equal(at('tomorrow 8:00'), '2026-03-03T07:00:00.000Z');
  assert.equal(at('mon 07:00'), '2026-03-09T06:00:00.000Z');
  assert.equal(at('2026-03-29 08:00'), '2026-03-29T06:00:00.000Z', 'summer time began that night');
  assert.throws(() => at('2026-03-01 08:00'), /past/);
  assert.throws(() => at('25:00'), /not a time/);
  assert.throws(() => at('soon'), /not a time/);
  assert.equal(parseSpan('1h30m'), 90 * MIN);
  assert.equal(parseSpan('45min'), 45 * MIN);
  assert.throws(() => parseSpan('2 weeks'));
});

test('at a time: once, with its command kept over a restart, and not hours later', async () => {
  const { w, automate, go, plans } = make();
  const res = await automate({ at: '08:00', run: start('Run the tests') });
  assert.match(res.text, /^Planned \(p_\S+\): mon 2026-03-02 08:00\.$/);
  const again = make({ file: w.file });
  assert.equal(again.plans.items.length, 1);
  assert.equal(again.plans.items[0].run.args.prompt, 'Run the tests');
  await go(59);
  assert.equal(w.ran.length, 0);
  await go(1);
  await go(1);
  assert.equal(w.ran.length, 1);
  assert.equal(plans.items.length, 0);
  await again.go(180);
  assert.equal(again.w.ran.length, 0);
  assert.match(again.w.trouble[0], /off at that time/);
});

test('when a server is back, or something else answers; all conditions together', async () => {
  const { w, automate, go } = make();
  await automate({ online: 'build', at: '08:00', run: wake('look at build') });
  const run = await automate({ online: 'build', run: start('x', { machine: undefined }) });
  assert.ok(run.ok, run.text);
  await automate({ reach: 'db.example.com:5432', run: say('The database is back') });
  await go(5);
  assert.equal(w.ran.length, 0);
  w.machines[1].status = 'online';
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.command), ['work']);
  assert.equal(w.ran[0].run.args.machine, 'm1', 'it runs on the server it waited for');
  w.up = true;
  await go(1);
  assert.equal(w.ran.at(-1).command, 'say');
  await go(60);
  assert.equal(w.ran.at(-1).command, 'wake');
  assert.match((await automate({ online: 'nas', run: wake('x') })).text, /Unknown machine[\s\S]*reach/);
});

test('an agent is done, a server is gone, or nothing happens in time', async () => {
  const { w, automate, go } = make();
  await automate({ done: 'shop', run: say('Shop is done') });
  await automate({ offline: 'here', run: say('gone') });
  await automate({ reach: 'nas', until: '2h', run: say('never') });
  await go(1);
  w.machines[0].status = 'offline';
  await go(0.5);
  w.machines[0].status = 'online'; // a short interruption is none
  await go(0.5);
  assert.equal(w.ran.length, 0);
  w.sessions[0].status = 'done';
  w.machines[0].status = 'offline';
  await go(1);
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.what).sort(), ['Shop is done', 'gone']);
  await go(180);
  assert.match(w.trouble[0], /in time/);
});

test('repeating: not over its last run or near the limit, and three failures end it', async () => {
  const { w, automate, go, plans } = make();
  assert.match((await automate({ every: '5m', run: wake('x') })).text, /15 minutes/);
  assert.match((await automate({ every: 'day', run: wake('x') })).text, /needs the time/);
  await automate({ every: 'weekdays', at: '08:00', run: wake('mail') });
  w.result = { ok: true, text: '', session: 'local/t1' };
  await go(60);
  await go(24 * 60);
  assert.equal(w.ran.length, 1, 'the last run still works');
  w.sessions[0].status = 'idle';
  w.obstacle = 'limit';
  await go(24 * 60);
  assert.equal(w.ran.length, 1);
  w.obstacle = null;
  w.result = { ok: false, text: 'no such folder' };
  await go(24 * 60);
  await go(24 * 60); // Friday
  assert.equal(new Date(plans.items[0].at).toISOString(), '2026-03-09T08:00:00.000Z', 'not at the weekend');
  await go(3 * 24 * 60);
  assert.equal(plans.items.length, 0);
  assert.match(w.trouble.at(-1), /three times in a row/);
});

test('what needs an OK is asked when it is planned; wrong plans are refused then', async () => {
  const { w, automate, plans } = make();
  await automate({ in: '1h', run: start('x') });
  assert.equal(w.asked.length, 0);
  w.yes = false;
  assert.equal((await automate({ in: '1h', run: { do: 'run_command', args: { folder: '/srv', command: 'rm x', machine: 'here' } } })).ok, false);
  assert.match(w.asked[0].detail, /rm x/);
  await automate({ every: '6h', run: wake('x') }, 'event');
  assert.equal(w.asked.length, 2, 'repeating work the user did not just ask for');
  assert.equal(plans.items.length, 1);
  w.thread = { cache: { until: T0 + 30 * MIN }, context: { used: 50_000 } };
  assert.match((await automate({ in: '2h', run: send('go on') })).text, /cold/);
  assert.match((await automate({ in: '1h', run: start('x', { machine: undefined }) })).text, /which machine/);
  assert.match((await automate({ in: '1h' })).text, /what to do/);
  assert.match((await automate({ run: wake('x') })).text, /Say when/);
  assert.match((await automate({ in: '1h', run: { do: 'automate', args: {} } })).text, /can run/);
  const id = plans.items[0].id;
  assert.match((await automate({})).text, new RegExp(`^${id} \\| `));
  assert.ok((await automate({ cancel: id })).ok);
  assert.equal(plans.items.length, 0);
});

test('a port that answers, and one that does not', async () => {
  const net = await import('node:net');
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  assert.equal(await answers(`127.0.0.1:${port}`), true);
  await new Promise((r) => server.close(r));
  assert.equal(await answers(`127.0.0.1:${port}`), false);
});

test('the orchestrator runs a plan: only what needs it costs a turn', async () => {
  const o = new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {} }) }, fleet: {}, tasks: {} });
  o.pump = () => {};
  const said = [];
  o.on('speech.say', (s) => said.push(spokenLine(s.text())));
  const plan = (run) => ({ run, command: run.do, what: 'x' });
  await o.runPlan(plan(say('Stand up\n\nYou have been sitting for two hours.')));
  assert.deepEqual([said, o.queue.length], [['Stand up'], 0]);
  o.runner.run = async () => ({ ok: true, text: 'Sent.' });
  assert.equal((await o.runPlan(plan(send('go')))).ok, true);
  assert.equal(o.queue.length, 0);
  o.runner.run = async () => ({ ok: true, text: 'NOT sent: the prompt cache is cold', sent: false });
  assert.equal((await o.runPlan(plan(send('go')))).ok, false);
  await o.runPlan(plan(wake('look at build')));
  assert.match(o.queue[0].text, /look at build/);
  // Its output is shown as it is; a plan that did not work out says so, without a turn.
  o.runner.run = async () => ({ ok: true, text: 'exit code 0\nall good' });
  await o.runPlan(plan({ do: 'run_command', args: {} }));
  assert.match(o.transcript.at(-1).text, /^The planned command has run: x\n\n```\nexit code 0\nall good\n```$/);
  o.planTrouble(plan(send('go')), 'no such folder');
  assert.match(o.transcript.at(-1).text, /did not work out[\s\S]*no such folder/);
  assert.equal(o.queue.length, 1);
});

test('a snapshot after the first only has what changed', () => {
  const s = (i, status) => `- local/t${i} | claude | ${status} | machine here`;
  const text = (...lines) => ['Machines: here [local] online', 'Threads (id | agent):', ...lines].join('\n');
  const before = text(s(1, 'idle'), s(2, 'idle'), s(3, 'idle'), s(4, 'idle'), s(5, 'idle')) + '\nWaiting for an answer:\n- local/t4 (x): ok?';
  const out = contextChanges(before, text(s(1, 'idle'), s(2, 'working'), s(3, 'idle'), s(4, 'idle')));
  assert.equal(out, ['Changed since the last snapshot:', 'Threads (id | agent):', s(2, 'working'), 'Closed: local/t5', 'No longer waiting: local/t4'].join('\n'));
  assert.equal(contextChanges('Machines: a', 'Machines: b'), 'Machines: b');
});

test('a chain: each step waits for the agent of the one before', async () => {
  const { plans, w, automate, go } = make();
  const id = (res) => /p_[\w-]+/.exec(res.text)?.[0];
  const a = id(await automate({ done: 'shop', run: start('build it') }));
  const b = id(await automate({ after: a, run: send('test it') }));
  const c = await automate({ after: b, run: start('review it', { agent: 'codex' }) });
  assert.match(c.text, /after “test it”/);
  for (const [when, why] of [
    [{ after: 'p_none' }, /No plan p_none/],
    [{ after: a, done: 'shop' }, /neither/],
  ]) assert.match((await automate({ ...when, run: say('x') })).text, why);
  w.result = { ok: true, text: '', session: 'local/t2' };
  await go(5);
  assert.deepEqual(w.ran.length, 0); // the first agent is still at it
  w.sessions[0].status = 'done';
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.what), ['build it']);
  w.sessions.push({ id: 'local/t2', threadId: 't2', agent: 'claude', name: 'a', machine: 'here', machineId: 'local', status: 'working' });
  await go(5);
  assert.equal(w.ran.length, 1);
  w.sessions[1].status = 'idle';
  w.result = { ok: true, text: '' }; // a message names no new thread: its target counts
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.what), ['build it', 'test it']);
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.what), ['build it', 'test it', 'review it']);
  assert.deepEqual([w.trouble, plans.list()], [[], []]);
});

test('a chain ends with a step that fails, is taken off, or was cut off by a restart', async () => {
  const { plans, w, automate, go } = make();
  const chain = async () => {
    await automate({ in: '1m', run: start('one') });
    await automate({ after: plans.list().at(-1).id, run: start('two') });
    await automate({ after: plans.list().at(-1).id, run: start('three') });
    return plans.list().map((p) => p.id);
  };
  await chain();
  w.result = { ok: false, text: 'no such folder' };
  await go(2);
  assert.deepEqual([w.ran.length, plans.list().length], [1, 0]);
  assert.deepEqual(w.trouble, ['The step before it did not run. What was planned after it does not run either.', 'no such folder']);
  const [, second] = await chain();
  plans.remove(second);
  assert.deepEqual(plans.list().map((p) => p.what), ['one']);
  plans.remove(plans.list()[0].id);
  const [first] = await chain();
  w.trouble.length = 0;
  plans.items = plans.items.filter((p) => p.id !== first); // it ran, and Vicar went down
  plans.begin();
  plans.stop();
  assert.deepEqual([plans.list(), w.trouble.length], [[], 1]);
});
