import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrollbackAbove } from '../src/hub.js';
import { keyRuns } from '../src/app.js';
import { Machine } from '../src/herdr/machine.js';

test('the scrollback above the screen, found by the screen’s first lines', () => {
  const screen = ['', 'B1', 'B2', 'B3'].join('\n');
  assert.equal(scrollbackAbove(['a', 'b', '', 'B1', 'B2', 'B3', ''].join('\n'), screen), 'a\nb');
  // An agent redrew and the line count is off by one: still no line twice.
  assert.equal(scrollbackAbove(['a', 'b', 'c', '', 'B1', 'B2', 'B3'].join('\n'), screen), 'a\nb\nc');
  assert.equal(scrollbackAbove(screen, screen), '');
  assert.equal(scrollbackAbove('', screen), '');
});

test('keys herdr has no name for go in as escape sequences, in order', () => {
  assert.deepEqual(keyRuns(['up', 'pageup', 'pageup', 'enter']), [{ keys: ['up'] }, { raw: '\x1b[5~' }, { raw: '\x1b[5~' }, { keys: ['enter'] }]);
  assert.deepEqual(keyRuns(['ctrl+end']), [{ raw: '\x1b[1;5F' }]);
});

test('prompts sent to an agent are kept per pane, the last ones only, for the chat view', async () => {
  const m = new Machine({ id: 'm1', label: 'test', kind: 'local' });
  m.transport = { open: () => Promise.reject(Object.assign(new Error('closed'), { code: 'ECONNREFUSED' })) };
  await m.call('agent.prompt', { target: 'w1:p1', text: 'first' }).catch(() => {});
  m.notePrompt('w1:p1', 'first');
  for (let i = 0; i < 40; i++) m.notePrompt('w1:p2', `prompt ${i}`);
  assert.deepEqual(m.promptsFor('w1:p1'), ['first'], 'noted before sending, and not twice in a row');
  assert.equal(m.promptsFor('w1:p2').length, 30);
  assert.equal(m.promptsFor('w1:p2').at(-1), 'prompt 39');
  assert.deepEqual(m.promptsFor('w1:p9'), []);
});
