import test from 'node:test';
import assert from 'node:assert/strict';
import { diffText } from '../web/js/diff.js';

const side = (d, op) => d.filter((p) => p.op === 'same' || p.op === op).map((p) => p.text).join('');

test('a diff always gives back both texts', () => {
  const cases = [
    ['', ''],
    ['', 'new\n'],
    ['old', ''],
    ['one\ntwo\nthree\n', 'one\n2\nthree\nfour'],
    ['Fix the bug NOW and never be lazy.', 'Fix the bug and explain the cause.'],
    ['a\n\nb\n', 'b\n\na\n'],
    ['x\n'.repeat(3000), 'y\n'.repeat(3000)], // too big for the table: still right
  ];
  for (const [a, b] of cases) {
    const d = diffText(a, b);
    assert.equal(side(d, 'del'), a);
    assert.equal(side(d, 'add'), b);
  }
});

test('small edits show as words, rewrites as blocks', () => {
  assert.deepEqual(diffText('keep it short please', 'keep it very short please').filter((p) => p.op !== 'same'), [{ op: 'add', text: 'very ' }]);
  assert.deepEqual(diffText('alpha beta gamma', 'one two three').map((p) => p.op), ['del', 'add']);
});
