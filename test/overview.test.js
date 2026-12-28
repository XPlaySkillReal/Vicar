// What the overviews of Memory and the Souffleur add up, and the map of notes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = tempDir();
const { byDay, linkMap, placeNodes, taskSums } = await import('../web/js/overview-sums.js');
const { Memory } = await import('../src/memory/memory.js');
const { Settings } = await import('../src/config.js');

test('sent tasks: outcomes, ratings and what improved them', () => {
  const rules = [{ id: 'a', title: 'A', applied: true }, { id: 'b', title: 'B', applied: false }];
  const s = taskSums([
    { mode: 'enhanced', ms: 4000, rating: 1, rules, notes: [{ id: 'n', title: 'Shop' }], learned: [{ id: 'g', text: 'short' }] },
    { mode: 'enhanced', ms: 9000, rating: -1, rules },
    { mode: 'kept', ms: 2000, rating: 0, rules },
    { mode: 'quick', ms: 0 },
    { mode: 'command', ms: 0 },
    { mode: 'question', ms: 5000 },
    { mode: 'fallback', ms: 30000 },
  ]);
  assert.deepEqual(s.outcomes, { improved: 2, fine: 1, asis: 2, asked: 1, failed: 1 });
  assert.deepEqual([s.up, s.down, s.median], [1, 1, 4000]);
  assert.deepEqual(s.rules, [{ id: 'a', title: 'A', n: 2 }]);
  assert.equal(s.notes.get('n').n, 1);
  assert.equal(s.learned.get('g').n, 1);
  assert.equal(taskSums([]).median, null);
});

test('entries stand under their day', () => {
  const at = (d, h) => new Date(2030, 0, d, h).getTime();
  assert.deepEqual(byDay([{ ts: at(2, 9) }, { ts: at(2, 1) }, { ts: at(1, 23) }]).map((d) => [d.day, d.items.length]), [['2030-01-02', 2], ['2030-01-01', 1]]);
});

test('the map has linked notes once, links to missing ones too, and counts the rest', () => {
  const page = (title, ...links) => ({ title, links });
  const map = linkMap([page('Backup', 'network', 'Restore', 'Backup'), page('Network', 'Backup'), page('Alone'), page('Self', 'Self')]);
  assert.deepEqual(map.nodes.map((n) => [n.title, n.degree, n.missing]), [['Backup', 2, false], ['Network', 1, false], ['Restore', 1, true]]);
  assert.equal(map.edges.length, 2);
  assert.equal(map.alone, 2);
  const few = linkMap([page('Backup', 'Network', 'Restore')], 2);
  assert.deepEqual([few.nodes.length, few.edges.length, few.more], [2, 1, 1]);
  assert.deepEqual(linkMap([]), { nodes: [], edges: [], alone: 0, more: 0 });
});

test('every node of the map is inside and keeps its place; labels do not cover each other', () => {
  const pages = Array.from({ length: 20 }, (_, i) => ({ title: `Note ${i}`, links: i ? [`Note ${Math.floor(i / 3)}`] : [] }));
  const map = linkMap(pages);
  const at = placeNodes(map, 900, 440);
  assert.deepEqual(at, placeNodes(map, 900, 440));
  for (const p of at) assert.ok(p.x >= 30 && p.x <= 870 && p.y >= 10 && p.y <= 420, JSON.stringify(p));
  at.forEach((p, i) => at.slice(i + 1).forEach((q) => assert.ok(Math.abs(p.x - q.x) >= 59 || Math.abs(p.y - q.y) >= 39, JSON.stringify([p, q]))));
  for (const n of [1, 2]) assert.ok(placeNodes({ nodes: map.nodes.slice(0, n), edges: [] }, 300, 220).every((p) => p.x > 0 && p.x < 300 && p.y > 0 && p.y < 220));
});

test('memory tells when it changed and by whom, without the text', () => {
  const memory = new Memory({ settings: new Settings() });
  memory.add({ kind: 'preference', text: 'Keep answers short.', actor: 'user' });
  memory.ledger({ ts: Date.now() - 90 * 86_400_000, actor: 'live', op: 'add', itemId: 'm_old' });
  const { activity } = memory.publicState();
  assert.equal(activity.length, 1);
  assert.deepEqual(Object.keys(activity[0]), ['ts', 'actor']);
  assert.equal(activity[0].actor, 'user');
});
