// German speech with Piper voices: small VITS models (ONNX) that run on the
// CPU far faster than real time. The voices offered here are trained on CC0
// recordings (Thorsten Müller's Thorsten-Voice and the Kerstin dataset).
//
// Text becomes phonemes with eSpeak NG, compiled to WebAssembly together with
// piper-phonemize (@diffusionstudio/piper-wasm): the same phonemizer the
// voices were trained with, so no system package is needed on any platform.
// ONNX Runtime (onnxruntime-node, also used by Kokoro) turns the phoneme ids
// into 16-bit audio.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { paths, ensureDir } from '../config.js';

const require = createRequire(import.meta.url);

// A fixed revision of rhasspy/piper-voices; every file is checked against its
// SHA-256 after the download.
export const PIPER_REVISION = '58a8b9408e89ae616f72cdef2df05ebce43aa58d';
const BASE = `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_REVISION}/`;

export const PIPER_VOICES = {
  'thorsten-medium': {
    lang: 'de',
    label: 'Thorsten (male)',
    file: 'de/de_DE/thorsten/medium/de_DE-thorsten-medium',
    size: 63221984,
    sha256: { onnx: 'fd270eb3d1ebf91d763f8a0f949b1b1bebdfefaea18c3aaf8577dd34536e064f', json: 'e5bb7410dcbbcc0be6f4544f6bc66612b315ab5cb3099ec44bb46d860bc7cca9' },
  },
  'thorsten-high': {
    lang: 'de',
    label: 'Thorsten, finest (male, slower)',
    file: 'de/de_DE/thorsten/high/de_DE-thorsten-high',
    size: 113895201,
    sha256: { onnx: '9df1c43c61149ef9b39e618e2b861fbe41e1fcea9390b2dac62e8761573ea4f1', json: '6de734444e4c3f9e33b7ebe2746dbc19b71e85f613e79c65acf623200b99a76a' },
  },
  'kerstin-low': {
    lang: 'de',
    label: 'Kerstin (female, plainer)',
    file: 'de/de_DE/kerstin/low/de_DE-kerstin-low',
    size: 63104526,
    sha256: { onnx: 'd352a7641892cebf2903859af94e9ba81a141110215fe3943bcda7f7da401b7a', json: '56e708556b7b9b7a53c4f8957e021421e69f11a600962bba554cffbe72cf2d47' },
  },
};

export const DEFAULT_GERMAN_VOICE = 'thorsten-medium';

export function piperDir() {
  return path.join(paths.voiceDir, 'piper');
}

export function voiceFiles(id) {
  const name = path.basename(PIPER_VOICES[id].file);
  return { onnx: path.join(piperDir(), `${name}.onnx`), json: path.join(piperDir(), `${name}.onnx.json`) };
}

export function isVoiceInstalled(id) {
  if (!PIPER_VOICES[id]) return false;
  const f = voiceFiles(id);
  return fs.existsSync(f.onnx) && fs.existsSync(f.json);
}

export function removeVoice(id) {
  if (!PIPER_VOICES[id]) return;
  const f = voiceFiles(id);
  fs.rmSync(f.onnx, { force: true });
  fs.rmSync(f.json, { force: true });
}

/** Whether the phonemizer and ONNX Runtime are installed (optional npm packages). */
export function piperAvailable() {
  try {
    require.resolve('@diffusionstudio/piper-wasm/build/piper_phonemize.js');
    require.resolve('onnxruntime-node');
    return true;
  } catch {
    return false;
  }
}

/**
 * Download a voice (model and its settings), checking both files.
 * onProgress({ done, total }).
 */
export async function installVoice(id, { onProgress = () => {}, signal } = {}) {
  const v = PIPER_VOICES[id];
  if (!v) throw new Error(`Unknown voice "${id}"`);
  if (isVoiceInstalled(id)) return;
  ensureDir(piperDir());
  const f = voiceFiles(id);
  await download(`${BASE}${v.file}.onnx.json`, f.json, { sha256: v.sha256.json, signal });
  try {
    await download(`${BASE}${v.file}.onnx`, f.onnx, { sha256: v.sha256.onnx, signal, total: v.size, onProgress });
  } catch (err) {
    fs.rmSync(f.json, { force: true });
    throw err;
  }
}

