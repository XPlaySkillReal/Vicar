// Paths and non-secret settings. Anything sensitive (SSH targets, keys,
// passwords) lives in the encrypted vault instead (see vault.js).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.resolve(process.env.VICAR_DATA_DIR ?? path.join(ROOT_DIR, 'data'));
export const WEB_DIR = path.join(ROOT_DIR, 'web');

export const paths = {
  settings: path.join(DATA_DIR, 'settings.json'),
  auth: path.join(DATA_DIR, 'auth.json'),
  setupCode: path.join(DATA_DIR, 'setup-code'),
  vault: path.join(DATA_DIR, 'vault.json'),
  tasks: path.join(DATA_DIR, 'tasks.json'),
  transcript: path.join(DATA_DIR, 'transcript.json'),
  schedules: path.join(DATA_DIR, 'schedules.json'),
  plans: path.join(DATA_DIR, 'plans.json'),
  jobs: path.join(DATA_DIR, 'jobs.json'), // of versions before the gate (orchestrator/takeover.js)
  tidy: path.join(DATA_DIR, 'tidy.json'),
  heard: path.join(DATA_DIR, 'heard.json'),
  audit: path.join(DATA_DIR, 'audit.jsonl'),
  notify: path.join(DATA_DIR, 'notify.json'),
  devices: path.join(DATA_DIR, 'devices.json'),
  actions: path.join(DATA_DIR, 'actions.json'),
  worktrees: path.join(DATA_DIR, 'worktrees.json'),
  projects: path.join(DATA_DIR, 'projects.json'),
  historyDir: path.join(DATA_DIR, 'history'),
  remoteDir: path.join(DATA_DIR, 'remote'),
  souffleurDir: path.join(DATA_DIR, 'souffleur'),
  tlsDir: path.join(DATA_DIR, 'tls'),
  runDir: path.join(DATA_DIR, 'run'),
  voiceDir: path.join(DATA_DIR, 'voice'),
  krokoDir: path.join(DATA_DIR, 'voice', 'kroko'),
  kokoroDir: path.join(DATA_DIR, 'voice', 'kokoro'),
};

export const DEFAULT_SETTINGS = {
  // The language mode: en | de. UI, spoken texts, yes/no and what is listened for.
  language: 'en',
  server: {
    host: '0.0.0.0',
    port: 3077,
    // Browsers only allow microphone access on https:// or localhost, so TLS
    // is on by default with a self-signed certificate.
    tls: true,
  },
  orchestrator: {
    // The orchestrator is a coding agent like the others, signed in with your
    // own account: no API keys. machine = 'local' (where Vicar runs) or the id
    // of another machine with Vicar's app. agent = 'auto' (the one that machine
    // uses most, else the first that is ready): claude, codex, agy or opencode.
    machine: 'local',
    agent: 'auto',
    // The model per agent kind, e.g. { claude: 'opus', opencode: 'provider/model' };
    // missing or empty = the agent's own default.
    models: {},
    language: 'English',
    confirmDangerous: true,
    // The look at what an agent changed (gate.js), one call of Claude Code:
    // small (Haiku) | medium (Sonnet) | off
    look: 'small',
    // Finished sessions are deleted after so many hours without anything new
    // (tidy.js); 0 = never.
    tidyHours: 0,
  },
  sessions: {
    // Agents the orchestrator starts for you, unless you name something else.
    // agent = '' (the one that machine uses most) or a kind; per kind the model
    // and effort level, missing or empty = the agent's own default.
    agent: '',
    models: {},
    efforts: {},
    // ask | edits | auto | full, as in the thread's own menu
    mode: 'auto',
    // An agent that stopped at its usage limit is told to go on after the reset.
    continueAfterLimit: false,
  },
  voice: {
    // ptt = push to talk, handsfree = continuous listening
    mode: 'ptt',
    // Speech models load when a browser connects and are freed after this
    // many minutes without use (0 = keep them loaded).
    unloadAfterMinutes: 15,
    stt: {
      engine: 'kroko', // kroko | browser
      language: 'en',
      model: 'fast', // fast | accurate (Kroko's 64- or 128-frame model)
      // A larger model (Parakeet) writes each finished stretch of speech again,
      // more accurately, where the language and the machine's memory allow it.
      secondPass: true,
      krokoUrl: '', // empty = managed local sidecar
    },
    tts: {
      // server = Vicar's own voice where Vicar runs (English: Kokoro, German: Supertonic or Pocket TTS);
      // browser = the browser's built-in voice; off = text only
      engine: 'server',
      voice: 'af_heart', // English (Kokoro)
      voiceDe: 'F1', // German: Supertonic (F1-F5, M1-M5) or Pocket TTS (juergen, marius, lola, estelle, eve), downloaded once
      // The language Vicar speaks (and the orchestrator answers) in:
      // '' = the app's language, or 'en' / 'de' on its own.
      language: '',
      speed: 1.05,
      dtype: 'fp32', // fp32 is ~2.5x faster than q8 on x86 CPUs, q8 uses less RAM
    },
  },
  notifications: {
    announceDone: true,
    announceBlocked: true,
    // Also spoken: agents you gave their task yourself.
    speakUntracked: true,
    // Quiet hours (web/js/quiet.js), in the time zone of the browser that set them.
    // urgent: questions that wait for you still come through.
    quiet: { enabled: false, from: '22:00', to: '07:00', urgent: true, zone: '' },
  },
  memory: {
    enabled: true,
    reflection: 'auto', // auto | propose | off
  },
  souffleur: {
    // Whether tasks the orchestrator gives to Claude sessions go through the
    // Souffleur's prompt rules first. Off = sent exactly as it wrote them.
    orchestrator: false,
    model: 'sonnet', // what `claude --model` takes
    timeoutSeconds: 25, // a task waits this long at most, then goes out as written
    learning: true, // suggest rules from your edits and ratings (you approve them)
  },
  ui: {
    theme: 'neutral',
    look: 2, // the design with threads; its theme became the default
  },
};

function isObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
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

/** Files that could not be read at this start: [{ file, kept }], for the page to say so. */
export const damaged = [];

/**
 * Like readJson, for what Vicar can do without: a file that is no JSON (a full
 * disk, a power cut), or not what `ok` expects, is put aside under another
 * name, and Vicar starts with `fallback`. The vault and the password are never
 * read this way: starting afresh there would look like a first start.
 */
export function readKept(file, fallback, ok = () => true) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${file}: ${err.message}`); // not damaged: nothing to put aside
  }
  try {
    const value = JSON.parse(text);
    if (ok(value)) return value;
  } catch {
    /* put aside below */
  }
  const kept = `${file}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.renameSync(file, kept);
  damaged.push({ file: path.relative(DATA_DIR, file), kept: path.relative(DATA_DIR, kept) });
  console.error(`${file} is damaged. Vicar starts without it and kept it as ${path.basename(kept)}.`);
  return fallback;
}

/**
 * The entries of a list from an older version that this one cannot use, once:
 * the file is kept next to it as "….before-threads", without them.
 */
export function leftBehind(file, old = () => true) {
  const list = readKept(file, [], Array.isArray);
  const out = list.filter(old);
  if (!out.length) return [];
  fs.copyFileSync(file, `${file}.before-threads`);
  writeFileAtomic(file, JSON.stringify(list.filter((x) => !old(x)), null, 2));
  return out;
}

/** `ok` for readKept: an object whose `key` is a list. */
export const holdsList = (key) => (v) => isObject(v) && Array.isArray(v[key]);

const AGENT_IDS = ['claude', 'codex', 'agy', 'opencode'];

/** Settings from older versions. */
function migrate(saved) {
  // The old default theme gives way to the new one, once.
  if (isObject(saved?.ui) && !saved.ui.look) saved = { ...saved, ui: { ...saved.ui, look: 2, ...(saved.ui.theme === 'vestry' ? { theme: 'neutral' } : {}) } };
  // Agents of the time before threads, which Vicar no longer runs.
  const old = saved?.orchestrator;
  if (isObject(old)) {
    const { args, ...rest } = old;
    saved = { ...saved, orchestrator: { ...rest, ...(rest.agent && rest.agent !== 'auto' && !AGENT_IDS.includes(rest.agent) ? { agent: 'auto' } : {}) } };
  }
  if (saved?.sessions?.agent && !AGENT_IDS.includes(saved.sessions.agent)) saved = { ...saved, sessions: { ...saved.sessions, agent: '' } };
  // Who reports was a choice (`summarize`, then `report`). Now Vicar tells it itself.
  const n = saved?.notifications;
  if (isObject(n) && ('summarize' in n || 'report' in n)) {
    const { summarize, report = summarize === 'off' ? 'off' : 'all', ...rest } = n;
    saved = { ...saved, notifications: { speakUntracked: report === 'all', ...rest } };
  }
  // Only Ultra deleted finished sessions: nobody's go because of an update.
  if (isObject(saved?.orchestrator) && 'ultra' in saved.orchestrator) {
    const { ultra, tidyHours = 24, ...rest } = saved.orchestrator;
    saved = { ...saved, orchestrator: { ...rest, tidyHours: ultra ? tidyHours : 0 } };
  }
  // The voice engine was named after its English model.
  if (saved?.voice?.tts?.engine === 'kokoro') saved = { ...saved, voice: { ...saved.voice, tts: { ...saved.voice.tts, engine: 'server' } } };
  // The orchestrator used to talk to agents through adapters and APIs.
  const o = saved?.orchestrator;
  if (!isObject(o) || !('brain' in o || 'host' in o)) return saved;
  const keep = Object.keys(DEFAULT_SETTINGS.orchestrator);
  const next = Object.fromEntries(Object.entries(o).filter(([k]) => keep.includes(k)));
  if (o.host && !o.machine) next.machine = o.host;
  if (o.brain === 'claude-code') next.agent = 'claude';
  else if (o.brain === 'acp' && o.acp?.preset && o.acp.preset !== 'custom' && o.acp.preset !== 'claude-acp') next.agent = o.acp.preset;
  const memory = isObject(saved.memory) ? { ...saved.memory } : saved.memory;
  if (isObject(memory)) delete memory.reflectionModel;
  return { ...saved, orchestrator: next, memory };
}

export class Settings {
  constructor(file = paths.settings) {
    this.file = file;
    this.value = deepMerge(DEFAULT_SETTINGS, migrate(readKept(file, {}, isObject)));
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
