import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { confirmationAnswer } from '../src/orchestrator/confirm.js';
import { getLanguage, setLanguage, tr, trError } from '../web/js/i18n.js';
import DE from '../web/js/de.js';
import { VoicePipeline } from '../src/voice/pipeline.js';
import { Orchestrator } from '../src/orchestrator/orchestrator.js';

test('only a plain yes approves', () => {
  for (const [language, said] of [
    ['en', 'Yes.'], ['en', 'yes please do it'], ['en', 'Ok, go ahead!'], ['en', 'sure thanks'],
    ['de', 'Ja.'], ['de', 'Ja, mach das!'], ['de', 'ja klar, bitte'], ['de', 'okay, leg los'],
  ]) assert.equal(confirmationAnswer(said, language), 'yes', said);
  for (const [language, said] of [
    ['en', "ok, wait, don't"], ['en', 'sure, but not now'], ['en', 'okay what does that delete?'],
    ['de', 'mach das nicht'], ['de', 'ja, aber erst die Tests laufen lassen'], ['de', 'ja nein'],
  ]) assert.equal(confirmationAnswer(said, language), 'unclear', said);
});

test('a no declines in either language, other talk is neither', () => {
  for (const said of ['No.', 'wait, stop', 'don’t', 'Nein', 'warte mal', 'lieber nicht']) {
    assert.equal(confirmationAnswer(said, 'en'), 'no', said);
    assert.equal(confirmationAnswer(said, 'de'), 'no', said);
  }
  for (const said of ['what are you doing?', 'yesterday it worked', 'nothing', 'jacke']) assert.equal(confirmationAnswer(said, 'en'), null, said);
  // The yes words belong to the mode.
  assert.equal(confirmationAnswer('ja', 'en'), null);
  assert.equal(confirmationAnswer('yes', 'de'), null);
});

test('every translated text has a German entry with the same placeholders', () => {
  const root = new URL('..', import.meta.url).pathname;
  const files = ['src', 'web/js'].flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true }).map((f) => path.join(root, dir, f)));
  const used = new Set();
  for (const file of files.filter((f) => f.endsWith('.js'))) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/\btr\(\s*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/g)) {
      used.add(new Function(`return ${m[1]}`)());
    }
  }
  assert.ok(used.size > 300, `found only ${used.size} texts`);
  assert.deepEqual([...used].filter((k) => !(k in DE)), []);
  const holes = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
  assert.deepEqual(Object.entries(DE).filter(([en, de]) => holes(en) !== holes(de)), []);
});

test('German mode translates; the browser speaks until a German voice is downloaded', () => {
  try {
    setLanguage('de');
    assert.equal(tr('{title}? Say yes or no.', { title: 'X' }), 'X? Sag ja oder nein.');
    const settings = { get: () => ({ language: 'de', voice: { tts: { engine: 'server' } } }) };
    const pipeline = (canSpeak) => new VoicePipeline({ settings, orchestrator: new EventEmitter(), tts: { canSpeak: () => canSpeak } });
    assert.equal(pipeline(false).engine, 'browser');
    assert.equal(pipeline(true).engine, 'server');
  } finally {
    setLanguage('en');
  }
  assert.equal(tr('{title}? Say yes or no.', { title: 'X' }), 'X? Say yes or no.');
});

test('a pending confirmation: yes runs, "ok, but …" does not and reaches the agent', async () => {
  const settings = { get: () => ({ language: 'en', orchestrator: {} }) };
  const orchestrator = new Orchestrator({ settings, fleet: { setHidden() {} }, tasks: {} });
  orchestrator.pump = () => {}; // only the routing is of interest
  const answer = async (said) => {
    const approved = orchestrator.requestConfirm({ title: 'Close x', detail: '' });
    orchestrator.say(said);
    const queued = orchestrator.queue.splice(0).map((q) => q.text);
    return { approved: await approved, queued };
  };
  assert.deepEqual(await answer('yes'), { approved: true, queued: [] });
  assert.deepEqual(await answer('no'), { approved: false, queued: [] });
  assert.deepEqual(await answer("ok, wait, don't"), { approved: false, queued: ["ok, wait, don't"] });
});

