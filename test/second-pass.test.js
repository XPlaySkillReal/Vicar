// Speech recognition's second pass, names it does not know, and the microphone's resampler.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = path.join(tempDir(), 'data');
const { KrokoService } = await import('../src/voice/kroko.js');
const { ParakeetService, parakeetDir, worthSecondPass, PARAKEET_FILES } = await import('../src/voice/parakeet.js');
const { fixNames } = await import('../src/voice/speech.js');

const settings = (stt = {}) => ({ get: () => ({ voice: { unloadAfterMinutes: 0, stt: { engine: 'kroko', language: 'de', model: 'fast', krokoUrl: '', secondPass: true, ...stt } } }) });
const audio = new Float32Array(16000);

/** A stream of a recognizer whose child process is played by the test. */
async function open(transcribe) {
  const kroko = new KrokoService({ settings: settings(), secondPass: { active: true, warm() {}, transcribe } });
  const asked = [];
  kroko.ensure = async () => {};
  kroko.child = { connected: true, send: (m) => asked.push(m) };
  const stream = await kroko.openStream();
  const got = [];
  stream.on('partial', (t) => got.push(['partial', t]));
  stream.on('final', (t) => got.push(['final', t]));
  stream.on('end', () => got.push(['end']));
  return { kroko, stream, got, asked, id: asked[0].id };
}

test('a finished stretch is written again, in the order spoken, and stays in view meanwhile', async () => {
  const waiting = [];
  const { kroko, stream, got, asked, id } = await open(() => new Promise((resolve) => waiting.push(resolve)));
  assert.equal(asked[0].keepAudio, true);
  kroko.route({ type: 'final', id, text: 'frag kodex nach dem bild', audio });
  kroko.route({ type: 'partial', id, text: 'und dann' });
  const done = stream.finish();
  kroko.route({ type: 'final', id, text: 'und dann ja', audio, last: true }); // too short for a second pass
  waiting[0]('Frag Codex nach dem Build.');
  await done;
  assert.equal(waiting.length, 1);
  assert.ok(got.some(([type, text]) => type === 'partial' && text === 'frag kodex nach dem bild und dann'));
  assert.deepEqual(got.filter(([type]) => type !== 'partial'), [['final', 'Frag Codex nach dem Build.'], ['final', 'und dann ja'], ['end']]);
});

test('without an answer from the second pass the first text counts; after a cancel nothing does', async () => {
  const text = 'das sind genug wörter';
  const failed = await open(async () => Promise.reject(new Error('no memory')));
  const done = failed.stream.finish();
  failed.kroko.route({ type: 'final', id: failed.id, text, audio, last: true });
  await done;
  assert.deepEqual(failed.got.at(-2), ['final', text]);

  const closed = await open(async () => 'Zu spät.');
  closed.kroko.route({ type: 'final', id: closed.id, text, audio });
  closed.stream.close();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(!closed.got.some(([type]) => type === 'final'));
});

test('short answers stay as they were heard', () => {
  for (const t of ['Ja', 'Neue Sitzung', 'Ja, mach das', '', '– – – –']) assert.equal(worthSecondPass(t), false, t);
  assert.equal(worthSecondPass('Ja, mach das bitte'), true);
});

test('the second pass: for its languages, and only with enough free memory', async () => {
  fs.mkdirSync(parakeetDir(), { recursive: true });
  for (const [name] of Object.values(PARAKEET_FILES)) fs.writeFileSync(path.join(parakeetDir(), name), '');
  assert.equal(new ParakeetService({ settings: settings() }).active, true);
  for (const stt of [{ language: 'tr' }, { secondPass: false }, { engine: 'browser' }, { krokoUrl: 'wss://example.com' }]) {
    assert.equal(new ParakeetService({ settings: settings(stt) }).active, false, JSON.stringify(stt));
  }
  const small = new ParakeetService({ settings: settings(), freeMemory: () => 5e8 });
  await assert.rejects(small.transcribe(audio), /memory/);
  assert.match(small.status().error, /memory/);
  small.remove();
  assert.equal(small.active, false);
});

test('names of Vicar and its agents are written the way they are', () => {
  assert.equal(fixNames('Start in Vika einen Thread mit Cloud Code und Open Code.'), 'Start in Vicar einen Thread mit Claude Code und OpenCode.');
  assert.equal(fixNames('Der Cloud-Speicher ist voll, open source.'), 'Der Cloud-Speicher ist voll, open source.');
});

test('the microphone at 16 kHz: speech passes, what would fold back into it does not', () => {
  const source = fs.readFileSync(new URL('../web/js/mic-worklet.js', import.meta.url), 'utf8');
  const level = (rate, hz) => {
    let Mic;
    const out = [];
    vm.runInNewContext(source, {
      sampleRate: rate,
      AudioWorkletProcessor: class {
        port = { postMessage: (m) => out.push(...m.samples) };
      },
      registerProcessor: (_name, cls) => (Mic = cls),
    });
    const mic = new Mic({});
    for (let at = 0; at < rate; at += 128) mic.process([[Float32Array.from({ length: 128 }, (_, i) => Math.sin((2 * Math.PI * hz * (at + i)) / rate))]]);
    assert.ok(Math.abs(out.length - 16000) <= 1600, `${rate} Hz: ${out.length} samples a second`);
    const x = out.slice(1600, 14400);
    return Math.sqrt(x.reduce((n, v) => n + v * v, 0) / x.length) * Math.SQRT2;
  };
  for (const rate of [44100, 48000]) {
    for (const hz of [200, 3000, 6000]) assert.ok(Math.abs(level(rate, hz) - 1) < 0.03, `${hz} Hz at ${rate}: ${level(rate, hz)}`);
    for (const hz of [10000, 15000]) assert.ok(level(rate, hz) < 0.02, `${hz} Hz at ${rate}: ${level(rate, hz)}`);
  }
  assert.ok(Math.abs(level(16000, 1000) - 1) < 0.03);
});
