// Finding threads: filter, quick switcher, the next one that needs you.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupThreads, matches, needing, nextNeeding, rank, threadFields } from '../web/js/find.js';

test('a thread is found by its title, and by words from different places', () => {
  const fields = threadFields({ title: 'Login broken', agent: 'claude', cwd: '/srv/shop', branch: 'fix', machine: { label: 'server' } });
  for (const q of ['login', 'BROKEN', 'claude server', 'log shop']) assert.ok(matches(q, fields), q);
  assert.equal(matches('login codex', fields), false);
});

test('titles that start with it come first, then words, then the rest', () => {
  const items = ['blog', 'my-login', 'relogin', 'login page'].map((title) => ({ title })).concat({ title: 'other', fields: ['/srv/login'] });
  assert.deepEqual(rank('login', items).map((i) => i.title), ['login page', 'my-login', 'relogin', 'other']);
  assert.equal(rank(' ', items).length, 5);
});

test('the next thread that needs you: questions first, then unread, round and round', () => {
  const t = (id, status, unread = false) => ({ id, status, unread });
  const all = [t('a', 'idle', true), t('b', 'waiting'), t('c', 'working'), t('d', 'idle')];
  assert.deepEqual(needing(all).map((x) => x.id), ['b', 'a']);
  assert.equal(nextNeeding(all, undefined).id, 'b');
  assert.equal(nextNeeding(all, 'b').id, 'a');
  assert.equal(nextNeeding(all, 'a').id, 'b');
  assert.equal(nextNeeding([t('b', 'waiting')], 'b'), null, 'you are there already');
  assert.equal(nextNeeding([t('c', 'working')], 'x'), null);
});

test('the sidebar: what waits first, what is settled last', () => {
  const g = groupThreads([{ id: 1, status: 'idle' }, { id: 2, status: 'waiting', settled: true }, { id: 3, status: 'idle', settled: true }, { id: 4, status: 'working' }]);
  assert.deepEqual(Object.entries(g).map(([k, l]) => [k, l.map((t) => t.id)]), [['waiting', [2]], ['working', [4]], ['recent', [1]], ['settled', [3]]]);
});
