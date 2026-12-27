import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MAX_SPOKEN, SentenceStream, speakable, spokenLine, spokenQuestion, spellOutGerman } from '../src/voice/speech.js';
import { VoicePipeline } from '../src/voice/pipeline.js';
import { shownAsk, spokenAsk } from '../src/fleet/asks.js';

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

/** A pipeline whose browser voice only notes down what it is given. */
function listen(engine = 'browser', tts = {}) {
  const orchestrator = new EventEmitter();
  const said = [];
  const hub = { hasListeners: true, broadcast: (m) => said.push(m.text), sendAudio() {}, stopSpeaking() {} };
  const voice = new VoicePipeline({ settings: { get: () => ({ voice: { tts: { engine } } }) }, orchestrator, tts, hub });
  const turn = (...deltas) => {
    orchestrator.emit('speech.start', { id: 1 });
    for (const delta of deltas) orchestrator.emit(delta === null ? 'speech.flush' : 'speech.delta', { id: 1, delta });
    orchestrator.emit('speech.end', { id: 1 });
    return said.splice(0);
  };
  return { orchestrator, voice, said, turn };
}

test('one short line is spoken of any text', () => {
  assert.equal(spokenLine('\n\n## Tests pass\n\n- one\n- two'), 'Tests pass');
  assert.equal(spokenLine('```sh\nrm -rf build\n```\nShall I run this?'), 'Shall I run this?');
  assert.equal(spokenLine('```sh\nrm -rf build'), '', 'a code block still open');
  assert.equal(spokenLine('---\n- **First** point\n- second'), 'First point');
  const long = 'This sentence is part of a wall of text without a break. ';
  assert.equal(spokenLine(long.repeat(10)), long.repeat(2).trim());
  for (const text of ['x'.repeat(500), 'word '.repeat(100), `The result: ${'word '.repeat(100)}`]) {
    const line = spokenLine(text);
    assert.ok(line.length <= MAX_SPOKEN && line.length > 100 && line.endsWith('…'), line);
  }
});

test('server voice and browser voice get the same short line', () => {
  const wall = 'word '.repeat(200);
  const synth = [];
  const server = listen('server', { canSpeak: () => true, synth: async (t) => void synth.push(t) });
  const browser = listen();
  for (const { voice, orchestrator } of [server, browser]) {
    voice.speak(wall);
    voice.speak(() => wall);
    orchestrator.emit('speech.say', { text: `Stand up\n${wall}` });
  }
  assert.deepEqual(synth, browser.said);
  assert.deepEqual(synth, [spokenLine(wall), spokenLine(wall), 'Stand up']);
});

test('only the headline of an answer is spoken, however it is cut into pieces', () => {
  const { turn } = listen();
  const answer = '\nThe shop is done. Shall I deploy it?\n\n- 12 tests pass\n- `cart.js` changed.\nMore. ';
  for (const size of [1, 7, answer.length]) {
    const pieces = answer.match(new RegExp(`[^]{1,${size}}`, 'g'));
    assert.deepEqual(turn(...pieces), ['The shop is done. Shall I deploy it?'], `in pieces of ${size}`);
  }
  assert.deepEqual(turn('Only one line'), ['Only one line']);
});

test('a headline is spoken as soon as details follow; remarks on the way are not', () => {
  const { orchestrator, voice, said, turn } = listen();
  assert.deepEqual(turn('I will have a look.', null, ' Now the tests.\n', null, ' All is well.', null), ['All is well.']);
  orchestrator.emit('speech.start', { id: 2 });
  orchestrator.emit('speech.delta', { id: 2, delta: 'Done.\n\nThe' });
  assert.deepEqual(said.splice(0), ['Done.'], 'before the end of the turn');
  orchestrator.emit('speech.end', { id: 2 });
  assert.deepEqual(said, []);
  // Interrupted: not said after all.
  orchestrator.emit('speech.start', { id: 3 });
  orchestrator.emit('speech.delta', { id: 3, delta: 'It is' });
  voice.silence();
  orchestrator.emit('speech.delta', { id: 3, delta: ' done.\n\nDetails' });
  orchestrator.emit('speech.end', { id: 3 });
  assert.deepEqual(said, []);
});

test('a question to you takes the place of what is still written around it', () => {
  const { turn } = listen();
  assert.deepEqual(turn('One moment.', null, () => ' Which shop?', null, ' I asked you which shop.', null), ['Which shop?']);
  assert.equal(spokenQuestion('Which shop?', 'Old or new?'), 'Which shop? Old or new?');
  assert.equal(spokenQuestion('Which shop?', 'x'.repeat(200)), 'Which shop?');
  assert.equal(spokenQuestion(`${'There are two shops on this server. '.repeat(5)}Which one do you mean?`), 'Which one do you mean?');
});

test('a permission is announced, its command is only shown', async () => {
  const approval = { kind: 'approval', title: 'rm -rf build && npm run deploy', always: true };
  assert.equal(spokenAsk('shop', approval), 'shop needs your permission.');
  assert.match(shownAsk('shop', approval), /rm -rf build.*Allow, Always allow or Deny\?/);
  const q = { question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] };
  assert.equal(spokenAsk('shop', { questions: [q] }), 'shop asks: Which color? Red or Blue?');
  assert.equal(spokenAsk('shop', { questions: [q, q] }), 'shop has 2 questions for you.');

  // Whatever the orchestrator writes about it is not read out.
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  const settings = { get: () => ({ language: 'en', orchestrator: {}, voice: { tts: { engine: 'browser' } } }) };
  const o = new Orchestrator({ settings, fleet: { get: () => null, list: () => [], sessions: () => [] }, tasks: {} });
  const said = [];
  new VoicePipeline({ settings, orchestrator: o, tts: {}, hub: { broadcast: (m) => said.push(m.text) } });
  o.buildContent = () => '';
  o.brain.ensure = async () => ({});
  o.brain.turn = async ({ emit }) => emit({ type: 'text', delta: 'The shop wants to run rm -rf build.\n\nDetails' });
  const event = async (...parts) => {
    o.busy = true; // so that they are reported together
    for (const how of parts) o.notify('[Vicar event] x', how);
    o.busy = false;
    await o.pump();
    return said.splice(0);
  };
  const how = { urgent: true, said: () => spokenAsk('shop', approval) };
  assert.deepEqual(await event(how), ['shop needs your permission.']);
  assert.match(o.transcript.at(-1).text, /rm -rf build/, 'it is on the screen');
  assert.deepEqual(await event(how, {}), ['The shop wants to run rm -rf build.'], 'with other news in it, the headline');
});
