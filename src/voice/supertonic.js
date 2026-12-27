// Vicar's default German voice: Supertonic 3 (Supertone), a small multilingual
// text-to-speech model with ten built-in voices. sherpa-onnx (already used for
// Kroko) runs it on the CPU faster than real time, at 44.1 kHz. It reads plain
// text, so no phonemizer is needed.
//
// All voices share one model, downloaded once on request. It runs in a child
// process (supertonic-worker.js, see worker-engine.js).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { paths, ensureDir } from '../config.js';
import { download } from './download.js';
import { WorkerEngine } from './worker-engine.js';

const require = createRequire(import.meta.url);
const WORKER = fileURLToPath(new URL('./supertonic-worker.js', import.meta.url));
const LOAD_TIMEOUT = 90_000;
const SYNTH_TIMEOUT = 60_000;

// The model in full precision, as Supertone publishes it, and three small files
// from the build for sherpa-onnx. On x86 servers without VNNI the int8 build,
// used before, was no faster and sounded worse. Fixed revisions; every file is
// checked against its SHA-256 after the download.
export const SUPERTONIC_REVISIONS = { model: '3cadd1ee6394adea1bd021217a0e650ede09a323', sherpa: 'cca5a0e6c96e1d2c720986bf7e75fcc81dee3ae4' };
const MODEL = `https://huggingface.co/Supertone/supertonic-3/resolve/${SUPERTONIC_REVISIONS.model}/onnx/`;
const SHERPA = `https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11/resolve/${SUPERTONIC_REVISIONS.sherpa}/`;

export const SUPERTONIC_FILES = {
  durationPredictor: ['duration_predictor.onnx', 3700147, 'c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db', MODEL],
  textEncoder: ['text_encoder.onnx', 36416150, 'c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff', MODEL],
  vectorEstimator: ['vector_estimator.onnx', 256534781, '883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c', MODEL],
  vocoder: ['vocoder.onnx', 101424195, '085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba', MODEL],
  ttsJson: ['tts.json', 8253, '42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09', SHERPA],
  unicodeIndexer: ['unicode_indexer.bin', 262144, '8402ca48e5189a8950138580b0fff64db6f072f24ac07cd54ba8b2fbb9883b30', SHERPA],
  voiceStyle: ['voice.bin', 517168, '67d5209b0ee8ce6c74105ffbe12fe6a7628aea3b4ba2fcb308a4a67938a93ce8', SHERPA],
};

export const SUPERTONIC_SIZE = Object.values(SUPERTONIC_FILES).reduce((n, [, size]) => n + size, 0);

/** The voices, by Supertone's names; `sid` is the voice's number in the model. */
export const GERMAN_VOICES = Object.fromEntries(
  ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'].map((name, sid) => [name, { sid, female: name[0] === 'F', n: Number(name[1]) }]),
);
export const DEFAULT_GERMAN_VOICE = 'F1';

export function supertonicDir() {
  return path.join(paths.voiceDir, 'supertonic');
}

function modelFiles() {
  return Object.fromEntries(Object.entries(SUPERTONIC_FILES).map(([key, [name]]) => [key, path.join(supertonicDir(), name)]));
}

export function isSupertonicInstalled() {
  return Object.values(modelFiles()).every((f) => fs.existsSync(f));
}

export function removeSupertonic() {
  fs.rmSync(supertonicDir(), { recursive: true, force: true });
}

/** Whether sherpa-onnx has a build for this platform (optional npm packages). */
export function supertonicAvailable() {
  try {
    require.resolve('sherpa-onnx-node');
    require.resolve(`sherpa-onnx-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Download the model. Files that are already there are kept, so a download
 * that broke off goes on with the next file. onProgress({ done, total }).
 */
export async function installSupertonic({ onProgress = () => {}, signal } = {}) {
  ensureDir(supertonicDir());
  const files = modelFiles();
  let before = 0;
  for (const [key, [name, size, sha256, from]] of Object.entries(SUPERTONIC_FILES)) {
    if (!fs.existsSync(files[key])) {
      const base = before;
      await download(from + name, files[key], { sha256, signal, onProgress: (done) => onProgress({ done: base + done, total: SUPERTONIC_SIZE }) });
    }
    before += size;
    onProgress({ done: before, total: SUPERTONIC_SIZE });
  }
  // The int8 build used before.
  for (const name of fs.readdirSync(supertonicDir())) if (name.endsWith('.int8.onnx')) fs.rmSync(path.join(supertonicDir(), name));
}

/** The loaded model: a child process that turns text into 16-bit audio. */
export class SupertonicEngine extends WorkerEngine {
  static load() {
    if (!isSupertonicInstalled()) return Promise.reject(new Error('The German voice is not downloaded yet.'));
    const engine = new SupertonicEngine(WORKER, 'voice');
    return engine.request({ type: 'load', files: modelFiles(), threads: Math.max(1, Math.min(os.cpus().length, 4)) }, LOAD_TIMEOUT).then(
      () => engine,
      (err) => {
        engine.dispose();
        throw err;
      },
    );
  }

  /** @returns {Promise<{pcm: Int16Array, sampleRate: number}>} */
  async synth(text, { voice = DEFAULT_GERMAN_VOICE, speed = 1, lang = 'de' } = {}) {
    const { sid } = GERMAN_VOICES[voice] ?? GERMAN_VOICES[DEFAULT_GERMAN_VOICE];
    const { pcm, sampleRate } = await this.request({ type: 'synth', text, sid, speed: Number(speed) || 1, lang }, SYNTH_TIMEOUT);
    return { pcm, sampleRate };
  }
}
