// Vicar's own voice, synthesized on the machine Vicar runs on:
//   English: Kokoro-82M (Apache-2.0 weights) via ONNX Runtime (kokoro-js),
//            24 kHz. fp32 runs about 2x faster than real time on a small x86
//            server; q8 needs less RAM but is slower there.
//   German:  Supertonic 3 (see supertonic.js), downloaded once on request.
// The models take hundreds of MB, so they are loaded only when someone can
// hear them and unloaded again after a while without speech
// (voice.unloadAfterMinutes).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { paths, ensureDir } from '../config.js';
import { logger } from '../log.js';
import { spellOutGerman } from './speech.js';
import { tr } from '../../web/js/i18n.js';
import { DEFAULT_GERMAN_VOICE, GERMAN_VOICES, SUPERTONIC_SIZE, SupertonicEngine, installSupertonic, isSupertonicInstalled, removeSupertonic, supertonicAvailable } from './supertonic.js';

const log = logger('tts');
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const MODEL_REVISION = '1939ad2a8e416c0acfeecc08a694d14ef25f2231'; // never a newer one unseen

export const KOKORO_VOICES = [
  { id: 'af_heart', label: 'Heart (US, female)' },
  { id: 'af_bella', label: 'Bella (US, female)' },
  { id: 'af_nicole', label: 'Nicole (US, female, soft)' },
  { id: 'af_sarah', label: 'Sarah (US, female)' },
  { id: 'am_michael', label: 'Michael (US, male)' },
  { id: 'am_fenrir', label: 'Fenrir (US, male)' },
  { id: 'am_puck', label: 'Puck (US, male)' },
  { id: 'bf_emma', label: 'Emma (UK, female)' },
  { id: 'bf_isabella', label: 'Isabella (UK, female)' },
  { id: 'bm_george', label: 'George (UK, male)' },
  { id: 'bm_fable', label: 'Fable (UK, male)' },
];

/** 'en' or 'de': what Vicar speaks (and the orchestrator answers) in. */
export function spokenLanguage(settings) {
  const own = settings.voice?.tts?.language;
  if (own === 'en' || own === 'de') return own;
  const reply = String(settings.orchestrator?.language ?? '').trim().toLowerCase();
  if (/^(german|deutsch)\b/.test(reply)) return 'de';
  if (/^english\b/.test(reply)) return 'en';
  return settings.language === 'de' ? 'de' : 'en';
}

export class TtsService extends EventEmitter {
  constructor({ settings }) {
    super();
    this.settings = settings;
    this.tts = null; // Kokoro
    this.loading = null;
    this.loadedDtype = null;
    this.error = null;
    this.german = null; // the loaded German voice
    this.germanLoading = null;
    this.germanError = null;
    this.install = null; // { done, total } while the German voice downloads
    this.installing = null;
    this.chain = Promise.resolve();
    this.idleTimer = null;
    this.generation = 0;
  }

  get config() {
    return this.settings.get().voice.tts;
  }

  /** The language spoken: set in Settings → Voice, else the orchestrator's reply language, else the app's. */
  get language() {
    return spokenLanguage(this.settings.get());
  }

  get germanVoice() {
    const id = this.config.voiceDe;
    return Object.hasOwn(GERMAN_VOICES, id) ? id : DEFAULT_GERMAN_VOICE;
  }

  /** Whether Vicar's own voice speaks this language right now (else the browser's voice steps in). */
  canSpeak(lang = this.language) {
    if (lang === 'en') return true;
    if (lang === 'de') return supertonicAvailable() && isSupertonicInstalled();
    return false;
  }

  status() {
    const german = this.language === 'de';
    return {
      engine: this.config.engine,
      ready: Boolean(german ? this.german?.alive : this.tts),
      loading: Boolean(german ? this.germanLoading : this.loading),
      error: german ? this.germanError : this.error,
      voices: KOKORO_VOICES,
      german: {
        available: supertonicAvailable(),
        installed: isSupertonicInstalled(),
        size: SUPERTONIC_SIZE,
        voice: this.germanVoice,
        voices: Object.entries(GERMAN_VOICES).map(([id, v]) => ({ id, female: v.female, n: v.n })),
        install: this.install,
      },
    };
  }

  /** Load the voice for the current language. */
  load() {
    return this.language === 'de' ? this.loadGerman() : this.loadKokoro();
  }

  async loadGerman() {
    this.armIdle();
    if (this.german?.alive) return this.german;
    if (this.germanLoading) return this.germanLoading;
    const generation = this.generation;
    this.germanLoading = (async () => {
      try {
        if (!supertonicAvailable()) throw new Error(tr('The German voice needs the optional packages; run "npm install" again.'));
        const started = Date.now();
        const engine = await SupertonicEngine.load();
        if (generation !== this.generation) {
          engine.dispose();
          throw new Error('The voice model was unloaded while loading');
        }
        this.german = engine;
        this.germanError = null;
        log.info(`German voice ready in ${Date.now() - started} ms`);
        return engine;
      } catch (err) {
        this.germanError = err.message;
        log.warn(`German voice unavailable: ${err.message}`);
        throw err;
      } finally {
        this.germanLoading = null;
      }
    })();
    return this.germanLoading;
  }

