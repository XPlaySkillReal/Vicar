import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrollbackAbove } from '../src/hub.js';
import { keyRuns } from '../src/app.js';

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