async function download(url, file, { sha256, signal, total = 0, onProgress = () => {} }) {
  const part = `${file}.part`;
  try {
    const res = await fetch(url, { redirect: 'follow', signal });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    total = Number(res.headers.get('content-length')) || total;
    const hash = crypto.createHash('sha256');
    let done = 0;
    let last = 0;
    const counter = new TransformStream({
      transform(chunk, ctrl) {
        hash.update(chunk);
        done += chunk.byteLength;
        if (Date.now() - last > 300) {
          last = Date.now();
          onProgress({ done, total });
        }
        ctrl.enqueue(chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), fs.createWriteStream(part, { mode: 0o600 }), { signal });
    const got = hash.digest('hex');
    if (got !== sha256) throw new Error(`${path.basename(file)} does not match its checksum; the download was damaged or changed.`);
    fs.renameSync(part, file);
    onProgress({ done: total || done, total: total || done });
  } finally {
    fs.rmSync(part, { force: true });
  }
}

// --- phonemes ---------------------------------------------------------------------

let phonemizer = null;

/** eSpeak NG via piper-phonemize (WebAssembly), loaded once. */
async function loadPhonemizer() {
  phonemizer ??= (async () => {
    const entry = require.resolve('@diffusionstudio/piper-wasm/build/piper_phonemize.js');
    const create = require(entry);
    const dir = path.dirname(entry);
    const out = [];
    const mod = await create({
      print: (line) => out.push(line),
      printErr: () => {},
      locateFile: (name) => path.join(dir, name),
    });
    return {
      /** Phonemes (one string per symbol) for the text, sentence punctuation included. */
      phonemes(text, voice) {
        out.length = 0;
        mod.callMain(['-l', voice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
        const result = [];
        for (const line of out.splice(0)) {
          try {
            result.push(...(JSON.parse(line).phonemes ?? []));
          } catch {
            /* not a result line */
          }
        }
        return result;
      },
    };
  })().catch((err) => {
    phonemizer = null;
    throw err;
  });
  return phonemizer;
}

/** Piper's input: BOS, then each phoneme followed by a pad, then EOS. */
export function phonemeIds(phonemes, idMap) {
  const ids = [...idMap['^'], ...idMap['_']];
  for (const p of phonemes) {
    const id = idMap[p];
    if (id) ids.push(...id, ...idMap['_']);
  }
  ids.push(...idMap['$']);
  return ids;
}

// --- synthesis ------------------------------------------------------------------------

/** One loaded voice. */
export class PiperVoice {
  static async load(id) {
    if (!isVoiceInstalled(id)) throw new Error(`The voice "${id}" is not downloaded yet.`);
    const ort = require('onnxruntime-node');
    const f = voiceFiles(id);
    const config = JSON.parse(fs.readFileSync(f.json, 'utf8'));
    const threads = Math.max(1, Math.min(os.cpus().length, 4));
    const session = await ort.InferenceSession.create(f.onnx, { intraOpNumThreads: threads, interOpNumThreads: 1 });
    return new PiperVoice(id, ort, session, config, await loadPhonemizer());
  }

  constructor(id, ort, session, config, phonemizer) {
    this.id = id;
    this.ort = ort;
    this.session = session;
    this.config = config;
    this.phonemizer = phonemizer;
  }

  get sampleRate() {
    return this.config.audio?.sample_rate ?? 22050;
  }

  /** @returns {Promise<{pcm: Int16Array, sampleRate: number}>} */
  async synth(text, { speed = 1 } = {}) {
    const { ort, config } = this;
    const phonemes = this.phonemizer.phonemes(text, config.espeak?.voice ?? 'de');
    const ids = phonemeIds(phonemes, config.phoneme_id_map);
    const inf = config.inference ?? {};
    const feeds = {
      input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
      scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / (Number(speed) || 1), inf.noise_w ?? 0.8]), [3]),
    };
    if ((config.num_speakers ?? 1) > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
    const { output } = await this.session.run(feeds);
    const f = output.data;
    const pcm = new Int16Array(f.length);
    for (let i = 0; i < f.length; i++) {
      const s = Math.max(-1, Math.min(1, f[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return { pcm, sampleRate: this.sampleRate };
  }

  async dispose() {
    await this.session.release?.().catch?.(() => {});
  }
}
