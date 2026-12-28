// Vicar's own voice, synthesized on the machine Vicar runs on:
//   English: Kokoro-82M (Apache-2.0 weights) via ONNX Runtime (kokoro-js) in
//            a child process (kokoro-worker.js), 24 kHz. fp32 runs about 2x faster than real time on a small x86
//            server; q8 needs less RAM but is slower there.
//   German:  Supertonic 3 (see supertonic.js) or Pocket TTS (see pocket.js),
//            by the voice picked; each downloaded once.
// The models take hundreds of MB, so they are loaded only when someone can
// hear them and unloaded again when nobody is here any more (presence.js) or
// after a while without speech (voice.unloadAfterMinutes).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { paths, ensureDir } from '../config.js';
import { logger } from '../log.js';
import { WorkerEngine } from './worker-engine.js';
import { spellOutGerman } from './speech.js';
import { tr } from '../../web/js/i18n.js';
import { POCKET_SIZE, POCKET_VOICES, PocketEngine, installPocket, isPocketInstalled, pocketAvailable, removePocket } from './pocket.js';
import { DEFAULT_GERMAN_VOICE, GERMAN_VOICES, SUPERTONIC_SIZE, SupertonicEngine, installSupertonic, isSupertonicInstalled, removeSupertonic, supertonicAvailable } from './supertonic.js';

const log = logger('tts');
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const MODEL_REVISION = '1939ad2a8e416c0acfeecc08a694d14ef25f2231'; // never a newer one unseen

const KOKORO_WORKER = fileURLToPath(new URL('./kokoro-worker.js', import.meta.url));
const KOKORO_LOAD_TIMEOUT = 30 * 60_000; // the first time it is downloaded with that
const KOKORO_SYNTH_TIMEOUT = 60_000;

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

