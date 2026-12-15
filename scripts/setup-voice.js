#!/usr/bin/env node
// Downloads the on-device voice models into data/voice/.
//
//   npm run setup:voice                       English speech recognition + Kokoro voice
//   npm run setup:voice -- --stt-lang de      German recognition (en de fr es it nl pt sv tr he)
//   npm run setup:voice -- --no-stt           only the Kokoro voice
//   npm run setup:voice -- --no-tts           only Kroko
//
// Kroko (speech-to-text, by Banafo): the prebuilt WebSocket server for
// Linux x86-64 plus a community model (CC BY-SA 4.0). It needs ONNX Runtime
// 1.17.1, which is fetched from Microsoft's GitHub releases.
// Kokoro-82M (text-to-speech, Apache 2.0): downloaded from Hugging Face.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { paths, ensureDir } from '../src/config.js';
import { KROKO_MODELS, KROKO_MODEL_BASE, krokoPaths } from '../src/voice/kroko.js';

const KROKO_SERVER_URL = 'https://download.kroko.ai/binaries/kroko-onnx-online-websocket-server';
const ORT_VERSION = '1.17.1';
const ORT_URL = `https://github.com/microsoft/onnxruntime/releases/download/v${ORT_VERSION}/onnxruntime-linux-x64-${ORT_VERSION}.tgz`;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const sttLang = option('--stt-lang', 'en');
const doStt = !flag('--no-stt');
const doTts = !flag('--no-tts');

async function download(url, dest, label) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    console.log(`  ✓ ${label} (already there)`);
    return;
  }
  ensureDir(path.dirname(dest));
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`${label}: HTTP ${res.status} for ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  let done = 0;
  let lastPrint = 0;
  const tmp = dest + '.part';
  const counter = new TransformStream({
    transform(chunk, ctrl) {
      done += chunk.byteLength;
      if (process.stdout.isTTY && Date.now() - lastPrint > 250) {
        lastPrint = Date.now();
        const pct = total ? ` ${Math.round((done / total) * 100)}%` : '';
        process.stdout.write(`\r  ↓ ${label}: ${(done / 1e6).toFixed(1)} MB${pct}   `);
      }
      ctrl.enqueue(chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
  if (process.stdout.isTTY) process.stdout.write('\r');
  console.log(`  ✓ ${label} (${(done / 1e6).toFixed(1)} MB)`);
}

async function setupKroko() {
  console.log(`\nKroko speech recognition (${sttLang})`);
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    console.log('  The prebuilt Kroko server is for Linux x86-64 only.');
    console.log('  Run Kroko elsewhere and set "External Kroko server" in Settings → Voice,');
    console.log('  or use the browser recognizer.');
    return;
  }
  const model = KROKO_MODELS[sttLang];
  if (!model) throw new Error(`No Kroko model for "${sttLang}". Available: ${Object.keys(KROKO_MODELS).join(', ')}`);

  await download(KROKO_SERVER_URL, krokoPaths.bin, 'Kroko WebSocket server');
  fs.chmodSync(krokoPaths.bin, 0o755);

  if (!fs.existsSync(path.join(krokoPaths.lib, `libonnxruntime.so.${ORT_VERSION}`))) {
    const tgz = path.join(os.tmpdir(), `vicar-ort-${process.pid}.tgz`);
    await download(ORT_URL, tgz, `ONNX Runtime ${ORT_VERSION}`);
    ensureDir(krokoPaths.lib);
    const r = spawnSync('tar', ['-xzf', tgz, '-C', krokoPaths.lib, '--strip-components=2', `onnxruntime-linux-x64-${ORT_VERSION}/lib`], { stdio: 'inherit' });
    fs.rmSync(tgz, { force: true });
    if (r.status !== 0) throw new Error('Could not unpack ONNX Runtime (is tar installed?)');
  } else console.log(`  ✓ ONNX Runtime ${ORT_VERSION} (already there)`);

  await download(KROKO_MODEL_BASE + model, path.join(krokoPaths.models, model), `model ${model}`);

  const check = spawnSync(krokoPaths.bin, ['--help'], {
    env: { ...process.env, LD_LIBRARY_PATH: krokoPaths.lib },
    encoding: 'utf8',
    timeout: 15000,
  });
  if (check.error || (check.status !== 0 && !/usage|model/i.test(check.stdout + check.stderr))) {
    console.log('  ! The Kroko server did not start cleanly:');
    console.log('   ', (check.stderr || check.stdout || String(check.error)).trim().split('\n').slice(-3).join('\n    '));
  } else console.log('  ✓ Kroko server runs');
  console.log('  License: Kroko community models are CC BY-SA 4.0 (Banafo).');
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
  if (doTts) await setupKokoro();
  console.log('\nDone. Restart Vicar to use the new models.');
  process.exit(0);
} catch (err) {
  console.error(`\n✗ ${err.message}`);
  process.exit(1);
}
