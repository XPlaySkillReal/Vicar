// Finding sessions: filter, quick switcher, the next one that needs you.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matches, needing, nextNeeding, rank, sessionFields } from '../web/js/find.js';

test('a session is found by its topic, and by words from different places', () => {
  const fields = sessionFields({ topic: 'Login broken', name: 'api', agent: 'claude', cwd: '/srv/shop' }, { label: 'shop' }, { label: 'server' });
  for (const q of ['login', 'BROKEN', 'claude server', 'log shop']) assert.ok(matches(q, fields), q);
  assert.equal(matches('login codex', fields), false);
});

test('titles that start with it come first, then words, then the rest', () => {
  const items = ['blog', 'my-login', 'relogin', 'login page'].map((title) => ({ title })).concat({ title: 'other', fields: ['/srv/login'] });
  assert.deepEqual(rank('login', items).map((i) => i.title), ['login page', 'my-login', 'relogin', 'other']);
  assert.equal(rank(' ', items).length, 5);
});

test('the next session that needs you: questions first, then unread, round and round', () => {
  const s = (id, status, unread = false, over = {}) => ({ id, status, unread, agent: 'claude', ...over });
  const all = [s('a', 'idle', true), s('b', 'blocked'), s('c', 'working'), s('o', 'blocked', false, { orchestrator: true }), s('sh', 'idle', true, { agent: null })];
  assert.deepEqual(needing(all).map((x) => x.id), ['b', 'a']);
  assert.equal(nextNeeding(all, undefined).id, 'b');
  assert.equal(nextNeeding(all, 'b').id, 'a');
  assert.equal(nextNeeding(all, 'a').id, 'b');
  assert.equal(nextNeeding([s('b', 'blocked')], 'b'), null, 'you are there already');
  assert.equal(nextNeeding([s('c', 'working')], 'x'), null);
});