/** The German models. Pocket TTS loads one voice at a time, Supertonic all of them. */
const GERMAN_MODELS = {
  pocket: { name: 'Pocket TTS', size: POCKET_SIZE, available: pocketAvailable, installed: isPocketInstalled, install: installPocket, remove: removePocket, load: (voice) => PocketEngine.load(voice), loadedAs: (voice) => `pocket ${voice}` },
  supertonic: { name: 'Supertonic', size: SUPERTONIC_SIZE, available: supertonicAvailable, installed: isSupertonicInstalled, install: installSupertonic, remove: removeSupertonic, load: () => SupertonicEngine.load(), loadedAs: () => 'supertonic' },
};
const modelOf = (voice) => (Object.hasOwn(POCKET_VOICES, voice) ? 'pocket' : 'supertonic');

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
    this.tts = null; // Kokoro: a WorkerEngine
    this.loading = null;
    this.loadingGeneration = 0; // the `generation` it was started in
    this.loadedDtype = null;
    this.error = null;
    this.german = null; // the loaded German voice
    this.germanAs = null; // which one it is
    this.germanLoading = null;
    this.germanGeneration = 0;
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
    if (Object.hasOwn(POCKET_VOICES, id) && pocketAvailable()) return id;
    return Object.hasOwn(GERMAN_VOICES, id) ? id : DEFAULT_GERMAN_VOICE;
  }

  /** The model the German voice belongs to. */
  get germanModel() {
    return GERMAN_MODELS[modelOf(this.germanVoice)];
  }

  /** Whether Vicar's own voice speaks this language right now (else the browser's voice steps in). */
  canSpeak(lang = this.language) {
    if (lang === 'en') return true;
    if (lang === 'de') return this.germanModel.available() && this.germanModel.installed();
    return false;
  }

  status() {
    const german = this.language === 'de';
    return {
      engine: this.config.engine,
      ready: Boolean(german ? this.german?.alive && this.germanAs === this.germanModel.loadedAs(this.germanVoice) : this.tts?.alive),
      loading: Boolean(german ? this.germanLoading : this.loading),
      error: german ? this.germanError : this.error,
      voices: KOKORO_VOICES,
      german: {
        name: this.germanModel.name,
        available: this.germanModel.available(),
        installed: this.germanModel.installed(),
        size: this.germanModel.size,
        voice: this.germanVoice,
        voices: [
          ...(pocketAvailable() ? Object.entries(POCKET_VOICES).map(([id, v]) => ({ id, model: 'pocket', ...v })) : []),
          ...Object.entries(GERMAN_VOICES).map(([id, v]) => ({ id, model: 'supertonic', female: v.female, n: v.n })),
        ],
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
    // Another voice, picked before, or one that was unloaded while it loads: neither is of use.
    while (this.germanLoading && (this.germanGeneration !== this.generation || this.germanLoadingAs !== this.germanModel.loadedAs(this.germanVoice))) await this.germanLoading.catch(() => {});
    if (this.germanLoading) return this.germanLoading;
    const voice = this.germanVoice;
    const model = this.germanModel;
    const as = model.loadedAs(voice);
    if (this.german?.alive && this.germanAs === as) return this.german;
    this.german?.dispose();
    this.german = null;
    this.germanLoadingAs = as;
    const generation = (this.germanGeneration = this.generation);
    this.germanLoading = (async () => {
      await null; // one that fails at once must not end before it is noted above, or it is never forgotten
      try {
        if (!model.available()) throw new Error(tr('The German voice needs the optional packages; run "npm install" again.'));
        const started = Date.now();
        const engine = await model.load(voice);
        if (generation !== this.generation) {
          engine.dispose();
          throw new Error('The voice model was unloaded while loading');
        }
        this.german = engine;
        this.germanAs = as;
        this.germanError = null;
        log.info(`German voice (${as}) ready in ${Date.now() - started} ms`);
        return engine;
      } catch (err) {
        if (generation === this.generation) {
          this.germanError = err.message;
          log.warn(`German voice unavailable: ${err.message}`);
        }
        throw err;
      } finally {
        this.germanLoading = null;
      }
    })();
    return this.germanLoading;
  }

  async loadKokoro() {
    this.armIdle();
    while (this.loading && this.loadingGeneration !== this.generation) await this.loading.catch(() => {}); // unloaded while it loads: of no use
    const dtype = this.config.dtype || 'fp32';
    if (this.tts?.alive && this.loadedDtype === dtype) return this.tts;
    if (this.loading) return this.loading;
    this.tts?.dispose();
    this.tts = null;
    const generation = (this.loadingGeneration = this.generation);
    this.loading = (async () => {
      let engine = null;
      await null; // as in loadGerman
      try {
        ensureDir(paths.kokoroDir);
        keepKokoro(path.join(paths.kokoroDir, MODEL_ID));
        const started = Date.now();
        const threads = Math.max(1, Math.min(os.cpus().length, 4));
        engine = new WorkerEngine(KOKORO_WORKER, 'voice');
        await engine.request({ type: 'load', model: MODEL_ID, revision: MODEL_REVISION, dtype, threads, cacheDir: paths.kokoroDir }, KOKORO_LOAD_TIMEOUT);
        // Unloaded (or the precision changed) while loading.
        if (generation !== this.generation) throw new Error('The voice model was unloaded while loading');
        this.tts = engine;
        this.loadedDtype = dtype;
        this.error = null;
        log.info(`Kokoro ${dtype} ready in ${Date.now() - started} ms`);
        return this.tts;
      } catch (err) {
        engine?.dispose();
        if (generation === this.generation) {
          this.error = err.message;
          log.warn(`Kokoro unavailable: ${this.error}`);
        }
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
   * `onAudio(pcm, sampleRate)` gets the same sound as soon as it is there: in
   * pieces from a voice that streams, else in one.
   */
  synth(text, { stale, onAudio } = {}) {
    const job = this.chain.then(async () => {
      if (stale?.()) return null;
      const whole = (audio) => {
        onAudio?.(audio.pcm, audio.sampleRate);
        return audio;
      };
      if (this.language === 'de') {
        const engine = await this.loadGerman();
        const options = { voice: this.germanVoice, speed: this.config.speed };
        const words = spellOutGerman(text);
        if (engine instanceof PocketEngine) return engine.synth(words, { ...options, stale, onAudio: (pcm) => onAudio?.(pcm, 24000) });
        return whole(await engine.synth(words, options));
      }
      const tts = await this.loadKokoro();
      const { voice, speed } = this.config;
      return whole(await tts.request({ type: 'synth', text, voice: voice || 'af_heart', speed: Number(speed) || 1 }, KOKORO_SYNTH_TIMEOUT));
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

  /** Nobody is here any more: free the memory once the queued sentences are done, unless someone came back (`needed()`). */
  release(needed = () => false) {
    return this.chain.then(() => {
      if (needed()) return;
      if (this.tts || this.loading || this.german || this.germanLoading) log.info('unloading the voice, nobody is here');
      this.unload();
    });
  }

  /** Free the models' memory; the next sentence loads what it needs again. */
  unload() {
    clearTimeout(this.idleTimer);
    this.generation += 1;
    this.tts?.dispose();
    this.tts = null;
    this.loadedDtype = null;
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
    if (!this.germanModel.available() || this.germanModel.installed()) return;
    log.info('German is on: fetching the German voice');
    this.installGermanVoice().catch(() => {});
  }

  installGermanVoice() {
    if (this.installing) return this.installing;
    const model = this.germanModel;
    this.install = { done: 0, total: model.size };
    this.emit('status');
    this.installing = model.install({
      onProgress: (p) => {
        this.install = p;
        this.emit('progress', this.install);
      },
    })
      .then(() => {
        log.info(`installed the German voice (${model.name})`);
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
        if (this.germanModel !== model) this.ensureGermanVoice(); // picked meanwhile
      });
    return this.installing;
  }

  removeGermanVoice() {
    if (this.installing) throw new Error(tr('The voice is downloading right now.'));
    this.german?.dispose();
    this.german = null;
    this.germanModel.remove();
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
