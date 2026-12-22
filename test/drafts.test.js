import { test } from 'node:test';
import assert from 'node:assert/strict';

const stored = new Map();
globalThis.sessionStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: (k) => stored.delete(k) };
const { draftFiles, draftText, dropDraft, keepText, pruneDrafts } = await import('../web/js/drafts.js');

const tree = (status, ...ids) => [{ id: 'm1', status, workspaces: [{ panes: ids.map((id) => ({ id })) }] }];

test('a draft belongs to one session, survives a reload, and is gone once empty', () => {
  keepText('m1/p1', 'half a sentence');
  keepText('orchestrator', 'hello');
  assert.equal(draftText('m1/p1'), 'half a sentence');
  assert.equal(draftText('m1/p2'), '');
  stored.set('vicar.draft.m1/p3', 'from before the reload');
  assert.equal(draftText('m1/p3'), 'from before the reload');
  keepText('m1/p1', '');
  assert.equal(draftText('m1/p1'), '');
  assert.ok(!stored.has('vicar.draft.m1/p1'));
});

test('files stay attached per session until it is gone', () => {
  const box = draftFiles('m1/p1');
  box.items.push({ id: 'f1', name: 'shot.png' });
  assert.equal(draftFiles('m1/p1'), box);
  assert.deepEqual(draftFiles('m1/p2').items, []);
  dropDraft('m1/p1');
  assert.deepEqual(draftFiles('m1/p1').items, []);
});

test('closed sessions lose their draft; a machine that is away and the orchestrator keep theirs', () => {
  keepText('m1/p1', 'one');
  keepText('m1/p2', 'two');
  pruneDrafts(tree('offline'));
  assert.equal(draftText('m1/p1'), 'one');
  pruneDrafts(tree('online', 'm1/p2'));
  assert.equal(draftText('m1/p1'), '');
  assert.equal(draftText('m1/p2'), 'two');
  assert.equal(draftText('orchestrator'), 'hello');
});

test('storage that is blocked or full does not break typing', () => {
  const real = globalThis.sessionStorage;
  globalThis.sessionStorage = { ...real, setItem: () => { throw new Error('full'); } };
  keepText('m1/p2', 'more');
  assert.equal(draftText('m1/p2'), 'more');
  globalThis.sessionStorage = real;
});
