import test from 'node:test';
import assert from 'node:assert/strict';
import { stepsLine } from '../web/js/steps.js';

const step = (name, state = 'ok') => ({ name, state });
const line = (...tools) => stepsLine(tools, (t) => t.name);

test('the steps of a reply in one line: what changed something, not what only looked', () => {
  assert.equal(line(step('list_threads'), step('read_thread'), step('send_message')), 'send_message');
  assert.equal(line(step('read_thread')), 'read_thread');
  assert.equal(line(step('list_threads'), step('read_thread')), 'Looked around (2 steps)');
  assert.equal(line(step('send_message'), step('send_message'), step('start_thread')), 'send_message · start_thread');
  assert.equal(line(step('send_message'), step('start_thread'), step('remember'), step('delete_thread')), 'send_message · start_thread · +2');
});

test('the step under way goes first, then what failed', () => {
  assert.equal(line(step('send_message', 'error'), step('read_thread', 'running')), 'read_thread');
  assert.equal(line(step('send_message', 'error'), step('start_thread')), 'send_message');
});
