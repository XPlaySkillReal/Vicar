// Vicar's German voice: Supertonic 3 (Supertone), a small multilingual
// text-to-speech model with ten built-in voices. sherpa-onnx (already used for
// Kroko) runs it on the CPU faster than real time, at 44.1 kHz. It reads plain
// text, so no phonemizer is needed.
//
// All voices share one model, downloaded once on request. It runs in a child
// process (supertonic-worker.js): inference never blocks the web server, its
// ONNX Runtime stays apart from the one Kokoro uses, and ending the process
// gives all its memory back.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { paths, ensureDir } from '../config.js';

const require = createRequire(import.meta.url);
const WORKER = fileURLToPath(new URL('./supertonic-worker.js', import.meta.url));
const LOAD_TIMEOUT = 90_000;
const SYNTH_TIMEOUT = 60_000;

// A fixed revision of the int8 build for sherpa-onnx; every file is checked
// against its SHA-256 after the download.
export const SUPERTONIC_REVISION = 'cca5a0e6c96e1d2c720986bf7e75fcc81dee3ae4';
const BASE = `https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11/resolve/${SUPERTONIC_REVISION}/`;

const FILES = {
  durationPredictor: ['duration_predictor.int8.onnx', 3700147, 'c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db'],
  textEncoder: ['text_encoder.int8.onnx', 36416150, 'c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff'],
  vectorEstimator: ['vector_estimator.int8.onnx', 78400833, '20cd86fa5c6effedfda0e7cffe5b0569ca401c440a0c3a1d72bf39286c0db3fd'],
  vocoder: ['vocoder.int8.onnx', 25991073, 'e923d60f53f95eb1ce235f1dc33ec56d9c057823c96fa6f8acf98f32b0da6152'],
  ttsJson: ['tts.json', 8253, '42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09'],
  unicodeIndexer: ['unicode_indexer.bin', 262144, '8402ca48e5189a8950138580b0fff64db6f072f24ac07cd54ba8b2fbb9883b30'],
  voiceStyle: ['voice.bin', 517168, '67d5209b0ee8ce6c74105ffbe12fe6a7628aea3b4ba2fcb308a4a67938a93ce8'],
};

export const SUPERTONIC_SIZE = Object.values(FILES).reduce((n, [, size]) => n + size, 0);

/** The voices, by Supertone's names; `sid` is the voice's number in the model. */
export const GERMAN_VOICES = Object.fromEntries(
  ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'].map((name, sid) => [name, { sid, female: name[0] === 'F', n: Number(name[1]) }]),
);
export const DEFAULT_GERMAN_VOICE = 'M1';

export function supertonicDir() {
  return path.join(paths.voiceDir, 'supertonic');
}

function modelFiles() {
  return Object.fromEntries(Object.entries(FILES).map(([key, [name]]) => [key, path.join(supertonicDir(), name)]));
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
  for (const [key, [name, size, sha256]] of Object.entries(FILES)) {
    if (!fs.existsSync(files[key])) {
      const base = before;
      await download(BASE + name, files[key], { sha256, signal, onProgress: (done) => onProgress({ done: base + done, total: SUPERTONIC_SIZE }) });
    }
    before += size;
    onProgress({ done: before, total: SUPERTONIC_SIZE });
  }
}

async function download(url, file, { sha256, signal, onProgress }) {
  const part = `${file}.part`;
  try {
    const res = await fetch(url, { redirect: 'follow', signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const hash = crypto.createHash('sha256');
    let done = 0;
    let last = 0;
    const counter = new TransformStream({
      transform(chunk, ctrl) {
        hash.update(chunk);
        done += chunk.byteLength;
        if (Date.now() - last > 300) {
          last = Date.now();
          onProgress(done);
        }
        ctrl.enqueue(chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), fs.createWriteStream(part, { mode: 0o600 }), { signal });
    if (hash.digest('hex') !== sha256) throw new Error(`${path.basename(file)} does not match its checksum; the download was damaged or changed.`);
    fs.renameSync(part, file);
  } finally {
    fs.rmSync(part, { force: true });
  }
}

/** The loaded model: a child process that turns text into 16-bit audio. */
export class SupertonicEngine {
  static load() {
    if (!isSupertonicInstalled()) return Promise.reject(new Error('The German voice is not downloaded yet.'));
    const child = fork(WORKER, [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const engine = new SupertonicEngine(child);
    return engine.request({ type: 'load', files: modelFiles(), threads: Math.max(1, Math.min(os.cpus().length, 4)) }, LOAD_TIMEOUT).then(
      () => engine,
      (err) => {
        engine.dispose();
        throw err;
      },
    );
  }

  constructor(child) {
    this.child = child;
    this.alive = true;
    this.nextId = 1;
    this.waiting = new Map(); // id -> { resolve, reject, timer }
    child.on('message', (msg) => {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.error) w.reject(new Error(msg.error));
      else w.resolve(msg);
    });
    const gone = (why) => {
      this.alive = false;
      for (const w of this.waiting.values()) {
        clearTimeout(w.timer);
        w.reject(new Error(why));
      }
      this.waiting.clear();
    };
    child.on('error', (err) => gone(err.message));
    child.on('exit', () => gone('The voice process ended.'));
  }

  request(msg, timeout) {
    if (!this.alive) return Promise.reject(new Error('The voice process ended.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Stuck: end it, the next sentence starts a fresh one.
        this.waiting.delete(id);
        reject(new Error('The voice took too long.'));
        this.dispose();
      }, timeout);
      this.waiting.set(id, { resolve, reject, timer });
      this.child.send({ ...msg, id }, (err) => {
        if (!err || !this.waiting.delete(id)) return;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /** @returns {Promise<{pcm: Int16Array, sampleRate: number}>} */
  async synth(text, { voice = DEFAULT_GERMAN_VOICE, speed = 1, lang = 'de' } = {}) {
    const { sid } = GERMAN_VOICES[voice] ?? GERMAN_VOICES[DEFAULT_GERMAN_VOICE];
    const { pcm, sampleRate } = await this.request({ type: 'synth', text, sid, speed: Number(speed) || 1, lang }, SYNTH_TIMEOUT);
    return { pcm, sampleRate };
  }

  dispose() {
    this.alive = false;
    this.child.kill();
  }
}
