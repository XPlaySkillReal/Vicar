import test from 'node:test';
import assert from 'node:assert/strict';
import { stepsLine } from '../web/js/steps.js';

const step = (name, state = 'ok') => ({ name, state });
const line = (...tools) => stepsLine(tools, (t) => t.name);

test('the steps of a reply in one line: what changed something, not what only looked', () => {
  assert.equal(line(step('list_sessions'), step('read_session'), step('send_prompt')), 'send_prompt');
  assert.equal(line(step('read_session')), 'read_session');
  assert.equal(line(step('list_sessions'), step('read_session')), 'Looked around (2 steps)');
  assert.equal(line(step('send_prompt'), step('send_prompt'), step('start_agent')), 'send_prompt · start_agent');
  assert.equal(line(step('send_prompt'), step('start_agent'), step('remember'), step('close_session')), 'send_prompt · start_agent · +2');
});

test('the step under way goes first, then what failed', () => {
  assert.equal(line(step('send_prompt', 'error'), step('read_session', 'running')), 'read_session');
  assert.equal(line(step('send_prompt', 'error'), step('start_agent')), 'send_prompt');
});
