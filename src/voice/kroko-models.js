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
import { paths, ensureDir } from '../config.js';
import { download } from './download.js';

// Two community models for most languages, about equally big: "fast"
// (64-frame chunks, the words show up sooner while you talk) and "accurate"
// (128-frame chunks, more context per step, words show up about a second
// later). Keys: "de" for fast, "de-accurate". Swedish has only the fast one.
const CODES = { en: 'EN', de: 'DE', fr: 'FR', es: 'ES', it: 'IT', nl: 'NL', pt: 'PT', sv: 'SV', tr: 'TR', he: 'IW' };
const NO_ACCURATE = new Set(['sv']);

export const KROKO_MODELS = Object.fromEntries([
  ...Object.entries(CODES).map(([lang, code]) => [lang, `Kroko-${code}-Community-64-L-Streaming-001.data`]),
  ...Object.entries(CODES)
    .filter(([lang]) => !NO_ACCURATE.has(lang))
    .map(([lang, code]) => [`${lang}-accurate`, `Kroko-${code}-Community-128-L-Streaming-001.data`]),
]);

export const KROKO_VARIANTS = ['fast', 'accurate'];

/** The model to use for a language and a choice ("fast" | "accurate"); fast where there is no other. */
export function modelKey(lang, variant) {
  const accurate = `${lang}-accurate`;
  return variant === 'accurate' && KROKO_MODELS[accurate] ? accurate : lang;
}

// A fixed revision; every file is checked against its SHA-256 after the download.
export const KROKO_REVISION = 'd45212aeb212dd66083dd22710c9954f40ff8cc1';
export const KROKO_MODEL_BASE = `https://huggingface.co/Banafo/Kroko-ASR/resolve/${KROKO_REVISION}/`;
export const KROKO_SHA256 = {
  en: '59a1e64cfbe33d35096f69056c484f02778a5d2c0c95016d3e2948588fc72e9c',
  'en-accurate': '095f7ea4bd879b4308b6b6a4db47e3993c38f863a593fa61fd5586798e514fc1',
  de: '0013d4b3e1216b4e0c15f18f345aa58ca8bb2cdbeff7a7d55a513f6b400862a5',
  'de-accurate': '8d39babf998aba69446b1c1e3ac780bf5f90887ad95b0d60eb4bd79d63998462',
  fr: '1af97abc84f28c6765e50d62307d1ac477b50e7fc2e62d6704d6288e7c863d80',
  'fr-accurate': '40e7a7b949f4ea44d00ae6206023407eaaab9fd04835503ec6d54f99635ce82f',
  es: '7b28a828ce99c8053fc6d1d44acb9ff7f2597ae878b565a2609337170ac1f240',
  'es-accurate': '948747a3da9306f2b7e129620461adf41dccf0487575c8897f065d54d23ad015',
  it: 'e74cd91f89970639476353cfb7ba5044da10e36d8fb99c3a7a41c8b7c253726d',
  'it-accurate': '5ca623167ca622f2cf4b2f2eecf4442024f7a1ddf98555491424d51c9b5a18d5',
  nl: 'df37f612613d3e18ee339df8a24c196f0990e5889d725ea8160acc8f65504182',
  'nl-accurate': '14d5e6b84a917125c813972bd034089b2b491729472ac7e55e6146abf2f2ba4e',
  pt: '36c4a92f25c9243cbd8f007cfc624b09986debf2919a1e397891e62e063d0e61',
  'pt-accurate': 'ae56d9fb9ade6363f11848b5e17126fe272c10e2d0c8a894a2bca8c66c3448be',
  sv: 'e987a6909225c7fe939f75dcfbce8f387bd607b1da6849b5f4f6b2cde44afa6d',
  tr: '2f75336ba36b2464bcf062f7f6c8611fe2539cab17351ed7ed4ee1a03ed437a4',
  'tr-accurate': '7db516729a65f5893f746512eea7846dbc8e9f089e9e583057a70f6b68794732',
  he: '1a3542a9cba5e80b73b94815cba3cae4567565c37015cc2aeeaa5c59afcacdaf',
  'he-accurate': '373d6464f0bd39a3fc4d73fe9e416711885605663b99ff54b03a9dcc946f2686',
};
export const KROKO_MODEL_SIZE = 156e6; // every community model is about this big

const PARTS = ['encoder.onnx', 'decoder.onnx', 'joiner.onnx', 'tokens.txt'];

export function modelDir(key) {
  return path.join(paths.krokoDir, 'models', key);
}

export function modelFiles(key) {
  const dir = modelDir(key);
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

export function isInstalled(key) {
  return fs.existsSync(modelFiles(key).info);
}

/** Keys of the models on this machine. */
export function installedModels() {
  return Object.keys(KROKO_MODELS).filter(isInstalled);
}

export function removeModel(key) {
  if (!KROKO_MODELS[key]) throw new Error(`Unknown Kroko model "${key}"`);
  fs.rmSync(modelDir(key), { recursive: true, force: true });
}

/**
 * Download a community model (by key: "de", "de-accurate") and unpack it.
 * onProgress({ phase: 'download' | 'unpack', done, total }).
 */
export async function installModel(key, { onProgress = () => {}, signal } = {}) {
  const file = KROKO_MODELS[key];
  if (!file) throw new Error(`No Kroko model "${key}". Available: ${Object.keys(KROKO_MODELS).join(', ')}`);
  if (isInstalled(key)) return readInfo(key);

  const staging = path.join(paths.krokoDir, 'downloads');
  ensureDir(staging);
  const dataFile = path.join(staging, file);
  try {
    let total = KROKO_MODEL_SIZE;
    await download(KROKO_MODEL_BASE + file, dataFile, { sha256: KROKO_SHA256[key], signal, onProgress: (done, size) => onProgress({ phase: 'download', done, total: (total = size || total) }) });
    onProgress({ phase: 'download', done: total, total });
    onProgress({ phase: 'unpack', done: 0, total: 1 });
    const info = await unpack(dataFile, modelDir(key));
    onProgress({ phase: 'unpack', done: 1, total: 1 });
    return info;
  } finally {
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

export function readInfo(key) {
  try {
    return JSON.parse(fs.readFileSync(modelFiles(key).info, 'utf8'));
  } catch {
    return null;
  }
}
