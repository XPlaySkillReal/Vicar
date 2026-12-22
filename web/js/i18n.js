// Vicar's language mode, shared by server and web UI. The English text is
// written where it is used and doubles as the key; German comes from de.js.

import DE from './de.js';

export const LANGUAGES = {
  en: { name: 'English', agent: 'English', locale: 'en-US' },
  de: { name: 'Deutsch', agent: 'German', locale: 'de-DE' },
};

let language = 'en';

export function setLanguage(code) {
  language = Object.hasOwn(LANGUAGES, code) ? code : 'en';
}

export const getLanguage = () => language;
export const locale = () => LANGUAGES[language].locale;

/** Translate; `{name}` in the text is filled from `params`. */
export function tr(text, params) {
  const out = language === 'de' ? (DE[text] ?? text) : text;
  return params ? out.replace(/\{(\w+)\}/g, (m, k) => params[k] ?? m) : out;
}

/** What `make()` returns with `tr` in another language, e.g. the one Vicar speaks. `make` must be synchronous. */
export function inLanguage(code, make) {
  const before = language;
  setLanguage(code);
  try {
    return make();
  } finally {
    language = before;
  }
}

/** An error whose text can be said in another language later: `err.translate()` builds it anew. */
export function trError(make, props) {
  return Object.assign(new Error(make()), { translate: make }, props);
}
