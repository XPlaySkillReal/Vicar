// Speech-to-text with Kroko ASR (streaming, on-device, by Banafo).
//
// By default the recognizer runs right where Vicar runs, on a server or on
// your own PC: Vicar downloads a Kroko community model, unpacks it and runs
// it with sherpa-onnx (prebuilt for Linux, macOS and Windows) in a child
// process. Audio never leaves the machine.
//
// With a second pass (parakeet.js) a finished segment is written again by a
// larger model before it goes out as final; until then Kroko's words stand.
//
// Alternatively, settings.voice.stt.krokoUrl points at an external Kroko
// WebSocket server. Its protocol: binary frames of mono 16 kHz float32 PCM;
// the server answers with JSON { type: "partial" | "final", text }.

import os from 'node:os';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { logger } from '../log.js';
import { KROKO_MODELS, KROKO_MODEL_SIZE, installModel, installedModels, isInstalled, modelFiles, modelKey, removeModel } from './kroko-models.js';
import { worthSecondPass } from './parakeet.js';
import { fixNames } from './speech.js';
import { tr } from '../../web/js/i18n.js';

export { KROKO_MODELS, KROKO_VARIANTS } from './kroko-models.js';

const log = logger('kroko');
const WORKER = fileURLToPath(new URL('./kroko-worker.js', import.meta.url));
const LOAD_TIMEOUT = 90_000;

/** Is the sherpa-onnx runtime (with a build for this platform) installed? */
function engineAvailable() {
  const require = createRequire(import.meta.url);
  const platform = process.platform === 'win32' ? 'win' : process.platform;
  try {
    require.resolve('sherpa-onnx-node');
    require.resolve(`sherpa-onnx-${platform}-${process.arch}`);
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: tr('The speech engine has no build for {platform} here. Run "npm install" again, or use an external Kroko server.', { platform: `${process.platform}-${process.arch}` }),
    };
  }
}

/** Segments that wait for the second pass, and what is being said right now. */
function liveText(s) {
  return [...s.waiting, s.partial].filter(Boolean).join(' ');
}

export class KrokoService extends EventEmitter {
  /** `needed()`: whether anyone is here to talk; else nothing is loaded in advance. */
  constructor({ settings, secondPass = null, needed = () => true }) {
    super();
    this.needed = needed;
    this.settings = settings;
    this.secondPass = secondPass; // ParakeetService
    this.child = null;
    this.childKey = null; // the model it runs: "de", "de-accurate"
    this.loading = null;
    this.error = null;
    this.install = null; // { lang: model key, phase, done, total }
    this.installing = null;
    this.nextId = 1;
    this.streams = new Map(); // id -> emitter
    this.idleTimer = null;
  }

  get config() {
    return this.settings.get().voice.stt;
  }

  /** The model for the language you speak and the model you picked. */
  get modelKey() {
    return modelKey(this.config.language, this.config.model);
  }

  status() {
    const external = Boolean(this.config.krokoUrl);
    const engine = engineAvailable();
    return {
      engine: 'kroko',
      external,
      available: external || engine.ok,
      installed: external || (engine.ok && isInstalled(this.modelKey)),
      model: this.modelKey,
      models: Object.keys(KROKO_MODELS),
      installedModels: installedModels(),
      running: external || Boolean(this.child && !this.loading),
      loading: Boolean(this.loading),
      install: this.install,
      modelSize: KROKO_MODEL_SIZE,
      host: os.hostname(),
      error: this.error ?? (external || engine.ok ? null : engine.reason),
    };
  }

  // --- models -----------------------------------------------------------------

  /** Download and unpack a model, by key ("de", "de-accurate"); one at a time. */
  async download(lang) {
    if (!KROKO_MODELS[lang]) throw new Error(`No Kroko model "${lang}"`);
    if (this.installing) {
      if (this.install?.lang === lang) return this.installing;
      throw new Error(`Already downloading the ${this.install?.lang} model`);
    }
    this.install = { lang, phase: 'download', done: 0, total: KROKO_MODEL_SIZE };
    this.emit('status');
    this.installing = installModel(lang, {
      onProgress: (p) => {
        this.install = { lang, ...p };
        this.emit('progress', this.install);
      },
    })
      .then((info) => {
        log.info(`installed Kroko model for ${lang}`);
        this.error = null;
        return info;
      })
      .catch((err) => {
        log.warn(`model download for ${lang} failed: ${err.message}`);
        this.error = tr('Download failed: {error}', { error: err.message });
        throw err;
      })
      .finally(() => {
        this.install = null;
        this.installing = null;
        this.emit('status');
        if (lang === this.modelKey) this.warm();
      });
    return this.installing;
  }