test('words dictated for an agent never answer or reach the orchestrator, hands-free or not', async () => {
  const settings = { get: () => ({ language: 'en', orchestrator: {}, voice: { mode: 'handsfree', tts: {} } }) };
  const orchestrator = new Orchestrator({ settings, fleet: { setHidden() {} }, tasks: {} });
  orchestrator.pump = () => {};
  const stream = Object.assign(new EventEmitter(), { finish: async () => {}, close() {}, write() {} });
  const hub = { speaking: false, hasListeners: false, stopSpeaking() {} };
  const pipeline = new VoicePipeline({ settings, orchestrator, kroko: { openStream: async () => stream }, tts: {}, hub });
  const got = [];
  const client = { send: (m) => got.push(m) };
  let approved = null;
  orchestrator.requestConfirm({ title: 'Delete everything', detail: '' }).then((a) => (approved = a));
  await pipeline.startListening(client, { dictate: true });
  stream.emit('final', 'yes');
  await pipeline.stopListening(client);
  pipeline.heard(client, 'yes', { dictate: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(approved, null, 'the open question stays open');
  assert.deepEqual(orchestrator.queue, []);
  assert.deepEqual(got.filter((m) => m.type === 'stt.final'), [{ type: 'stt.final', text: 'yes', draft: true }, { type: 'stt.final', text: 'yes', draft: true }]);
  pipeline.heard(client, 'yes');
  await new Promise((r) => setImmediate(r));
  assert.equal(approved, true, 'spoken to Vicar it still counts');
});

test('a test instance (VICAR_SPEECH_MODELS=off) loads no voice; the browser speaks', () => {
  const settings = { get: () => ({ voice: { tts: { engine: 'server' } } }) };
  let loads = 0;
  const tts = { canSpeak: () => true, load: async () => void loads++ };
  const pipeline = new VoicePipeline({ settings, orchestrator: new EventEmitter(), tts });
  const before = process.env.VICAR_SPEECH_MODELS;
  try {
    process.env.VICAR_SPEECH_MODELS = 'off';
    assert.equal(pipeline.engine, 'browser');
    pipeline.preload();
    assert.equal(loads, 0);
    delete process.env.VICAR_SPEECH_MODELS;
    pipeline.preload();
    assert.equal(loads, 1);
  } finally {
    if (before !== undefined) process.env.VICAR_SPEECH_MODELS = before;
  }
});

test('app in English, voice in German: shown in English, said in German, and "ja" answers', async () => {
  const settings = { get: () => ({ language: 'en', orchestrator: {}, voice: { stt: { language: 'en' }, tts: { engine: 'browser', language: 'de' } } }) };
  const orchestrator = new Orchestrator({ settings, fleet: { setHidden() {} }, tasks: {} });
  orchestrator.pump = () => {};
  const said = [];
  const shown = [];
  new VoicePipeline({ settings, orchestrator, tts: { language: 'de' }, hub: { broadcast: (m) => said.push([m.text, m.lang]) } });
  orchestrator.on('confirm.request', (c) => shown.push(c.title));

  const title = () => tr('Close {label}', { label: 'shop' });
  const asked = orchestrator.requestConfirm({ title: title(), detail: '', spoken: () => ({ title: title(), detail: '' }) });
  assert.deepEqual(shown, ['Close shop']);
  assert.deepEqual(said.splice(0), [[`${DE['Close {label}'].replace('{label}', 'shop')}? Sag ja oder nein.`, 'de-DE']]);
  orchestrator.say('ja');
  assert.equal(await asked, true);

  // What goes wrong in a turn, and Vicar's own words within one.
  const gone = 'The orchestrator agent is still busy after 15 minutes.';
  const own = 'My cache is cold. Send it anyway, or start a new session?';
  orchestrator.buildContent = () => '';
  orchestrator.placeFiles = async () => '';
  orchestrator.brain.ensure = async () => {};
  orchestrator.brain.turn = async ({ emit }) => {
    emit({ type: 'text', delta: tr(own), spoken: () => tr(own) });
    emit({ type: 'break' });
    throw trError(() => tr(gone));
  };
  await orchestrator.runTurn({ kind: 'user', text: 'x' });
  const entry = orchestrator.transcript.at(-1);
  assert.deepEqual([entry.text, entry.error], [own, gone]);
  const all = said.map(([text]) => text).join(' ');
  assert.equal(all, `${DE[own]} ${DE['Something went wrong.']} ${DE[gone].slice(0, -1)}`);
  assert.equal(getLanguage(), 'en', 'the app keeps its language');
});
