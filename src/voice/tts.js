// Vicar's own voice, synthesized on the machine Vicar runs on:
//   English: Kokoro-82M (Apache-2.0 weights) via ONNX Runtime (kokoro-js),
//            24 kHz. fp32 runs about 2x faster than real time on a small x86
//            server; q8 needs less RAM but is slower there.
//   German:  a Piper voice (see piper.js), downloaded once on request.
// The models take hundreds of MB, so they are loaded only when someone can
// hear them and unloaded again after a while without speech
// (voice.unloadAfterMinutes).

import os from 'node:os';
import { EventEmitter } from 'node:events';
import { paths, ensureDir } from '../config.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';
import { DEFAULT_GERMAN_VOICE, PIPER_VOICES, PiperVoice, installVoice, isVoiceInstalled, piperAvailable, removeVoice } from './piper.js';

const log = logger('tts');
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';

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
    this.piper = null; // the loaded German voice
    this.piperLoading = null;
    this.piperError = null;
    this.install = null; // { voice, done, total } while a German voice downloads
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
    return Object.hasOwn(PIPER_VOICES, id) ? id : DEFAULT_GERMAN_VOICE;
  }

  /** Whether Vicar's own voice speaks this language right now (else the browser's voice steps in). */
  canSpeak(lang = this.language) {
    if (lang === 'en') return true;
    if (lang === 'de') return piperAvailable() && isVoiceInstalled(this.germanVoice);
    return false;
  }

  status() {
    const german = this.language === 'de';
    return {
      engine: this.config.engine,
      ready: german ? this.piper?.id === this.germanVoice : Boolean(this.tts),
      loading: Boolean(german ? this.piperLoading : this.loading),
      error: german ? this.piperError : this.error,
      voices: KOKORO_VOICES,
      german: {
        available: piperAvailable(),
        voice: this.germanVoice,
        voices: Object.entries(PIPER_VOICES).map(([id, v]) => ({ id, label: v.label, size: v.size, installed: isVoiceInstalled(id) })),
        install: this.install,
      },
    };
  }

  /** Load the voice for the current language. */
  load() {
    return this.language === 'de' ? this.loadPiper() : this.loadKokoro();
  }

  async loadPiper() {
    const id = this.germanVoice;
    this.armIdle();
    if (this.piper?.id === id) return this.piper;
    if (this.piperLoading) return this.piperLoading;
    const generation = this.generation;
    this.piperLoading = (async () => {
      try {
        if (!piperAvailable()) throw new Error(tr('The German voice needs the optional packages; run "npm install" again.'));
        const started = Date.now();
        const voice = await PiperVoice.load(id);
        if (generation !== this.generation) {
          await voice.dispose();
          throw new Error('The voice model was unloaded while loading');
        }
        const old = this.piper;
        this.piper = voice;
        this.piperError = null;
        old?.dispose();
        log.info(`Piper voice ${id} ready in ${Date.now() - started} ms`);
        return voice;
      } catch (err) {
        this.piperError = err.message;
        log.warn(`German voice unavailable: ${err.message}`);
        throw err;
      } finally {
        this.piperLoading = null;
      }
    })();
    return this.piperLoading;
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
        const started = Date.now();
        const threads = Math.max(1, Math.min(os.cpus().length, 4));
        const model = await tf.StyleTextToSpeech2Model.from_pretrained(MODEL_ID, {
          dtype,
          device: 'cpu',
          session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
        });
        const tokenizer = await tf.AutoTokenizer.from_pretrained(MODEL_ID);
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
        const voice = await this.loadPiper();
        return voice.synth(text, { speed: this.config.speed });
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
        if (this.tts || this.loading || this.piper) log.info(`unloading the voice after ${minutes} minutes without speech`);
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
    this.piper?.dispose();
    this.piper = null;
  }

  // --- German voices (downloaded on request) ------------------------------------------

  /**
   * With German as the language and Vicar's own voice on, the chosen German
   * voice (Thorsten by default) is fetched by itself, once, so switching the
   * language is all it takes.
   */
  ensureGermanVoice() {
    if (this.language !== 'de' || this.config.engine !== 'server' || this.installing) return;
    if (!piperAvailable() || isVoiceInstalled(this.germanVoice)) return;
    log.info(`German is on: fetching the voice ${this.germanVoice}`);
    this.installGermanVoice(this.germanVoice).catch(() => {});
  }

  installGermanVoice(id) {
    if (!Object.hasOwn(PIPER_VOICES, id)) throw new Error(`Unknown voice "${id}"`);
    if (this.installing) {
      if (this.install?.voice === id) return this.installing;
      throw new Error(tr('Another voice is downloading right now.'));
    }
    this.install = { voice: id, done: 0, total: PIPER_VOICES[id].size };
    this.emit('status');
    this.installing = installVoice(id, {
      onProgress: (p) => {
        this.install = { voice: id, ...p };
        this.emit('progress', this.install);
      },
    })
      .then(() => {
        log.info(`installed the German voice ${id}`);
        this.piperError = null;
      })
      .catch((err) => {
        log.warn(`voice download ${id} failed: ${err.message}`);
        this.piperError = tr('Download failed: {error}', { error: err.message });
        throw err;
      })
      .finally(() => {
        this.install = null;
        this.installing = null;
        this.emit('status');
      });
    return this.installing;
  }

  removeGermanVoice(id) {
    if (this.piper?.id === id) {
      this.piper.dispose();
      this.piper = null;
    }
    removeVoice(id);
    this.emit('status');
  }
}
