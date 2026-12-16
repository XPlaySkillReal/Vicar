// Paths and non-secret settings. Anything sensitive (SSH targets, keys,
// passwords, API keys) lives in the encrypted vault instead (see vault.js).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.resolve(process.env.VICAR_DATA_DIR ?? path.join(ROOT_DIR, 'data'));
export const WEB_DIR = path.join(ROOT_DIR, 'web');

export const paths = {
  settings: path.join(DATA_DIR, 'settings.json'),
  auth: path.join(DATA_DIR, 'auth.json'),
  vault: path.join(DATA_DIR, 'vault.json'),
  tasks: path.join(DATA_DIR, 'tasks.json'),
  tlsDir: path.join(DATA_DIR, 'tls'),
  runDir: path.join(DATA_DIR, 'run'),
  brainDir: path.join(DATA_DIR, 'brain'),
  voiceDir: path.join(DATA_DIR, 'voice'),
  krokoDir: path.join(DATA_DIR, 'voice', 'kroko'),
  kokoroDir: path.join(DATA_DIR, 'voice', 'kokoro'),
};

export const DEFAULT_SETTINGS = {
  server: {
    host: '0.0.0.0',
    port: 3077,
    // Browsers only allow microphone access on https:// or localhost, so TLS
    // is on by default with a self-signed certificate.
    tls: true,
  },
  orchestrator: {
    // auto = the first signed-in agent CLI (Claude Code, Codex, OpenCode,
    // Antigravity, Gemini CLI) on `host`; no API key needed.
    // Or explicitly: claude-code | acp | anthropic | openai
    brain: 'auto',
    host: 'local', // 'local' (where Vicar runs) or the id of an SSH machine
    anthropic: { model: 'claude-opus-5-5', effort: 'low' },
    openai: { preset: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini' },
    claudeCode: { command: 'claude', model: '' },
    acp: { preset: 'opencode', command: 'opencode acp' },
    language: 'English',
    confirmDangerous: true,
    historyTurns: 24,
  },
  voice: {
    // ptt = push to talk, handsfree = continuous listening
    mode: 'ptt',
    stt: {
      engine: 'kroko', // kroko | browser
      language: 'en',
      krokoUrl: '', // empty = managed local sidecar
    },
    tts: {
      engine: 'kokoro', // kokoro | browser | off
      voice: 'af_heart',
      speed: 1.05,
      dtype: 'fp32', // fp32 is ~2.5x faster than q8 on x86 CPUs, q8 uses less RAM
    },
  },
  notifications: {
    announceDone: true,
    announceBlocked: true,
    // tasks = let the orchestrator summarize results of tasks it dispatched;
    // all = summarize every finished agent; off = short spoken notice only
    summarize: 'tasks',
  },
  memory: {
    enabled: true,
    reflection: 'auto', // auto | propose | off
    reflectionModel: '', // empty = cheap default of the current provider
  },
  ui: {
    theme: 'vestry',
  },
};

function isObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, patch) {
  if (!isObject(base) || !isObject(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isObject(v) && isObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
}

/** Write a file atomically with restrictive permissions. */
export function writeFileAtomic(file, data, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
}

export class Settings {
  constructor(file = paths.settings) {
    this.file = file;
    this.value = deepMerge(DEFAULT_SETTINGS, readJson(file, {}));
    this.listeners = new Set();
  }

  get() {
    return this.value;
  }

  update(patch) {
    this.value = deepMerge(this.value, patch);
    writeFileAtomic(this.file, JSON.stringify(this.value, null, 2));
    for (const fn of this.listeners) fn(this.value, patch);
    return this.value;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
