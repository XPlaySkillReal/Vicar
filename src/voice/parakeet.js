// The second pass of speech recognition: Parakeet Ultra (Moondream's
// post-trained version of NVIDIA's Parakeet TDT 0.6B v3, CC BY 4.0).
//
// Kroko writes along while you speak. Once a stretch of speech is over,
// Parakeet hears it as a whole and writes it again: on German test recordings
// with less than half the errors, and English terms within a sentence come out
// right more often. It needs all of the audio at once, so it cannot replace Kroko.
//
// It works out the language by itself, and guesses wrong on a word or two
// ("Ja." became "Ya."). Short answers therefore stay as Kroko heard them.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { paths, ensureDir } from '../config.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';
import { download } from './download.js';
import { WorkerEngine } from './worker-engine.js';

const log = logger('parakeet');
const WORKER = fileURLToPath(new URL('./parakeet-worker.js', import.meta.url));
const LOAD_TIMEOUT = 90_000;

// A fixed revision; every file is checked against its SHA-256 after the download.
export const PARAKEET_REVISION = '4b0343cafa24552cee726dedd0c36d7aaf97d87d';
export const PARAKEET_BASE = `https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8/resolve/${PARAKEET_REVISION}/`;
export const PARAKEET_FILES = {
  encoder: ['encoder.int8.onnx', 653312951, '11c856ea0e80397aeff33bdb14ff80e7adf67d331da1797626a9c57b16aa1250'],
  decoder: ['decoder.int8.onnx', 11845274, '1fab98fe6c12aded87d2da66272cc9e148d0a0044ce3850a12fe56302ec4a922'],
  joiner: ['joiner.int8.onnx', 6355277, '8a71aaccfdba3d451775507a889afd2257d2e754463fd81095a8c8f290f924c2'],
  tokens: ['tokens.txt', 93939, 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d'],
};
export const PARAKEET_SIZE = Object.values(PARAKEET_FILES).reduce((n, [, size]) => n + size, 0);

/** Of the languages Kroko knows, those Parakeet knows too (not Turkish and Hebrew). */
export const PARAKEET_LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'nl', 'pt', 'sv'];

/** Below this many words Kroko's text stays. */
export const MIN_WORDS = 4;

// It takes about 1.3 GB. With less than this free it is not loaded, so that the
// agents on this machine are not pushed into swap; Kroko's text stays then.
const MEMORY_NEEDED = 1.6e9;

export function parakeetDir() {
  return path.join(paths.voiceDir, 'parakeet');
}

function modelFiles() {
  return Object.fromEntries(Object.entries(PARAKEET_FILES).map(([key, [name]]) => [key, path.join(parakeetDir(), name)]));
}

export function isParakeetInstalled() {
  return Object.values(modelFiles()).every((f) => fs.existsSync(f));
}

/** Whether to have a stretch of speech written again, by what Kroko heard. */
export function worthSecondPass(text) {
  return String(text ?? '').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length >= MIN_WORDS;
}

export class ParakeetService extends EventEmitter {
  /** `needed()`: whether anyone is here to talk; else nothing is loaded in advance. */
  constructor({ settings, freeMemory = os.freemem, needed = () => true }) {
    super();
    this.needed = needed;
    this.settings = settings;
    this.freeMemory = freeMemory;
    this.engine = null;
    this.loading = null;
    this.error = null;
    this.install = null; // { done, total } while it downloads
    this.installing = null;
    this.idleTimer = null;
    this.generation = 0;
  }

  /** Turned on, and for a language it knows. */
  get wanted() {
    const stt = this.settings.get().voice.stt;
    return stt.secondPass !== false && stt.engine === 'kroko' && !stt.krokoUrl && PARAKEET_LANGUAGES.includes(stt.language);
  }

  get active() {
    return this.wanted && isParakeetInstalled();
  }

  status() {
    return {
      languages: PARAKEET_LANGUAGES,
      installed: isParakeetInstalled(),
      ready: Boolean(this.engine?.alive),
      size: PARAKEET_SIZE,
      install: this.install,
      error: this.error,
    };
  }

  /** Load it in the background, so the first text is not held up. */
  warm() {
    if (this.active && this.needed()) this.load().catch(() => {});
  }