  remove(key) {
    if (this.childKey === key) this.stop();
    removeModel(key);
    this.emit('status');
  }

  // --- local recognizer ---------------------------------------------------------

  /** Load the recognizer in the background so the first utterance is fast. */
  warm() {
    if (!this.needed()) return;
    if (this.config.engine !== 'kroko' || this.config.krokoUrl) return;
    if (!isInstalled(this.modelKey) || !engineAvailable().ok) return;
    this.ensure().catch(() => {});
  }

  /**
   * Stop the recognizer after voice.unloadAfterMinutes without an open
   * stream; it uses a few hundred MB and loads again in seconds.
   */
  armIdle() {
    clearTimeout(this.idleTimer);
    const minutes = Number(this.settings.get().voice.unloadAfterMinutes ?? 15);
    if (!(minutes > 0)) return;
    this.idleTimer = setTimeout(() => {
      if (!this.child || this.streams.size > 0) return;
      log.info(`stopping Kroko after ${minutes} minutes without speech`);
      this.stop();
      this.emit('status');
    }, minutes * 60_000);
    this.idleTimer.unref?.();
  }

  /** Make sure a recognizer for the current language and model is loaded. */
  async ensure() {
    if (this.config.krokoUrl) return;
    this.armIdle();
    const key = this.modelKey;
    if (this.child && this.childKey === key) return this.loading ?? undefined;
    return this.start(key);
  }