  async loadKokoro() {
    const dtype = this.config.dtype || 'fp32';
    this.armIdle();
    if (this.tts && this.loadedDtype === dtype) return this.tts;
    if (this.loading) return this.loading;
    const generation = this.generation;
    this.loading = (async () => {
      try {
        const tf = await import('@huggingface/transformers');
        const { KokoroTTS } = await import('kokoro-js');
        ensureDir(paths.kokoroDir);
        tf.env.cacheDir = paths.kokoroDir;
        keepKokoro(path.join(paths.kokoroDir, MODEL_ID));
        const started = Date.now();
        const threads = Math.max(1, Math.min(os.cpus().length, 4));
        const model = await tf.StyleTextToSpeech2Model.from_pretrained(MODEL_ID, {
          dtype,
          revision: MODEL_REVISION,
          device: 'cpu',
          session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
        });
        const tokenizer = await tf.AutoTokenizer.from_pretrained(MODEL_ID, { revision: MODEL_REVISION });
        if (generation !== this.generation) {
          // Unloaded (or the precision changed) while loading.
          await model.dispose?.().catch(() => {});
          throw new Error('The voice model was unloaded while loading');
        }
        this.tts = new KokoroTTS(model, tokenizer);
        this.loadedDtype = dtype;
        this.error = null;
        log.info(`Kokoro ${dtype} ready in ${Date.now() - started} ms`);
        return this.tts;
      } catch (err) {
        this.error = err.code === 'ERR_MODULE_NOT_FOUND' ? 'kokoro-js is not installed (npm install)' : err.message;
        log.warn(`Kokoro unavailable: ${this.error}`);
        throw err;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  /**
   * Synthesize one sentence. Calls are serialized; returns { pcm: Int16Array,
   * sampleRate }, or null when `stale()` says it is no longer wanted by its turn.
   */
  synth(text, { stale } = {}) {
    const job = this.chain.then(async () => {
      if (stale?.()) return null;
      if (this.language === 'de') {
        const engine = await this.loadGerman();
        return engine.synth(spellOutGerman(text), { voice: this.germanVoice, speed: this.config.speed });
      }
      const tts = await this.loadKokoro();
      const { voice, speed } = this.config;
      const audio = await tts.generate(text, { voice: voice || 'af_heart', speed: Number(speed) || 1 });
      const f = audio.audio;
      const pcm = new Int16Array(f.length);
      for (let i = 0; i < f.length; i++) {
        const s = Math.max(-1, Math.min(1, f[i]));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      return { pcm, sampleRate: audio.sampling_rate };
    });
    this.chain = job.catch(() => {});
    return job;
  }

  /** (Re)start the countdown after which an unused model is unloaded. */
  armIdle() {
    clearTimeout(this.idleTimer);
    const minutes = Number(this.settings.get().voice.unloadAfterMinutes ?? 15);
    if (!(minutes > 0)) return;
    this.idleTimer = setTimeout(() => {
      // Wait for queued sentences before letting go of the model.
      this.chain.then(() => {
        if (this.tts || this.loading || this.german) log.info(`unloading the voice after ${minutes} minutes without speech`);
        this.unload();
      });
    }, minutes * 60_000);
    this.idleTimer.unref?.();
  }

  /** Free the models' memory; the next sentence loads what it needs again. */
  unload() {
    clearTimeout(this.idleTimer);
    this.generation += 1;
    const model = this.tts?.model;
    this.tts = null;
    this.loadedDtype = null;
    model?.dispose?.().catch?.(() => {});
    this.german?.dispose();
    this.german = null;
  }

  // --- German voice (downloaded on request) ------------------------------------------

  /**
   * With German as the language and Vicar's own voice on, the German voice is
   * fetched by itself, once, so switching the language is all it takes.
   */
  ensureGermanVoice() {
    if (this.language !== 'de' || this.config.engine !== 'server' || this.installing) return;
    if (!supertonicAvailable() || isSupertonicInstalled()) return;
    log.info('German is on: fetching the German voice');
    this.installGermanVoice().catch(() => {});
  }

  installGermanVoice() {
    if (this.installing) return this.installing;
    this.install = { done: 0, total: SUPERTONIC_SIZE };
    this.emit('status');
    this.installing = installSupertonic({
      onProgress: (p) => {
        this.install = p;
        this.emit('progress', this.install);
      },
    })
      .then(() => {
        log.info('installed the German voice');
        this.germanError = null;
      })
      .catch((err) => {
        log.warn(`voice download failed: ${err.message}`);
        this.germanError = tr('Download failed: {error}', { error: err.message });
        throw err;
      })
      .finally(() => {
        this.install = null;
        this.installing = null;
        this.emit('status');
      });
    return this.installing;
  }

  removeGermanVoice() {
    if (this.installing) throw new Error(tr('The voice is downloading right now.'));
    this.german?.dispose();
    this.german = null;
    removeSupertonic();
    this.emit('status');
  }
}

/** Files from before the revision was fixed are that revision: move them there instead of loading 330 MB again. */
function keepKokoro(dir) {
  const to = path.join(dir, MODEL_REVISION);
  if (fs.existsSync(to) || !fs.existsSync(path.join(dir, 'onnx'))) return;
  const old = fs.readdirSync(dir);
  ensureDir(to);
  for (const name of old) fs.renameSync(path.join(dir, name), path.join(to, name));
}