  load() {
    this.armIdle();
    if (this.engine?.alive) return Promise.resolve(this.engine);
    if (this.loading) return this.loading;
    if (this.freeMemory() < MEMORY_NEEDED) {
      const error = tr('Not enough free memory for the second pass ({gb} GB needed): the text stays as Kroko heard it.', { gb: (MEMORY_NEEDED / 1e9).toFixed(1) });
      if (this.error !== error) log.warn('not enough free memory, going without the second pass');
      this.error = error;
      this.emit('status');
      return Promise.reject(new Error(error));
    }
    const generation = this.generation;
    const started = Date.now();
    const engine = new WorkerEngine(WORKER, 'speech model');
    const loading = engine
      .request({ type: 'load', files: modelFiles(), threads: Math.max(1, Math.min(os.cpus().length, 4)) }, LOAD_TIMEOUT)
      .then(() => {
        if (generation !== this.generation) throw new Error('The speech model was unloaded while loading');
        this.engine = engine;
        this.error = null;
        log.info(`Parakeet ready in ${Date.now() - started} ms`);
        return engine;
      })
      .catch((err) => {
        engine.dispose();
        if (generation === this.generation) {
          this.error = tr('Speech model failed to load: {error}', { error: err.message });
          log.warn(`Parakeet unavailable: ${err.message}`);
        }
        throw err;
      })
      .finally(() => {
        if (this.loading === loading) this.loading = null;
        this.emit('status');
      });
    this.loading = loading;
    return loading;
  }

  /** What was said in `samples` (16 kHz); rejects after a while, so nobody waits for it in vain. */
  async transcribe(samples) {
    const seconds = samples.length / 16000;
    const started = Date.now();
    let timer;
    const late = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('The second pass took too long.')), 6000 + seconds * 500);
    });
    try {
      const text = await Promise.race([this.load().then((engine) => engine.request({ type: 'transcribe', samples }, 60_000)).then((r) => r.text), late]);
      log.info(`second pass: ${seconds.toFixed(1)} s of speech written again in ${Date.now() - started} ms`); // never what was said
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    const minutes = Number(this.settings.get().voice.unloadAfterMinutes ?? 15);
    if (!(minutes > 0)) return;
    this.idleTimer = setTimeout(() => {
      if (this.engine) log.info(`unloading Parakeet after ${minutes} minutes without speech`);
      this.unload();
      this.emit('status');
    }, minutes * 60_000);
    this.idleTimer.unref?.();
  }

  /** Nobody is here any more: give the memory back. */
  release() {
    if (!this.engine && !this.loading) return;
    log.info('unloading Parakeet, nobody is here');
    this.unload();
    this.emit('status');
  }

  unload() {
    clearTimeout(this.idleTimer);
    this.generation += 1;
    this.loading = null;
    this.engine?.dispose();
    this.engine = null;
  }

  // --- the model's files ----------------------------------------------------

  /** Fetched by itself, once, where Kroko is in use and the machine has the memory for it. */
  ensureInstalled() {
    if (!this.wanted || this.installing || isParakeetInstalled() || os.totalmem() < 2 * MEMORY_NEEDED * 0.9) return;
    log.info('fetching Parakeet for the second pass');
    this.installModel().catch(() => {});
  }

  installModel() {
    if (this.installing) return this.installing;
    this.install = { done: 0, total: PARAKEET_SIZE };
    this.error = null;
    this.emit('status');
    this.installing = this.fetchFiles()
      .then(() => log.info('installed Parakeet'))
      .catch((err) => {
        log.warn(`Parakeet download failed: ${err.message}`);
        this.error = tr('Download failed: {error}', { error: err.message });
        throw err;
      })
      .finally(() => {
        this.install = null;
        this.installing = null;
        this.emit('status');
      });
    this.installing.then(() => this.warm(), () => {});
    return this.installing;
  }

  /** Files that are already there are kept: a download that broke off goes on with the next one. */
  async fetchFiles() {
    ensureDir(parakeetDir());
    const files = modelFiles();
    let before = 0;
    for (const [key, [name, size, sha256]] of Object.entries(PARAKEET_FILES)) {
      const base = before;
      const progress = (done) => this.emit('progress', (this.install = { done: base + done, total: PARAKEET_SIZE }));
      if (!fs.existsSync(files[key])) await download(PARAKEET_BASE + name, files[key], { sha256, onProgress: progress });
      progress(size);
      before += size;
    }
  }

  remove() {
    if (this.installing) throw new Error(tr('The model is downloading right now.'));
    this.unload();
    this.error = null;
    fs.rmSync(parakeetDir(), { recursive: true, force: true });
    this.emit('status');
  }
}
