// Text-to-speech with Kokoro-82M (Apache-2.0 weights) running on the CPU via
// ONNX Runtime (kokoro-js). 24 kHz output. fp32 runs about 2x faster than
// real time on a small x86 server; q8 needs less RAM but is slower there.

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
    if (this.tts && this.loadedDtype === dtype) return this.tts;
    if (this.loading) return this.loading;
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

  /** Synthesize one sentence. Calls are serialized; returns { pcm: Int16Array, sampleRate }. */
  synth(text) {
    const job = this.chain.then(async () => {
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

  unload() {
    this.tts = null;
    this.loadedDtype = null;
  }
}
