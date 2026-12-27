// Another German voice to pick: Pocket TTS by Kyutai (weights CC BY 4.0), the German
// model of 100 million parameters. Kyutai's own program runs it (MIT, one file
// without Python): it is started with a port on this machine only and streams
// the sound while it is still being made, so Vicar begins to speak early.
//
// Everything is downloaded once, at fixed revisions and checked against its
// SHA-256; the program gets local paths only and loads nothing by itself.
// It has no speed setting (see stretch.js) and cannot read digits (see
// german-numbers.js).

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { paths, ensureDir } from '../config.js';
import { download } from './download.js';
import { spellOutGermanNumbers } from './german-numbers.js';
import { Stretcher, concat } from './stretch.js';

const LOAD_TIMEOUT = 60_000;
const SYNTH_TIMEOUT = 60_000;
const SAMPLE_RATE = 24000;
const WAV_HEADER = 44;

const PROGRAM = 'https://github.com/kyutai-labs/pocket-tts/releases/download/v4.0.1/pocket-tts-3.3.0-';
export const POCKET_PROGRAMS = {
  'linux-x64': ['x86_64-unknown-linux-gnu.tar.gz', 8641335, '9abff0aa138a804e44052952d8c3bdaae247fb267ca8f4b83fe178897d1a0559'],
  'linux-arm64': ['aarch64-unknown-linux-gnu.tar.gz', 8172287, '2b9a727bffd86ea6d73370d675cbd91a7db118f11b7f5a60343c2d5da12b187a'],
  'darwin-x64': ['x86_64-apple-darwin.tar.gz', 8376592, 'f04baa94d4fc47a689cc9f11ca2b0ba869dc002f9e78e15d387c6ecaeb1d654b'],
  'darwin-arm64': ['aarch64-apple-darwin.tar.gz', 7696220, 'ee9ca6c7c000ee72c5846e3a8ba01d08f56636d94a614d2259c3f12b8fd69afa'],
  'win32-x64': ['x86_64-pc-windows-msvc.zip', 7914990, '98753041f2e65744b989776f87bccb93f1f574a08afe1890c5427ec94cd6309c'],
};

const REPO = 'https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/';
const VOICES_AT = `${REPO}a3055dcb533cf2ec90458008a01e7cef550bae2a/languages/german/embeddings/`;
export const POCKET_FILES = {
  model: ['model.safetensors', 219029196, '9fe42605604832349e3f495177bde56b77ae8fee73b2ed4b63236092ccde7621', `${REPO}1e08e6a23401048648a9fdcfde2f89348215c2a7/languages/german/`],
  tokenizer: ['tokenizer.json', 245966, '2d77849811e3d1b6ae80e5b11b203f57e1847901104d8a0573b34f46f8dddb53', `${REPO}4e1e0a3e611c51c0b4ed8174fc10f32a54644303/languages/german/`],
  juergen: ['juergen.safetensors', 6096696, '65104a25b2aa797c50b2cee555cb75deb6abba10169168b95857227a054126d1', VOICES_AT],
  marius: ['marius.safetensors', 6244152, '1919d2fed89aa8f894753569fe15079f20abc4c9859ed9da889c8b282b244449', VOICES_AT],
  lola: ['lola.safetensors', 5457720, '66466f5601e1420824a7f5bb852c8807532d38cd8e29002e936b98bfb0e59a24', VOICES_AT],
  estelle: ['estelle.safetensors', 7571256, 'ea90dd538585661872343983fdf5ccff64e0013d749675d7dff81fcfe4dbe747', VOICES_AT],
  eve: ['eve.safetensors', 6145848, 'de30237de9ab96251ca7d73746f1ecc8184b91b8f025f8c06096f7a33afe7bbf', VOICES_AT],
};

/** Only Jürgen's own recording is German; the others were cloned from speakers of other languages. */
export const POCKET_VOICES = {
  juergen: { label: 'Jürgen', female: false },
  marius: { label: 'Marius', female: false },
  lola: { label: 'Lola', female: true },
  estelle: { label: 'Estelle', female: true },
  eve: { label: 'Eve', female: true },
};
export const DEFAULT_POCKET_VOICE = 'juergen';

const program = () => POCKET_PROGRAMS[`${process.platform}-${process.arch}`];
export const POCKET_SIZE = Object.values(POCKET_FILES).reduce((n, [, size]) => n + size, 0) + (program()?.[1] ?? 0);

