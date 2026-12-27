// What the orchestrator plans for later: when it runs, and when it does not.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = (process.env.VICAR_DATA_DIR = tempDir('vicar-plans-'));
const { Plans, answers, parseSpan, parseWhen } = await import('../src/orchestrator/plans.js');
const { parseCli } = await import('../src/orchestrator/cli.js');
const { ToolRunner, contextChanges } = await import('../src/orchestrator/tools.js');
const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');

const T0 = Date.parse('2026-03-02T07:00:00Z'); // a Monday
const MIN = 60_000;
let n = 0;

function make({ file = path.join(dir, `p${++n}.json`), confirmDangerous = true } = {}) {
  const machines = [{ id: 'local', label: 'here', status: 'online' }, { id: 'm1', label: 'build', status: 'offline' }];
  const sessions = [{ id: 'local/w1:p1', paneId: 'w1:p1', agent: 'claude', name: 'shop', machine: 'here', machineId: 'local', status: 'working' }];
  const fleet = {
    list: () => machines,
    get: (id) => machines.find((m) => m.id === id) ?? null,
    findMachine: (ref) => machines.find((m) => m.id === ref || m.label === ref) ?? null,
    sessions: () => sessions,
    locate: (id) => ({ machine: machines.find((m) => id.startsWith(`${m.id}/`) && m.status === 'online') ?? null }),
    resolve: (ref) => {
      const s = sessions.find((x) => x.id === ref || x.name === ref);
      if (!s) throw new Error(`No agent session matches "${ref}".`);
      return { session: s, machine: machines[0] };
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
  const cache = { get: () => w.cache ?? null };
  const runner = new ToolRunner({ fleet, plans, cache, settings: { get: () => ({ orchestrator: { confirmDangerous } }) }, confirm: async (a) => (w.asked.push(a), w.yes ?? true) });
  const cli = (argv, turnKind = 'user', stdin) => {
    const { tool, args } = parseCli(argv, stdin);
    return runner.run(tool, args, { turnKind });
  };
  const go = async (minutes) => {
    w.now += minutes * MIN;
    await plans.tick();
    await new Promise((r) => setImmediate(r));
  };
  return { plans, w, cli, go };
}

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
  const { w, cli, go, plans } = make();
  const res = await cli(['plan', '--at', '08:00', '--', 'start', 'default', '/srv/shop', '--machine', 'here', '--prompt', '-'], 'user', 'Run the --all tests');
  assert.match(res.text, /^Planned \(p_\S+\): mon 2026-03-02 08:00\.$/);
  const again = make({ file: w.file });
  assert.equal(again.plans.items.length, 1);
  assert.equal(parseCli(again.plans.items[0].argv, again.plans.items[0].stdin).args.prompt, 'Run the --all tests');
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
  const { w, cli, go } = make();
  await cli(['plan', '--online', 'build', '--at', '08:00', '--', 'wake', 'look at build']);
  const run = await cli(['plan', '--online=build', '--', 'start', 'claude', '/srv', '--prompt', 'x']);
  assert.ok(run.ok, run.text);
  await cli(['plan', '--reach', 'db.example.com:5432', '--', 'say', 'The database is back']);
  await go(5);
  assert.equal(w.ran.length, 0);
  w.machines[1].status = 'online';
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.command), ['start']);
  assert.ok(w.ran[0].argv.includes('--machine=m1'), 'it runs on the server it waited for');
  w.up = true;
  await go(1);
  assert.equal(w.ran.at(-1).command, 'say');
  await go(60);
  assert.equal(w.ran.at(-1).command, 'wake');
  assert.match((await cli(['plan', '--online', 'nas', '--', 'wake', 'x'])).text, /Unknown machine[\s\S]*--reach/);
});

