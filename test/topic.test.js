// What a session is called: a few words on its subject, not "Claude Code".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Topics, isGeneric, sessionLabel, topicFromPrompt, topicFromTitle } from '../src/herdr/topic.js';

const at = { agent: 'claude', cwd: '/home/me/shop' };

test('a few words from the title an agent gives its terminal', () => {
  for (const [title, want] of [
    ['✳ Fix login redirect', 'Fix login redirect'],
    ['Checkout redesign with new payment provider and tests', 'Checkout redesign with new'],
    ['Suchfunktion für die Kundenliste einbauen', 'Suchfunktion für die Kundenliste'],
    ['Warenkorb und Kasse mit der neuen API', 'Warenkorb und Kasse'],
    ['OC | Dark theme', 'Dark theme'],
    ['shop checkout', 'shop checkout'],
    ['Claude Code', null], ['✳ Claude Code', null], ['claude', null], ['shop', null], ['Codex - shop', null],
    ['me@server: ~/shop', null], ['~/shop', null], ['/home/me/shop', null], ['', null], [undefined, null],
  ]) assert.equal(topicFromTitle(title, at), want, String(title));
  assert.ok(topicFromTitle(`Fix ${'x'.repeat(90)}`, at).length <= 44);
});

test('without a title the first prompt says it, without its filler', () => {
  for (const [prompt, want] of [
    ['Kannst du bitte mal die Suche in der Kundenliste schneller machen?', 'Suche Kundenliste schneller'],
    ['please fix the failing tests in ./src/cart and https://example.com/x', 'Fix failing tests'],
    ['<context>\nShop\n</context>\n\n<task>\nAdd a dark theme\n</task>', 'Add dark theme'],
    ['/model opus', null], ['hi', null], ['ja mach das', null],
  ]) assert.equal(topicFromPrompt(prompt, at), want, prompt);
});

test('a given name goes first unless it only repeats the agent or folder', async () => {
  assert.equal(isGeneric('claude-shop-2', at), true);
  assert.equal(isGeneric('fix-login', at), false);
  const reads = [];
  const agent = (pane_id, extra) => ({ pane_id, agent: 'claude', agent_status: 'idle', cwd: at.cwd, ...extra });
  const machine = {
    id: 'local',
    status: 'online',
    promptsFor: () => [],
    call: async (method, p) => (method === 'pane.read' && reads.push(p.pane_id), { read: { text: '› Add a coupon field to the checkout\n\n• Done.\n\n› Now the tests please\n' } }),
    snapshot: {
      agents: [
        agent('p1', { terminal_title_stripped: 'Fix login redirect' }),
        agent('p2', { terminal_title_stripped: 'Fix login redirect', name: 'claude-shop-2' }),
        agent('p3', { terminal_title_stripped: 'Fix login redirect', name: 'payments' }),
        agent('p4', { agent: 'codex', terminal_title_stripped: 'shop' }),
      ],
    },
  };
  let changes = 0;
  const fleet = Object.assign(new EventEmitter(), { list: () => [machine], hidden: () => false, scheduleChange: () => changes++ });
  const topics = new Topics({ fleet });
  const all = () => machine.snapshot.agents.map((a) => topics.of(machine, a));
  assert.deepEqual(all(), ['Fix login redirect', 'Fix login redirect', null, null]);
  fleet.emit('change');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(all(), ['Fix login redirect', 'Fix login redirect', null, 'Add coupon field checkout']);
  assert.deepEqual([reads, changes], [['p4'], 1]); // only the one without a title is read
  // Another conversation in that pane: another topic.
  machine.snapshot.agents[3].agent_session = { kind: 'id', value: 'x' };
  assert.equal(all()[3], null);

  assert.equal(sessionLabel({ agent: 'claude', topic: 'Fix login', name: 'claude-shop' }), 'Claude Code Fix login');
  assert.equal(sessionLabel({ agent: 'claude', topic: null, name: 'payments' }), 'Claude Code payments');
  assert.equal(sessionLabel({ agent: 'claude' }), 'Claude Code');
});