  start(lang) {
    this.stop();
    const engine = engineAvailable();
    if (!engine.ok) {
      this.error = engine.reason;
      return Promise.reject(new Error(this.error));
    }
    if (!isInstalled(lang)) {
      this.error = null;
      return Promise.reject(new Error(tr('The Kroko model for "{lang}" is not downloaded yet. Settings → Voice → Download.', { lang })));
    }
    log.info(`loading Kroko (${lang})`);
    const child = fork(WORKER, [], {
      serialization: 'advanced',
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, OMP_NUM_THREADS: '1' },
    });
    this.child = child;
    this.childKey = lang;
    let tail = '';
    const keep = (d) => (tail = (tail + d).slice(-1500));
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);

    this.loading = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(tr('The speech model took too long to load')));
        if (this.child === child) this.stop();
      }, LOAD_TIMEOUT);
      child.on('message', (msg) => {
        if (msg?.type === 'ready') {
          clearTimeout(timer);
          log.info(`Kroko (${lang}) ready in ${msg.ms} ms`);
          this.error = null;
          resolve();
        } else if (msg?.type === 'fatal') {
          clearTimeout(timer);
          this.error = tr('Speech model failed to load: {error}', { error: msg.message });
          reject(new Error(this.error));
        } else this.route(msg);
      });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        if (this.child !== child) return reject(new Error('Speech recognizer stopped')); // whoever still waits for it
        this.child = null;
        this.loading = null;
        if (signal !== 'SIGTERM') {
          const last = tail.trim().split('\n').pop() ?? '';
          this.error ??= `Speech recognizer stopped (${signal ?? code})${last ? `: ${last}` : ''}`;
          log.warn(this.error);
        }
        for (const [id, s] of this.streams) {
          s.emit('error', new Error(this.error ?? 'Speech recognizer stopped'));
          s.emit('close');
          this.streams.delete(id);
        }
        this.emit('status');
        reject(new Error(this.error ?? 'Speech recognizer stopped'));
      });
    }).finally(() => {
      if (this.child === child) this.loading = null;
      this.emit('status');
    });
    child.send({ type: 'load', files: modelFiles(lang), threads: Math.max(1, Math.min(os.cpus().length, 2)), rule2: 0.9 });
    this.emit('status');
    return this.loading;
  }

  route(msg) {
    const s = this.streams.get(msg?.id);
    if (!s) return;
    if (msg.type === 'partial') {
      s.partial = msg.text;
      s.emit('partial', liveText(s));
    } else if (msg.type === 'final') this.finalize(s, msg);
    else if (msg.type === 'error') s.emit('error', new Error(msg.message));
  }

  /** A segment is over: write it again if that helps, then hand it out, in the order spoken. */
  finalize(s, { id, text, audio, last }) {
    s.partial = '';
    const again = audio?.length && worthSecondPass(text) ? this.secondPass.transcribe(audio).catch((err) => log.warn(`second pass: ${err.message}`)) : null;
    const hand = (better) => {
      if (this.streams.get(id) !== s) return; // closed meanwhile
      if (last) this.streams.delete(id);
      s.emit('final', fixNames(better || text));
      if (last) s.emit('end');
    };
    if (!again && !s.waiting.length) return hand();
    s.waiting.push(text);
    s.emit('partial', liveText(s)); // the words stay in view meanwhile
    s.queue = s.queue
      .then(() => again)
      .then((better) => {
        s.waiting.shift();
        hand(better);
        if (s.waiting.length || s.partial) s.emit('partial', liveText(s));
      })
      .catch((err) => log.warn(err.message));
  }

  /** Nobody is here any more: give the memory back. */
  release() {
    if (!this.child) return;
    log.info('stopping Kroko, nobody is here');
    this.stop();
    this.emit('status');
  }

  stop() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = null;
    this.childKey = null;
    this.loading = null;
    if (child) child.kill('SIGTERM');
    for (const s of this.streams.values()) s.emit('close');
    this.streams.clear();
  }

  // --- streams ------------------------------------------------------------------

  /**
   * Open a recognition stream. The returned emitter fires 'partial' (text),
   * 'final' (text), 'error' and 'close', and has write(float32),
   * finish() (flush; resolves after the last 'final') and close().
   */
  async openStream() {
    if (this.config.krokoUrl) return this.openExternal();
    await this.ensure();
    const child = this.child;
    if (!child) throw new Error(this.error ?? 'Speech recognizer is not running');
    const id = this.nextId++;
    const stream = Object.assign(new EventEmitter(), { partial: '', waiting: [], queue: Promise.resolve() });
    this.streams.set(id, stream);
    const keepAudio = Boolean(this.secondPass?.active);
    if (keepAudio) this.secondPass.warm();
    stream.once('close', () => this.armIdle());
    stream.once('end', () => this.armIdle());
    child.send({ type: 'open', id, keepAudio, eager: this.settings.get().voice.mode === 'handsfree' });
    stream.write = (float32) => {
      if (this.streams.has(id) && child.connected) child.send({ type: 'audio', id, samples: new Float32Array(float32) });
    };
    // Flush the audio and end the stream; resolves once the last final is out.
    stream.finish = () =>
      new Promise((resolve) => {
        if (!this.streams.has(id) || !child.connected) return resolve();
        const timer = setTimeout(done, keepAudio ? 30_000 : 4000); // the second pass has its own limit
        function done() {
          clearTimeout(timer);
          stream.off('end', done);
          stream.off('close', done);
          resolve();
        }
        stream.once('end', done);
        stream.once('close', done);
        child.send({ type: 'finish', id });
      });
    stream.close = () => {
      if (!this.streams.delete(id)) return;
      if (child.connected) child.send({ type: 'close', id });
      stream.emit('close');
    };
    return stream;
  }

  /** Stream to an external Kroko WebSocket server. */
  async openExternal() {
    const stream = new EventEmitter();
    const ws = new WebSocket(this.config.krokoUrl);
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      const text = String(msg.text ?? '').trim();
      if (msg.type === 'final') stream.emit('final', text);
      else stream.emit('partial', text);
    });
    ws.on('error', (err) => stream.emit('error', err));
    ws.on('close', () => stream.emit('close'));
    stream.write = (float32) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(float32.buffer, float32.byteOffset, float32.byteLength));
    };
    // The server finalizes a segment after trailing silence.
    stream.finish = () =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 1600);
        stream.once('final', () => {
          clearTimeout(timer);
          resolve();
        });
        stream.write(new Float32Array(16000 * 1.2));
      });
    stream.close = () => ws.close();
    return stream;
  }
}
