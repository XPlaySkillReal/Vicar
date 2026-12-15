// Speech-to-text with Kroko ASR (streaming, on-device, by Banafo).
//
// Vicar runs the Kroko WebSocket server as a sidecar process if it was
// installed with `npm run setup:voice`, or connects to an external one
// (settings.voice.stt.krokoUrl). Audio protocol: binary frames of mono
// 16 kHz 32-bit float PCM (at most 4 s each); the server answers every chunk
// with JSON { type: "partial" | "final", text, ... }.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { paths } from '../config.js';
import { logger } from '../log.js';

const log = logger('kroko');
const PORT = Number(process.env.VICAR_KROKO_PORT ?? 6016);

export const KROKO_MODELS = {
  en: 'Kroko-EN-Community-64-L-Streaming-001.data',
  de: 'Kroko-DE-Community-64-L-Streaming-001.data',
  fr: 'Kroko-FR-Community-64-L-Streaming-001.data',
  es: 'Kroko-ES-Community-64-L-Streaming-001.data',
  it: 'Kroko-IT-Community-64-L-Streaming-001.data',
  nl: 'Kroko-NL-Community-64-L-Streaming-001.data',
  pt: 'Kroko-PT-Community-64-L-Streaming-001.data',
  sv: 'Kroko-SV-Community-64-L-Streaming-001.data',
  tr: 'Kroko-TR-Community-64-L-Streaming-001.data',
  he: 'Kroko-IW-Community-64-L-Streaming-001.data',
};

export const KROKO_MODEL_BASE = 'https://huggingface.co/Banafo/Kroko-ASR/resolve/main/';

export const krokoPaths = {
  bin: path.join(paths.krokoDir, 'bin', 'kroko-onnx-online-websocket-server'),
  lib: path.join(paths.krokoDir, 'lib'),
  models: path.join(paths.krokoDir, 'models'),
};

export class KrokoService extends EventEmitter {
  constructor({ settings }) {
    super();
    this.settings = settings;
    this.child = null;
    this.childLang = null;
    this.starting = null;
    this.error = null;
  }

  get config() {
    return this.settings.get().voice.stt;
  }

  modelPath(lang = this.config.language) {
    return path.join(krokoPaths.models, KROKO_MODELS[lang] ?? KROKO_MODELS.en);
  }

  installed(lang = this.config.language) {
    return fs.existsSync(krokoPaths.bin) && fs.existsSync(this.modelPath(lang));
  }

  status() {
    const external = Boolean(this.config.krokoUrl);
    return {
      engine: 'kroko',
      external,
      installed: external || this.installed(),
      installedLanguages: Object.keys(KROKO_MODELS).filter((l) => fs.existsSync(this.modelPath(l))),
      running: external || Boolean(this.child),
      error: this.error,
    };
  }

  url() {
    return this.config.krokoUrl || `ws://127.0.0.1:${PORT}`;
  }

  /** Make sure a server is reachable; start the sidecar if needed. */
  async ensure() {
    if (this.config.krokoUrl) return;
    const lang = this.config.language;
    if (this.child && this.childLang === lang) return;
    if (this.starting) return this.starting;
    this.starting = this.startSidecar(lang).finally(() => (this.starting = null));
    return this.starting;
  }

  async startSidecar(lang) {
    this.stop();
    if (!this.installed(lang)) {
      this.error = `Kroko is not installed for "${lang}". Run: npm run setup:voice -- --stt-lang ${lang}`;
      throw new Error(this.error);
    }
    const args = [`--model=${this.modelPath(lang)}`, `--port=${PORT}`, '--rule2-min-trailing-silence=0.9'];
    log.info(`starting Kroko (${lang}) on port ${PORT}`);
    const child = spawn(krokoPaths.bin, args, {
      env: { ...process.env, LD_LIBRARY_PATH: [krokoPaths.lib, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.childLang = lang;
    let tail = '';
    const keep = (d) => (tail = (tail + d).slice(-1500));
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('close', (code) => {
      if (this.child === child) {
        this.child = null;
        this.error = `Kroko exited (${code}): ${tail.trim().split('\n').pop() ?? ''}`;
        log.warn(this.error);
        this.emit('status');
      }
    });
    // Wait until the WebSocket port accepts connections.
    const started = Date.now();
    while (Date.now() - started < 30000) {
      if (!this.child) throw new Error(this.error ?? 'Kroko failed to start');
      if (await canConnect(this.url())) {
        this.error = null;
        this.emit('status');
        return;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('Kroko did not come up within 30 s');
  }

  stop() {
    this.child?.kill();
    this.child = null;
  }

  /** Open a recognition stream. Emits 'partial' (text), 'final' (text), 'error', 'close'. */
  async openStream() {
    await this.ensure();
    const stream = new EventEmitter();
    const ws = new WebSocket(this.url());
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
    stream.silence = (seconds) => stream.write(new Float32Array(Math.round(16000 * seconds)));
    stream.close = () => ws.close();
    return stream;
  }
}

function canConnect(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const done = (ok) => {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      resolve(ok);
    };
    ws.once('open', () => done(true));
    ws.once('error', () => done(false));
    setTimeout(() => done(false), 1500);
  });
}
