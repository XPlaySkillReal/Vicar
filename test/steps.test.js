import test from 'node:test';
import assert from 'node:assert/strict';
import { stepsLine } from '../web/js/steps.js';

const step = (name, state = 'ok') => ({ name, state });
const line = (...tools) => stepsLine(tools, (t) => t.name);

test('the steps of a reply in one line: what changed something, not what only looked', () => {
  assert.equal(line(step('look'), step('recall'), step('work')), 'work');
  assert.equal(line(step('look')), 'look');
  assert.equal(line(step('look'), step('list_tasks')), 'Looked around (2 steps)');
  assert.equal(line(step('work'), step('work'), step('answer')), 'work · answer');
  assert.equal(line(step('work'), step('answer'), step('remember'), step('thread')), 'work · answer · +2');
});

test('the step under way goes first, then what failed', () => {
  assert.equal(line(step('work', 'error'), step('look', 'running')), 'look');
  assert.equal(line(step('work', 'error'), step('answer')), 'work');
});