export const pocketDir = () => path.join(paths.voiceDir, 'pocket');
const fileOf = (key) => path.join(pocketDir(), POCKET_FILES[key][0]);
// Its version is part of the name, so that a newer one is fetched.
const programFile = () => path.join(pocketDir(), `pocket-tts-3.3.0${process.platform === 'win32' ? '.exe' : ''}`);

/** Whether Kyutai has a build for this platform. */
export const pocketAvailable = () => Boolean(program());

export function isPocketInstalled() {
  return fs.existsSync(programFile()) && Object.keys(POCKET_FILES).every((key) => fs.existsSync(fileOf(key)));
}

export function removePocket() {
  fs.rmSync(pocketDir(), { recursive: true, force: true });
}

/** Files that are already there are kept: a download that broke off goes on with the next one. */
export async function installPocket({ onProgress = () => {} } = {}) {
  ensureDir(pocketDir());
  let before = 0;
  const fetchFile = async (url, file, size, sha256, there = file) => {
    const base = before;
    if (!fs.existsSync(there)) await download(url, file, { sha256, onProgress: (done) => onProgress({ done: base + done, total: POCKET_SIZE }) });
    before += size;
    onProgress({ done: before, total: POCKET_SIZE });
  };
  const [name, size, sha256] = program();
  const archive = path.join(pocketDir(), name);
  await fetchFile(PROGRAM + name, archive, size, sha256, programFile());
  if (fs.existsSync(archive)) await unpack(archive);
  for (const [key, [file, bytes, sum, from]] of Object.entries(POCKET_FILES)) await fetchFile(from + file, fileOf(key), bytes, sum);
}

/** The one program out of its archive; tar reads .zip as well on Windows. */
async function unpack(archive) {
  const to = fs.mkdtempSync(path.join(pocketDir(), 'unpack-'));
  try {
    await promisify(execFile)('tar', ['-xf', archive, '-C', to]);
    const exe = process.platform === 'win32' ? 'pocket-tts.exe' : 'pocket-tts';
    const found = fs.readdirSync(to, { recursive: true }).find((f) => path.basename(f) === exe && fs.statSync(path.join(to, f)).isFile());
    if (!found) throw new Error('The voice program is missing in its archive.');
    fs.chmodSync(path.join(to, found), 0o700);
    fs.renameSync(path.join(to, found), programFile());
  } finally {
    fs.rmSync(to, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });
  }
}

