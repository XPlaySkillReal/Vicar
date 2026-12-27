import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { HeadlineStream, SentenceStream, speakable, spokenHeadline, spellOutGerman } from '../src/voice/speech.js';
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

test('turning the microphone off hands the words over to send, an answer to an open question counts at once', async () => {
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  const o = new Orchestrator({ settings: { get: () => ({ language: 'de', orchestrator: {} }) }, fleet: { setHidden() {}, get: () => null, list: () => [], sessions: () => [] }, tasks: {} });
  const said = [];
  const voice = new VoicePipeline({ orchestrator: o, settings: { get: () => ({ voice: { tts: { engine: 'off' } } }) } });
  const say = o.say.bind(o);
  o.say = (text, how) => (said.push([text, how.source]), say(text, how));
  o.runTurn = async () => {};
  const sent = [];
  const client = { send: (m) => sent.push(m) };
  const stop = (finals, partial = '') => {
    voice.listening.set(client, { stream: { finish: async () => {}, close() {} }, finals, partial });
    return voice.stopListening(client, { submit: true });
  };

  await stop(['Starte die Tests'], 'im Shop');
  await stop([]);
  await stop(['Ja']); // nothing is asked: just words
  assert.deepEqual(sent.splice(0), [
    { type: 'stt.final', text: 'Starte die Tests im Shop', draft: true },
    { type: 'stt.final', text: '', draft: false },
    { type: 'stt.final', text: 'Ja', draft: true },
  ]);
  assert.deepEqual(said, []);

  const asked = o.requestConfirm({ title: 'Sitzung schließen' });
  await stop(['Ja, aber erst die Tests']);
  assert.equal(sent.pop().draft, true);
  await stop(['Ja']);
  assert.equal(sent.pop().draft, false);
  assert.equal(await asked, true);
  assert.deepEqual(said, [['Ja', 'voice']]);

  o.held = { id: 'h', text: 'x', attachments: [] };
  assert.equal(o.isAnswer('neue Sitzung'), true);
  assert.equal(o.isAnswer('und die Tests'), false);
});

test('only the headline of an answer is spoken, however it is cut into pieces', () => {
  const answer = '\nThe shop is done. Shall I deploy it?\n\n- 12 tests pass\n- `cart.js` changed.\nMore. ';
  for (const size of [1, 7, answer.length]) {
    const s = new HeadlineStream();
    const out = [];
    for (let i = 0; i < answer.length; i += size) out.push(...s.push(answer.slice(i, i + size)));
    out.push(...s.end());
    assert.equal(out.join(' '), 'The shop is done. Shall I deploy it?', `in pieces of ${size}`);
    assert.deepEqual([...s.push('Next one.\nDetails'), ...s.end()], ['Next one.'], 'each message has its own');
  }
  const long = 'This sentence is part of a wall of text without a line break. ';
  assert.equal(spokenHeadline(long.repeat(10)), long.repeat(3).trim());
  assert.equal(spokenHeadline('x'.repeat(300)).length, 300, 'the first sentence is not cut');
});

test('the voice reads the headline, and a question to you whole even below details', () => {
  const orchestrator = new EventEmitter();
  const voice = new VoicePipeline({ settings: { get: () => ({ voice: { tts: {} } }) }, orchestrator, tts: {}, hub: {} });
  const said = [];
  voice.speak = (t) => said.push(typeof t === 'function' ? t() : t);
  orchestrator.emit('speech.start', { id: 1 });
  for (const delta of ['Two agents ', 'are at work.\n', '\nClaude fixes the shop. ', 'Codex writes tests.']) orchestrator.emit('speech.delta', { id: 1, delta });
  orchestrator.emit('speech.delta', { id: 1, delta: () => '\n\nWhich shop? The old or the new one?' });
  orchestrator.emit('speech.end', { id: 1 });
  assert.deepEqual(said.map((t) => t.trim()), ['Two agents are at work.', 'Which shop? The old or the new one?']);
});
