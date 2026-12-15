import test from 'node:test';
import assert from 'node:assert/strict';
import { SentenceStream, speakable } from '../src/voice/speech.js';

test('sentences are emitted as soon as they are complete', () => {
  const s = new SentenceStream();
  assert.deepEqual(s.push('The build agent finished. '), ['The build agent finished.']);
  assert.deepEqual(s.push('It fixed three tests, e.g. the '), []);
  assert.deepEqual(s.push('login test! Next'), ['It fixed three tests, e.g. the login test!']);
  assert.deepEqual(s.flush(), ['Next']);
});

test('short fragments stay with the next sentence', () => {
  const s = new SentenceStream();
  assert.deepEqual(s.push('OK. Sending it to Claude now. '), ['OK. Sending it to Claude now.']);
});

test('speakable text drops markdown, links and ids', () => {
  assert.equal(speakable('**Done.** See https://example.com/x for `npm test`'), 'Done. See a link for npm test');
  assert.equal(speakable('Session m_abc/w1:p2 is idle'), 'Session is idle');
  assert.equal(speakable('Edited /home/me/projects/shop/src/app.ts'), 'Edited app.ts');
});