test('an agent is done, a server is gone, or nothing happens in time', async () => {
  const { w, cli, go } = make();
  await cli(['plan', '--done', 'shop', '--', 'say', 'Shop is done']);
  await cli(['plan', '--offline', 'here', '--', 'say', 'gone']);
  await cli(['plan', '--reach', 'nas', '--until', '2h', '--', 'say', 'never']);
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
  const { w, cli, go, plans } = make();
  assert.match((await cli(['plan', '--every', '5m', '--', 'wake', 'x'])).text, /15 minutes/);
  assert.match((await cli(['plan', '--every', 'day', '--', 'wake', 'x'])).text, /needs the time/);
  await cli(['plan', '--every', 'weekdays', '--at', '08:00', '--', 'wake', 'mail']);
  w.result = { ok: true, text: '', session: 'local/w1:p1' };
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
  const { w, cli, plans } = make();
  await cli(['plan', '--in', '1h', '--', 'start', 'claude', '/srv', '--machine', 'here']);
  assert.equal(w.asked.length, 0);
  w.yes = false;
  assert.equal((await cli(['plan', '--in', '1h', '--', 'run', '/srv', 'rm x', '--machine', 'here'])).ok, false);
  assert.match(w.asked[0].detail, /rm x/);
  await cli(['plan', '--every', '6h', '--', 'wake', 'x'], 'event');
  assert.equal(w.asked.length, 2, 'repeating work the user did not just ask for');
  assert.equal(plans.items.length, 1);
  w.cache = { expiresAt: T0 + 30 * MIN };
  assert.match((await cli(['plan', '--in', '2h', '--', 'send', 'shop', 'go on'])).text, /cold/);
  assert.match((await cli(['plan', '--in', '1h', '--', 'start', 'claude', '/srv'])).text, /--machine/);
  assert.match((await cli(['plan', '--in', '1h'])).text, /what to run/);
  assert.match((await cli(['plan', '--', 'wake', 'x'])).text, /Say when/);
  assert.throws(() => parseCli(['plan', '--in', '1h', '--', 'plan', '--in', '1h', '--', 'wake', 'x']), /can run/);
  const id = plans.items[0].id;
  assert.match((await cli(['plan'])).text, new RegExp(`^${id} \\| `));
  assert.ok((await cli(['plan', '--cancel', id])).ok);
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
  const o = new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {} }) }, fleet: { setHidden() {} }, tasks: {} });
  o.pump = () => {};
  const said = [];
  o.on('speech.say', (s) => said.push(s.text));
  const plan = (argv) => ({ argv, command: argv[0], what: 'x' });
  await o.runPlan(plan(['say', 'Stand up']));
  assert.deepEqual([said, o.queue.length], [['Stand up'], 0]);
  o.runner.run = async () => ({ ok: true, text: 'Sent.' });
  assert.equal((await o.runPlan(plan(['send', 'shop', 'go']))).ok, true);
  assert.equal(o.queue.length, 0);
  o.runner.run = async () => ({ ok: true, text: 'NOT sent: the prompt cache is cold', sent: false });
  assert.equal((await o.runPlan(plan(['send', 'shop', 'go']))).ok, false);
  await o.runPlan(plan(['wake', 'look at build']));
  assert.match(o.queue[0].parts[0].text, /look at build/);
});

test('a snapshot after the first only has what changed', () => {
  const s = (i, status) => `- local/w${i}:p1 | claude | ${status} | machine here | workspace w${i}`;
  const text = (...lines) => ['Machines: here [local] online', 'Agent sessions (id | agent):', ...lines].join('\n');
  const before = text(s(1, 'idle'), s(2, 'idle'), s(3, 'idle'), s(4, 'idle'), s(5, 'idle')) + '\nWaiting for an answer:\n- local/w4:p1 (x): ok?';
  const out = contextChanges(before, text(s(1, 'idle'), s(2, 'working'), s(3, 'idle'), s(4, 'idle')));
  assert.equal(out, ['Changed since the last snapshot:', 'Agent sessions (id | agent):', s(2, 'working'), 'Closed: local/w5:p1', 'No longer waiting: local/w4:p1'].join('\n'));
  assert.equal(contextChanges('Machines: a', 'Machines: b'), 'Machines: b');
});

test('a chain: each step waits for the agent of the one before', async () => {
  const { plans, w, cli, go } = make();
  const id = (res) => /p_[\w-]+/.exec(res.text)?.[0];
  const a = id(await cli(['plan', '--done', 'shop', '--', 'start', 'claude', '/srv/a', '--machine', 'here', '--prompt', 'build it']));
  const b = id(await cli(['plan', '--after', a, '--', 'send', 'shop', 'test it']));
  const c = await cli(['plan', '--after', b, '--', 'start', 'codex', '/srv/a', '--machine', 'here', '--prompt', 'review it']);
  assert.match(c.text, /after “test it”/);
  for (const [argv, why] of [
    [['--after', 'p_none', '--', 'say', 'x'], /No plan p_none/],
    [['--after', a, '--done', 'shop', '--', 'say', 'x'], /neither/],
  ]) assert.match((await cli(['plan', ...argv])).text, why);
  w.result = { ok: true, text: '', session: 'local/w2:p1' };
  await go(5);
  assert.deepEqual(w.ran.length, 0); // the first agent is still at it
  w.sessions[0].status = 'done';
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.what), ['build it']);
  w.sessions.push({ id: 'local/w2:p1', paneId: 'w2:p1', agent: 'claude', name: 'a', machine: 'here', machineId: 'local', status: 'working' });
  await go(5);
  assert.equal(w.ran.length, 1);
  w.sessions[1].status = 'idle';
  w.result = { ok: true, text: '' }; // a send names no new session: its target counts
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.what), ['build it', 'test it']);
  await go(1);
  assert.deepEqual(w.ran.map((p) => p.what), ['build it', 'test it', 'review it']);
  assert.deepEqual([w.trouble, plans.list()], [[], []]);
});

test('a chain ends with a step that fails, is taken off, or was cut off by a restart', async () => {
  const { plans, w, cli, go } = make();
  const chain = async () => {
    await cli(['plan', '--in', '1m', '--', 'start', 'claude', '/srv/a', '--machine', 'here', '--prompt', 'one']);
    await cli(['plan', '--after', plans.list().at(-1).id, '--', 'start', 'claude', '/srv/a', '--machine', 'here', '--prompt', 'two']);
    await cli(['plan', '--after', plans.list().at(-1).id, '--', 'start', 'claude', '/srv/a', '--machine', 'here', '--prompt', 'three']);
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
