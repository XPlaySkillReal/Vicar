// What a settings change from the page may hold: known names, each with a value
// of its kind. Settings decide which program runs with which arguments and
// where your voice goes, so nothing gets in unread. Unknown names are left out,
// a wrong value refuses the whole change.

import { isAgent as isKnownKind } from './orchestrator/agents.js';
import { TIDY_HOURS } from './orchestrator/tidy.js';
import { KROKO_VARIANTS } from './voice/kroko.js';
import { httpError } from './http/http.js';
import { quietPatch } from '../web/js/quiet.js';
import { LANGUAGES, tr } from '../web/js/i18n.js';

const bool = (v) => typeof v === 'boolean';
const oneOf = (...list) => (v) => list.includes(v);
const between = (min, max) => (v) => typeof v === 'number' && v >= min && v <= max;
const text = (re) => (v) => typeof v === 'string' && re.test(v);
const lang = (v) => typeof v === 'string' && Object.hasOwn(LANGUAGES, v);
/** As agents name their models: "opus", "openai/gpt-5.6", "Gemini 3.5 Pro (High)". Never an option. */
const MODEL_NAME = /^[A-Za-z0-9][\w .:/@()[\]+-]{0,100}$/;
/** One value per agent kind. */
const perKind = (check) => (v) => plain(v) && Object.entries(v).every(([kind, x]) => isKnownKind(kind) && check(x));
const says = (check, message) => Object.assign((v) => check(v), { message });
const model = says((v) => v === '' || (typeof v === 'string' && MODEL_NAME.test(v)), () => tr('That is not a model name.'));

const plain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const FIELDS = {
  language: lang,
  orchestrator: {
    machine: text(/^[\w-]{1,64}$/),
    agent: (v) => v === 'auto' || isKnownKind(v),
    models: Object.assign(perKind(model), { message: model.message }),
    language: text(/^[\p{L}\p{M} ,()-]{0,40}$/u), // goes into the agent's instructions
    confirmDangerous: bool,
    ultra: bool,
    tidyHours: oneOf(...TIDY_HOURS),
  },
  sessions: {
    agent: (v) => v === '' || isKnownKind(v),
    models: Object.assign(perKind(model), { message: model.message }),
    efforts: perKind(text(/^[a-z]{0,20}$/)),
    mode: oneOf('ask', 'edits', 'auto', 'full'),
    continueAfterLimit: bool,
  },
  voice: {
    mode: oneOf('ptt', 'handsfree'),
    unloadAfterMinutes: between(0, 24 * 60),
    stt: {
      engine: oneOf('kroko', 'browser'),
      language: text(/^[a-z]{2}$/),
      model: oneOf(...KROKO_VARIANTS),
      secondPass: bool,
      krokoUrl: says((v) => v === '' || privateSocket(v), () => tr('Your voice goes there: give a wss:// address, or ws:// on this computer.')),
    },
    tts: {
      engine: oneOf('server', 'browser', 'off'),
      voice: text(/^[a-z]{2}_[a-z]{1,30}$/),
      voiceDe: text(/^([FM]\d{1,2}|[a-z]{2,20})$/),
      language: (v) => v === '' || lang(v),
      speed: between(0.5, 2),
      dtype: oneOf('fp32', 'q8'),
    },
  },
  notifications: {
    announceDone: bool,
    announceBlocked: bool,
    speakUntracked: bool,
    report: oneOf('all', 'tasks', 'off'),
    quiet: says((v) => Boolean(quietPatch(v)), () => tr('Give quiet hours as times like 22:00.')),
  },
  memory: { enabled: bool, reflection: oneOf('auto', 'propose', 'off') },
  souffleur: {
    orchestrator: bool,
    learning: bool,
    model: says(text(/^[a-z0-9][\w.:[\]-]{0,60}$/i), () => tr('That is not a model name.')),
  },
  ui: { theme: text(/^[a-z-]{1,30}$/) },
};

/** wss: anywhere, ws: only on this computer. */
export function privateSocket(address) {
  try {
    const u = new URL(address);
    return u.protocol === 'wss:' || (u.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}

/** The known part of `patch`; throws (400) on a value that is none. */
export function checkSettings(patch, fields = FIELDS, at = '') {
  if (!plain(patch)) throw httpError(400, `Expected an object${at && ` for ${at}`}.`);
  const out = {};
  for (const [key, field] of Object.entries(fields)) {
    if (!Object.hasOwn(patch, key) || patch[key] === undefined) continue;
    const name = at ? `${at}.${key}` : key;
    if (typeof field !== 'function') out[key] = checkSettings(patch[key], field, name);
    else if (field(patch[key])) out[key] = patch[key];
    else throw httpError(400, field.message?.() ?? tr('That is not a valid value for {name}.', { name }));
  }
  return out;
}

/**
 * Whether a change loosens what protects you: no more questions before risky
 * actions, full access for new threads, an orchestrator that acts by itself, your voice to another machine. A browser left
 * open, or a lost phone, must not be enough for it.
 */
export function loosens(patch, now) {
  const { confirmDangerous, ultra } = patch.orchestrator ?? {};
  const url = patch.voice?.stt?.krokoUrl;
  return Boolean(
    (patch.sessions?.mode === 'full' && now.sessions.mode !== 'full') || (confirmDangerous === false && now.orchestrator.confirmDangerous) || (ultra === true && !now.orchestrator.ultra) || (url && url !== now.voice.stt.krokoUrl),
  );
}
