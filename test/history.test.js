// What is kept for good: tasks with their whole text and answer, the conversation, and the audit.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_LOG_LEVEL = 'error';
const { History, perDay } = await import('../src/orchestrator/history.js');
const { taskOutcome } = await import('../web/js/outcomes.js');
const { Tasks } = await import('../src/orchestrator/tasks.js');
const { Audit } = await import('../src/orchestrator/audit.js');

test('a task is kept whole, also over a restart, and found by its words', () => {
  const at = path.join(dir, 'h');
  const history = new History(at);
  const tasks = new Tasks(path.join(dir, 'tasks.json'), { history, where: () => ({ cwd: '/srv/shop', machine: 'box' }) });
  const long = `Fix the cart ${'x'.repeat(900)} END`;
  const t = tasks.create({ sessionId: 'local/t_s1', sessionLabel: 'claude', text: long });
  tasks.onStatus([t.id], 'working');
  // Vicar restarts while it works.
  const later = new History(at);
  const again = new Tasks(path.join(dir, 'tasks.json'), { history: later });
  again.ended([t.id], 'done', `All green ${'y'.repeat(3000)} OK`);
  const [found] = new History(at).find({ query: 'SHOP green' }).items;
  assert.deepEqual([found.id, found.state, found.text, found.cwd, found.result.endsWith(' OK')], [t.id, 'done', long, '/srv/shop', true]);
  assert.equal(again.items[0].text.length < 500, true);
  assert.equal(later.find({ query: 'shop purple' }).items.length, 0);
  const u = again.create({ sessionId: 'local/t_s2', sessionLabel: 'codex', text: 'never sent' });
  again.drop(u.id);
  assert.equal(later.find({ query: 'never' }).items.length, 0);
});

test('newest first, by month, page by page; secrets and cut-off lines are left out', () => {
  const at = path.join(dir, 'p');
  const h = new History(at);
  const day = (d) => Date.parse(`${d}T12:00:00Z`);
  for (const d of ['2026-01-05', '2026-01-20', '2026-02-03', '2026-03-01']) h.said({ id: d, role: 'user', ts: day(d), text: `on ${d}` });
  fs.appendFileSync(path.join(at, '2026-03.jsonl'), '{"id":"cut');
  h.said({ id: 'after', role: 'user', ts: day('2026-03-02'), text: 'after the crash' });
  h.said({ id: 's', role: 'user', ts: day('2026-03-03'), text: 'use password=hunter2hunter2 and -----BEGIN OPENSSH PRIVATE KEY-----' });
  assert.deepEqual(fs.readdirSync(at).sort(), ['2026-01.jsonl', '2026-02.jsonl', '2026-03.jsonl']);
  const one = h.find({ limit: 3 });
  assert.deepEqual([one.items.map((e) => e.id), one.more], [['s', 'after', '2026-03-01'], true]);
  assert.match(one.items[0].text, /left out/);
  const two = h.find({ limit: 3, before: one.items.at(-1).at });
  assert.deepEqual([two.items.map((e) => e.id), two.more], [['2026-02-03', '2026-01-20', '2026-01-05'], false]);
  assert.deepEqual(h.find({ since: day('2026-02-01'), before: day('2026-02-28') }).items.map((e) => e.id), ['2026-02-03']);
  h.clear();
  assert.equal(h.find().items.length, 0);
});

test('the audit is read back newest first, over both files, by outcome', () => {
  const file = path.join(dir, 'audit.jsonl');
  const a = new Audit(file);
  a.note({ turn: 'user', tool: 'old', input: {}, outcome: 'ok' });
  fs.renameSync(file, `${file}.1`);
  a.note({ turn: 'user', tool: 'run_command', input: { command: 'make' }, outcome: 'ok', confirmed: 'yes' });
  a.note({ turn: 'event', tool: 'delete_thread', input: {}, outcome: 'declined' });
  assert.deepEqual(a.find().items.map((r) => r.tool), ['delete_thread', 'run_command', 'old']);
  assert.deepEqual(a.find({ outcome: 'asked' }).items.map((r) => r.tool), ['delete_thread', 'run_command']);
  assert.deepEqual(a.find({ query: 'MAKE' }).items.map((r) => r.tool), ['run_command']);
  assert.equal(a.find({ since: Date.now() + 1000 }).items.length, 0);
  assert.deepEqual([a.find({ limit: 1 }).items.length, a.find({ limit: 1 }).more], [1, true]);
  assert.deepEqual(new Audit(null).find(), { items: [], more: false });
});

test('tasks by how they came out, and how many a day where the user is', () => {
  const at = path.join(dir, 'd');
  fs.mkdirSync(at);
  const row = (id, time, state, min) => ({ id, type: 'task', at: Date.parse(time), state, text: id, ...(min ? { endedAt: Date.parse(time) + min * 60_000 } : {}) });
  const rows = [row('a', '2026-03-01T12:00:00Z', 'done', 5), row('b', '2026-03-01T23:30:00Z', 'failed', 2), row('c', '2026-03-02T10:00:00Z', 'closed', 1), row('d', '2026-03-02T11:00:00Z', 'sent')];
  fs.writeFileSync(path.join(at, '2026-03.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const h = new History(at);
  const ids = (o) => h.find(o).items.map((r) => r.id);
  assert.deepEqual([ids({ outcome: 'stopped' }), ids({ outcome: 'open' }), ids({ outcome: 'failed' })], [['c'], ['d'], ['b']]);
  const { items } = h.find({ limit: Infinity });
  const day = (d, over) => ({ day: d, ms: 0, done: 0, open: 0, stopped: 0, failed: 0, ...over });
  assert.deepEqual(perDay(items, 'Europe/Berlin', taskOutcome), [day('2026-03-01', { done: 1, ms: 300_000 }), day('2026-03-02', { failed: 1, stopped: 1, open: 1, ms: 180_000 })]);
  assert.equal(perDay(items, 'UTC', taskOutcome)[0].failed, 1);
  assert.equal(perDay(items, 'No/Where', taskOutcome).length > 0, true);
});
