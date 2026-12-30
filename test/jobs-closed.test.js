// What Ultra remembers of a thread after its job has left the list.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir('vicar-jobs-');
process.env.VICAR_DATA_DIR = dir;
const { Jobs } = await import('../src/orchestrator/jobs.js');

const make = (jobs, thread) => jobs.create({ goal: 'x', criteria: ['x'], machineId: 'local', cwd: '/p', source: 'thread', items: [{ prompt: 'x', thread, state: 'gave_up' }] });

test('a thread stays dealt with when newer jobs push its job off the list, and after a restart', () => {
  const file = path.join(dir, 'jobs.json');
  const jobs = new Jobs(file);
  const first = make(jobs, 'local/t0');
  jobs.end(first, 'stopped');
  first.updatedAt = 1;
  for (let i = 1; i <= 60; i++) jobs.end(make(jobs, `local/t${i}`), 'done');
  assert.equal(jobs.get(first.id), null);
  assert.deepEqual(new Jobs(file).closed['local/t0'], { at: first.endedAt, stopped: true });
});

test('jobs that were over before this was noted count, too', () => {
  const file = path.join(dir, 'old.json');
  const item = { id: 'i1', thread: 'local/b', threads: ['local/a', 'local/b'], left: { 'local/a': 5 } };
  fs.writeFileSync(file, JSON.stringify({ jobs: [{ id: 'j_1', source: 'thread', over: 'stopped', endedAt: 9, updatedAt: 9, needs: [], items: [item] }] }));
  const jobs = new Jobs(file);
  jobs.dismiss('j_1');
  assert.deepEqual(new Jobs(file).closed, { 'local/a': { at: 5, stopped: true }, 'local/b': { at: 9, stopped: true } });
});

test('a thread that was stopped counts as done only when its part passed and the job was carried through', () => {
  const file = path.join(dir, 'done.json');
  const jobs = new Jobs(file);
  const end = (thread, state, over) => {
    const job = make(jobs, `${thread}-new`);
    Object.assign(job.items[0], { state, threads: [thread, `${thread}-new`] });
    jobs.end(job, over);
  };
  end('local/a', 'passed', 'done');
  end('local/b', 'stopped', 'done'); // left out
  end('local/c', 'passed', 'stopped');
  const { closed } = new Jobs(file);
  assert.deepEqual(['a', 'b', 'c'].map((x) => Boolean(closed[`local/${x}`].done)), [true, false, false]);
});
