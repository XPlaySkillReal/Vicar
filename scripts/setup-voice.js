#!/usr/bin/env node
// Downloads the on-device voice models into data/voice/ on this machine.
// (You can also do this from the web page: Settings → Voice → Download.)
//
//   npm run setup:voice                       English speech recognition + Kokoro voice
//   npm run setup:voice -- --stt-lang de      German recognition (en de fr es it nl pt sv tr he)
//   npm run setup:voice -- --no-second        without Parakeet, the larger model for the second pass
//   npm run setup:voice -- --no-stt           only the Kokoro voice
//   npm run setup:voice -- --no-tts           only Kroko
//
// Kroko (speech-to-text, by Banafo): a community model (CC BY-SA 4.0) from
// Hugging Face, run with sherpa-onnx (Apache 2.0) on Linux, macOS or Windows.
// Kokoro-82M (text-to-speech, Apache 2.0): downloaded from Hugging Face.

import { paths, ensureDir } from '../src/config.js';
import { KROKO_MODELS, installModel, isInstalled, modelFiles, recognizerConfig } from '../src/voice/kroko-models.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const sttLang = option('--stt-lang', 'en');
const doStt = !flag('--no-stt');
const doTts = !flag('--no-tts');

async function setupKroko() {
  console.log(`\nKroko speech recognition (${sttLang})`);
  if (!KROKO_MODELS[sttLang]) throw new Error(`No Kroko model for "${sttLang}". Available: ${Object.keys(KROKO_MODELS).join(', ')}`);
  if (isInstalled(sttLang)) console.log('  ✓ model (already there)');
  else {
    let lastPrint = 0;
    await installModel(sttLang, {
      onProgress: ({ phase, done, total }) => {
        if (!process.stdout.isTTY || Date.now() - lastPrint < 250) return;
        lastPrint = Date.now();
        const text = phase === 'download' ? `↓ model: ${(done / 1e6).toFixed(0)} of ${(total / 1e6).toFixed(0)} MB` : 'unpacking…';
        process.stdout.write(`\r  ${text}          `);
      },
    });
    if (process.stdout.isTTY) process.stdout.write('\r');
    console.log('  ✓ model downloaded and unpacked                ');
  }

  // Load it once, the way Vicar does, to be sure it runs on this machine.
  const started = Date.now();
  try {
    const { default: sherpa } = await import('sherpa-onnx-node');
    const rec = new sherpa.OnlineRecognizer(recognizerConfig(modelFiles(sttLang), 1));
    const stream = rec.createStream();
    stream.acceptWaveform({ samples: new Float32Array(16000), sampleRate: 16000 });
    while (rec.isReady(stream)) rec.decode(stream);
    console.log(`  ✓ recognizer runs (${process.platform}-${process.arch}, loaded in ${((Date.now() - started) / 1000).toFixed(1)} s)`);
  } catch (err) {
    console.log(`  ! The recognizer did not load: ${String(err.message).split('\n')[0]}`);
    console.log('    Run "npm install" again; sherpa-onnx ships builds for Linux, macOS and Windows (x64 and arm64).');
  }
  console.log('  License: Kroko community models are CC BY-SA 4.0 (Banafo).');
}

async function setupParakeet() {
  const { PARAKEET_LANGUAGES, ParakeetService } = await import('../src/voice/parakeet.js');
  if (!PARAKEET_LANGUAGES.includes(sttLang)) return;
  console.log('\nParakeet Ultra, the second pass (CC BY 4.0)');
  const parakeet = new ParakeetService({ settings: { get: () => ({ voice: { stt: { engine: 'browser' } } }) } }); // only fetches, does not load
  await parakeet.installModel();
  console.log('  ✓ model ready');
}

async function setupKokoro() {
  console.log('\nKokoro voice (Apache 2.0)');
  const { TtsService } = await import('../src/voice/tts.js');
  const { Settings } = await import('../src/config.js');
  const dtype = option('--tts-dtype', 'fp32');
  const settings = new Settings();
  settings.update({ voice: { tts: { dtype } } });
  const tts = new TtsService({ settings });
  const started = Date.now();
  await tts.load();
  console.log(`  ✓ model ready (${dtype}, ${((Date.now() - started) / 1000).toFixed(0)} s)`);
  const t = Date.now();
  const { pcm, sampleRate } = await tts.synth('Vicar is ready.');
  const seconds = pcm.length / sampleRate;
  console.log(`  ✓ test sentence: ${seconds.toFixed(1)} s of audio in ${((Date.now() - t) / 1000).toFixed(1)} s`);
}

try {
  ensureDir(paths.voiceDir);
  if (doStt) await setupKroko();
  if (doStt && !flag('--no-second')) await setupParakeet();
  if (doTts) await setupKokoro();
  console.log('\nDone. Restart Vicar to use the new models.');
  process.exit(0);
} catch (err) {
  console.error(`\n✗ ${err.message}`);
  process.exit(1);
}
