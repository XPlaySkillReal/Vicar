// The German voice: numbers in words, another speed, and Pocket TTS's program (played by a script here).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = path.join(tempDir(), 'data');
const { spellOutGermanNumbers } = await import('../src/voice/german-numbers.js');
const { Stretcher, concat } = await import('../src/voice/stretch.js');
const { POCKET_FILES, pocketAvailable, pocketDir } = await import('../src/voice/pocket.js');
const { TtsService } = await import('../src/voice/tts.js');
const { VoicePipeline } = await import('../src/voice/pipeline.js');

test('numbers are written the way they are said', () => {
  for (const [text, said] of [
    ['3 Aufgaben, 1 Datei und 1 Test', 'drei Aufgaben, eine Datei und ein Test'],
    ['1998 und 2026', 'neunzehnhundertachtundneunzig und zweitausendsechsundzwanzig'],
    ['1.250 Dateien', 'eintausendzweihundertfünfzig Dateien'],
    ['12,50 € und 1,5 GB', 'zwölf Euro fünfzig und eins Komma fünf GB'],
    ['um 18:30 Uhr, um 9:00', 'um achtzehn Uhr dreißig, um neun Uhr'],
    ['am 27.12.2026, 1. Juni', 'am siebenundzwanzigsten Dezember zweitausendsechsundzwanzig, erster Juni'],
    ['45% von 3/5, 3-5 Minuten', 'fünfundvierzig Prozent von drei von fünf, drei bis fünf Minuten'],
    ['Version 2 Punkt 1 Punkt 10', 'Version zwei Punkt eins Punkt zehn'],
    ['-4 Grad, 2x, w1, 007', 'minus vier Grad, zweimal, w eins, null null sieben'],
    ['2000000 Zeilen in 101 Dateien', 'zwei Millionen Zeilen in einhunderteins Dateien'],
    ['Ohne Zahl bleibt alles.', 'Ohne Zahl bleibt alles.'],
  ]) assert.equal(spellOutGermanNumbers(text), said);
});

test('another speed changes the length, not the pitch, however the sound is cut up', () => {
  const rate = 24000;
  const tone = Int16Array.from({ length: rate * 2 }, (_, i) => 8000 * Math.sin((2 * Math.PI * 200 * i) / rate));
  for (const speed of [0.8, 1, 1.05, 1.4]) {
    const s = new Stretcher(speed, rate);
    const parts = [];
    for (let at = 0; at < tone.length; at += 1777) parts.push(s.push(tone.slice(at, at + 1777)));
    const out = concat([...parts, s.push(new Int16Array(0), true)]);
    assert.ok(Math.abs(out.length / (tone.length / speed) - 1) < 0.03, `${speed}: ${out.length}`);
    let ups = 0;
    for (let i = 1; i < out.length; i++) if (out[i - 1] < 0 && out[i] >= 0) ups++;
    assert.ok(Math.abs(ups / (out.length / rate) - 200) < 6, `${speed}: ${ups / (out.length / rate)} Hz`);
  }
});

const PROGRAM = `#!${process.execPath}
const http = require('node:http');
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
http.createServer(async (req, res) => {
  if (req.url === '/health') return res.end('{}');
  let body = '';
  for await (const d of req) body += d;
  const text = new URLSearchParams(body).get('text');
  if (text.includes('kaputt')) return res.writeHead(500).end();
  require('node:fs').appendFileSync(__dirname + '/asked', arg('--default-voice').split('/').pop() + ' ' + text + '\\n');
  res.write(Buffer.alloc(44));
  for (let i = 0; i < 40; i++) { // four seconds, in odd pieces
    res.write(Buffer.alloc(4801, 1));
    await new Promise((r) => setTimeout(r, 5));
  }
  res.end();
}).listen(Number(arg('--port')), arg('--host'));
`;

test('Pocket TTS: sound in pieces while it is made, a new voice, an error, and an end when nobody listens', { skip: process.platform === 'win32' || !pocketAvailable() }, async () => {
  fs.mkdirSync(pocketDir(), { recursive: true });
  for (const [name] of Object.values(POCKET_FILES)) fs.writeFileSync(path.join(pocketDir(), name), '');
  fs.writeFileSync(path.join(pocketDir(), 'pocket-tts-3.3.0'), PROGRAM, { mode: 0o700 });
  const tts = { engine: 'server', language: 'de', voiceDe: 'juergen', speed: 1 };
  const settings = { get: () => ({ voice: { unloadAfterMinutes: 0, tts } }) };
  const service = new TtsService({ settings });
  const sent = [];
  const hub = { hasListeners: true, sendAudio: (pcm, rate) => sent.push([pcm.length, rate]), stopSpeaking() {}, broadcast: (m) => sent.push(m) };
  const voice = new VoicePipeline({ settings, orchestrator: { on() {} }, kroko: null, tts: service, hub });
  try {
    voice.speak('Es sind 3 Tests.');
    await voice.queue;
    assert.ok(sent.length > 2, 'in pieces');
    assert.ok(sent.every(([, rate]) => rate === 24000));
    assert.equal(sent.reduce((n, [length]) => n + length, 0), Math.floor((4801 * 40) / 2));

    tts.voiceDe = 'eve';
    const first = service.german;
    voice.speak('Hallo.');
    await voice.queue;
    assert.equal(first.alive, false, 'one voice at a time');
    assert.deepEqual(fs.readFileSync(path.join(pocketDir(), 'asked'), 'utf8').trim().split('\n'), ['juergen.safetensors Es sind drei Tests.', 'eve.safetensors Hallo.']);

    sent.length = 0;
    voice.speak('Das ist kaputt.');
    await voice.queue;
    assert.equal(sent[0].type, 'speak', 'the browser speaks instead');

    sent.length = 0;
    hub.sendAudio = (pcm) => {
      sent.push(pcm.length);
      voice.silence();
    };
    voice.speak('Lang.');
    await voice.queue;
    assert.equal(sent.length, 1);
  } finally {
    service.unload();
  }
  assert.equal(service.german, null);
});
