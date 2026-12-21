import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SentenceStream, speakable, spellOutGerman } from '../src/voice/speech.js';
import { VoicePipeline } from '../src/voice/pipeline.js';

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

test('microphone audio is taken at any byte offset', () => {
  const voice = new VoicePipeline({ orchestrator: new EventEmitter() });
  const got = [];
  const client = {};
  voice.listening.set(client, { stream: { write: (samples) => got.push([...samples]) } });
  // WebSocket payloads are slices of a larger read buffer.
  const bytes = Buffer.from(new Float32Array([0.5, -0.25]).buffer);
  const packet = Buffer.concat([Buffer.alloc(3), bytes]);
  voice.feed(client, packet.subarray(3));
  assert.deepEqual(got, [[0.5, -0.25]]);
});

test('the spoken language: its own setting, else the reply language, else the app', async () => {
  const { spokenLanguage } = await import('../src/voice/tts.js');
  const s = (tts, orchestrator, language) => ({ language, orchestrator: { language: orchestrator }, voice: { tts: { language: tts } } });
  assert.equal(spokenLanguage(s('de', 'English', 'en')), 'de', 'German answers with the app in English');
  assert.equal(spokenLanguage(s('', 'German', 'en')), 'de');
  assert.equal(spokenLanguage(s('', 'Deutsch, bitte kurz', 'en')), 'de');
  assert.equal(spokenLanguage(s('', 'English', 'de')), 'en');
  assert.equal(spokenLanguage(s('', 'French', 'de')), 'de');
  assert.equal(spokenLanguage(s(undefined, undefined, undefined)), 'en');
});

test('German: abbreviations, versions and file names are read out as words', () => {
  assert.equal(spellOutGerman('Das betrifft z. B. app.js und ggf. Version 2.1.'), 'Das betrifft zum Beispiel app Punkt J S und gegebenenfalls Version 2 Punkt 1.');
  assert.equal(spellOutGerman('1.000 Zeilen um 14:30 Uhr, 3,5 Stunden. fertig.'), '1.000 Zeilen um 14:30 Uhr, 3,5 Stunden. fertig.');
});