/** The model's description, as Kyutai ships it for German, with the files here. */
function writeConfig() {
  const file = path.join(pocketDir(), 'german.yaml');
  const model = JSON.stringify(fileOf('model')); // a JSON string is a YAML string
  fs.writeFileSync(
    file,
    `weights_path: ${model}
weights_path_without_voice_cloning: ${model}
remove_semicolons: true
replace_characters: {'"': '', '“': '', '”': '', '„': '', '«': '', '»': '', '’': '''', '‘': '''', '(': '', ')': '', '[': '', ']': '', '–': ',', '—': ','}
flow_lm:
  insert_bos_before_voice: true
  dtype: float32
  flow: {depth: 6, dim: 512}
  transformer: {d_model: 1024, hidden_scale: 4, max_period: 10000, num_heads: 16, num_layers: 6}
  lookup_table:
    dim: 1024
    n_bins: 4000
    tokenizer: tokenizers
    tokenizer_path: ${JSON.stringify(fileOf('tokenizer'))}
mimi:
  dtype: float32
  sample_rate: ${SAMPLE_RATE}
  inner_dim: 32
  outer_dim: 512
  channels: 1
  frame_rate: 12.5
  seanet: {dimension: 512, channels: 1, n_filters: 64, n_residual_layers: 1, ratios: [6, 5, 4], kernel_size: 7, residual_kernel_size: 3, last_kernel_size: 3, dilation_base: 2, pad_mode: constant, compress: 2}
  transformer: {d_model: 512, num_heads: 8, num_layers: 2, layer_scale: 0.01, context: 250, dim_feedforward: 2048, input_dimension: 512, output_dimensions: [512]}
  quantizer: {dimension: 32, output_dimension: 512}
`,
  );
  return file;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** The loaded model with one voice: Kyutai's program, running. */
export class PocketEngine {
  constructor(child, port) {
    this.child = child;
    this.url = `http://127.0.0.1:${port}`;
    this.alive = true;
    this.end = () => child.kill('SIGKILL'); // it holds nothing that needs saving
    process.once('exit', this.end);
    child.once('error', () => this.gone());
    child.once('exit', () => this.gone());
  }

  gone() {
    this.alive = false;
    process.off('exit', this.end);
  }

  dispose() {
    this.gone();
    this.end();
  }

  static async load(voice = DEFAULT_POCKET_VOICE) {
    if (!isPocketInstalled()) throw new Error('The German voice is not downloaded yet.');
    const port = await freePort();
    const args = ['serve', '--host', '127.0.0.1', '--port', String(port), '--config', writeConfig(), '--default-voice', fileOf(voice), '--quantize'];
    // Only what it needs: none of Vicar's environment, and no way out to Hugging Face.
    const { PATH, SystemRoot, TEMP, TMPDIR } = process.env;
    const env = { PATH, SystemRoot, TEMP, TMPDIR, HOME: pocketDir(), HF_HUB_OFFLINE: '1', RAYON_NUM_THREADS: String(Math.max(1, Math.min(os.cpus().length, 4))) };
    const child = spawn(programFile(), args, { cwd: pocketDir(), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env });
    let said = '';
    child.stderr.on('data', (d) => (said = (said + d).slice(-1000)));
    const engine = new PocketEngine(child, port);
    const until = Date.now() + LOAD_TIMEOUT;
    while (engine.alive && Date.now() < until) {
      const up = await fetch(`${engine.url}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
      if (up && engine.alive) return engine;
      await new Promise((r) => setTimeout(r, 100));
    }
    engine.dispose();
    throw new Error(said.trim().split('\n').pop() || 'The voice did not start.');
  }

  /**
   * `onAudio(pcm)` gets the sound piece by piece while it is made; `stale()`
   * says that nobody wants the rest.
   * @returns {Promise<{pcm: Int16Array, sampleRate: number}>} all of it
   */
  async synth(text, { speed = 1, onAudio = () => {}, stale = () => false } = {}) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(new Error('The voice took too long.')), SYNTH_TIMEOUT);
    const stretcher = new Stretcher(speed, SAMPLE_RATE);
    const all = [];
    let waiting = new Int16Array(0);
    const hand = (last) => {
      // The first piece early, later ones longer: fewer seams, and each is cut where it is quiet.
      const least = SAMPLE_RATE * (all.length ? 1 : 0.5);
      if (!last && waiting.length < least) return;
      const cut = last ? waiting.length : quietest(waiting);
      const pcm = waiting.slice(0, cut);
      waiting = waiting.slice(cut);
      if (!pcm.length) return;
      all.push(pcm);
      onAudio(pcm);
    };
    try {
      const res = await fetch(`${this.url}/tts`, { method: 'POST', body: new URLSearchParams({ text: spellOutGermanNumbers(text) }), signal: stop.signal });
      if (!res.ok) throw new Error(`The voice answered with HTTP ${res.status}.`);
      let skip = WAV_HEADER;
      let rest = Buffer.alloc(0);
      for await (const chunk of res.body) {
        if (stale()) break; // leaving the loop closes the connection, which ends the work
        rest = Buffer.concat([rest, chunk]);
        const from = Math.min(skip, rest.length);
        skip -= from;
        const bytes = (rest.length - from) & ~1;
        const pcm = new Int16Array(bytes / 2);
        for (let i = 0; i < pcm.length; i++) pcm[i] = rest.readInt16LE(from + 2 * i);
        rest = rest.subarray(from + bytes);
        waiting = concat([waiting, stretcher.push(pcm)]);
        hand(false);
      }
      if (!stale()) {
        waiting = concat([waiting, stretcher.push(new Int16Array(0), true)]);
        hand(true);
        if (!all.length) throw new Error('The voice made no sound for this text.');
      }
      return { pcm: concat(all), sampleRate: SAMPLE_RATE };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Where to cut: the quietest hundredth of a second in the last quarter of one. */
function quietest(pcm) {
  const step = SAMPLE_RATE / 100;
  let best = pcm.length;
  let least = Infinity;
  for (let at = Math.max(0, pcm.length - 25 * step); at + step <= pcm.length; at += step) {
    let sum = 0;
    for (let i = at; i < at + step; i++) sum += Math.abs(pcm[i]);
    if (sum < least) [least, best] = [sum, at + step / 2];
  }
  return best;
}
