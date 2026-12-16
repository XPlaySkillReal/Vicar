// Kroko community models: download from Hugging Face and unpack.
//
// A Kroko ".data" file is a small container: a little-endian u32 header
// length, a JSON header ({ id, type, free, language }), then four blocks,
// each a u32 length followed by the bytes: encoder.onnx, decoder.onnx,
// joiner.onnx and tokens.txt. Community models ("free": true) are not
// encrypted, so Vicar unpacks them once into plain files that sherpa-onnx
// loads on Linux, macOS and Windows alike.

import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { paths, ensureDir } from '../config.js';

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
export const KROKO_MODEL_SIZE = 156e6; // every community model is about this big

const PARTS = ['encoder.onnx', 'decoder.onnx', 'joiner.onnx', 'tokens.txt'];

export function modelDir(lang) {
  return path.join(paths.krokoDir, 'models', lang);
}

export function modelFiles(lang) {
  const dir = modelDir(lang);
  return {
    encoder: path.join(dir, 'encoder.onnx'),
    decoder: path.join(dir, 'decoder.onnx'),
    joiner: path.join(dir, 'joiner.onnx'),
    tokens: path.join(dir, 'tokens.txt'),
    info: path.join(dir, 'model.json'),
  };
}

/** sherpa-onnx settings for an unpacked model; the worker adds its endpoint rules. */
export function recognizerConfig(files, threads) {
  return {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
      tokens: files.tokens,
      numThreads: threads,
      provider: 'cpu',
      debug: 0,
    },
    decodingMethod: 'greedy_search',
  };
}

export function isInstalled(lang) {
  return fs.existsSync(modelFiles(lang).info);
}

export function installedLanguages() {
  return Object.keys(KROKO_MODELS).filter(isInstalled);
}

export function removeModel(lang) {
  if (!KROKO_MODELS[lang]) throw new Error(`Unknown language "${lang}"`);
  fs.rmSync(modelDir(lang), { recursive: true, force: true });
}

/**
 * Download the community model for `lang` and unpack it.
 * onProgress({ phase: 'download' | 'unpack', done, total }).
 */
export async function installModel(lang, { onProgress = () => {}, signal } = {}) {
  const file = KROKO_MODELS[lang];
  if (!file) throw new Error(`No Kroko model for "${lang}". Available: ${Object.keys(KROKO_MODELS).join(', ')}`);
  if (isInstalled(lang)) return readInfo(lang);

  const staging = path.join(paths.krokoDir, 'downloads');
  ensureDir(staging);
  const dataFile = path.join(staging, file);
  const partFile = dataFile + '.part';
  try {
    if (!fs.existsSync(dataFile)) {
      const res = await fetch(KROKO_MODEL_BASE + file, { redirect: 'follow', signal });
      if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || KROKO_MODEL_SIZE;
      let done = 0;
      let last = 0;
      const counter = new TransformStream({
        transform(chunk, ctrl) {
          done += chunk.byteLength;
          if (Date.now() - last > 300) {
            last = Date.now();
            onProgress({ phase: 'download', done, total });
          }
          ctrl.enqueue(chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), fs.createWriteStream(partFile), { signal });
      fs.renameSync(partFile, dataFile);
      onProgress({ phase: 'download', done: total, total });
    }
    onProgress({ phase: 'unpack', done: 0, total: 1 });
    const info = await unpack(dataFile, modelDir(lang));
    onProgress({ phase: 'unpack', done: 1, total: 1 });
    return info;
  } finally {
    fs.rmSync(partFile, { force: true });
    fs.rmSync(dataFile, { force: true });
  }
}

/** Unpack a Kroko .data container into encoder/decoder/joiner/tokens files. */
export async function unpack(dataFile, destDir) {
  const tmpDir = destDir + '.tmp';
  fs.rmSync(tmpDir, { recursive: true, force: true });
  ensureDir(tmpDir);
  const fh = await fs.promises.open(dataFile, 'r');
  try {
    const size = (await fh.stat()).size;
    const u32 = async (pos) => {
      const b = Buffer.alloc(4);
      const { bytesRead } = await fh.read(b, 0, 4, pos);
      if (bytesRead !== 4) throw new Error('Model file is truncated');
      return b.readUInt32LE(0);
    };
    const headerLen = await u32(0);
    if (headerLen > 65536) throw new Error('Not a Kroko model file');
    const hb = Buffer.alloc(headerLen);
    await fh.read(hb, 0, headerLen, 4);
    let header;
    try {
      header = JSON.parse(hb.toString('utf8'));
    } catch {
      throw new Error('Not a Kroko model file');
    }
    if (header.free !== true) throw new Error('This Kroko model is encrypted (Pro). Vicar only runs the free community models.');
    if (header.type && !['zipformer2', 'zipformer'].includes(header.type)) throw new Error(`Unsupported model type "${header.type}"`);

    let pos = 4 + headerLen;
    for (const part of PARTS) {
      const len = await u32(pos);
      pos += 4;
      if (pos + len > size) throw new Error('Model file is truncated');
      await pipeline(
        fs.createReadStream(null, { fd: fh.fd, start: pos, end: pos + len - 1, autoClose: false }),
        fs.createWriteStream(path.join(tmpDir, part)),
      );
      pos += len;
    }
    const info = { ...header, source: path.basename(dataFile), unpackedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(tmpDir, 'model.json'), JSON.stringify(info, null, 2));
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, destDir);
    return info;
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  } finally {
    await fh.close();
  }
}

export function readInfo(lang) {
  try {
    return JSON.parse(fs.readFileSync(modelFiles(lang).info, 'utf8'));
  } catch {
    return null;
  }
}
