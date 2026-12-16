// Text-to-speech with Kokoro-82M (Apache-2.0 weights) running on the CPU via
// ONNX Runtime (kokoro-js). 24 kHz output. fp32 runs about 2x faster than
// real time on a small x86 server; q8 needs less RAM but is slower there.
// The model takes hundreds of MB, so it is loaded only when someone can hear
// it and unloaded again after a while without speech (voice.unloadAfterMinutes).

import os from 'node:os';
import { paths, ensureDir } from '../config.js';
import { logger } from '../log.js';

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

export class TtsService {
  constructor({ settings }) {
    this.settings = settings;
    this.tts = null;
    this.loading = null;
    this.loadedDtype = null;
    this.error = null;
    this.chain = Promise.resolve();
    this.idleTimer = null;
    this.generation = 0;
  }

  get config() {
    return this.settings.get().voice.tts;
  }

  status() {
    return {
      engine: this.config.engine,
      ready: Boolean(this.tts),
      loading: Boolean(this.loading),
      error: this.error,
      voices: KOKORO_VOICES,
    };
  }

  async load() {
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
      const tts = await this.load();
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
        if (this.tts || this.loading) log.info(`unloading Kokoro after ${minutes} minutes without speech`);
        this.unload();
      });
    }, minutes * 60_000);
    this.idleTimer.unref?.();
  }

  /** Free the model's memory; the next sentence loads it again. */
  unload() {
    clearTimeout(this.idleTimer);
    this.generation += 1;
    const model = this.tts?.model;
    this.tts = null;
    this.loadedDtype = null;
    model?.dispose?.().catch?.(() => {});
  }
}
