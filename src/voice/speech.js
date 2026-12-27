// Turning streamed model text into speakable sentences.

import { tr } from '../../web/js/i18n.js';

const ABBREVIATIONS = /\b(e\.g|i\.e|etc|vs|mr|mrs|ms|dr|st|no|z\.b|z|d\.h|bzw|usw|ca|ggf|evtl|nr)\.$/i;

/** Accumulates text deltas and emits complete sentences as early as possible. */
export class SentenceStream {
  constructor() {
    this.buf = '';
  }

  push(delta) {
    this.buf += delta;
    const out = [];
    // Split after . ! ? : ; followed by whitespace, or at line breaks.
    const re = /([.!?;:](?=\s)|\n)/g;
    let last = 0;
    let m;
    while ((m = re.exec(this.buf))) {
      const end = m.index + m[0].length;
      const candidate = this.buf.slice(last, end).trim();
      if (!candidate) {
        last = end;
        continue;
      }
      // Keep abbreviations and very short fragments together with what follows.
      if (ABBREVIATIONS.test(candidate) || (candidate.length < 12 && m[0] !== '\n')) continue;
      out.push(candidate);
      last = end;
    }
    this.buf = this.buf.slice(last);
    return out;
  }

  flush() {
    const rest = this.buf.trim();
    this.buf = '';
    return rest ? [rest] : [];
  }
}

const MAX_HEADLINE = 200; // characters; a longer first line is read up to the last sentence that fits

/**
 * Of a streamed answer only its headline, in sentences: the first line. The
 * details below it are for reading. The first sentence is always complete.
 */
export class HeadlineStream {
  constructor() {
    this.sentences = new SentenceStream();
    this.reset();
  }

  reset() {
    this.sentences.flush();
    this.started = false;
    this.done = false; // the rest of this message is not spoken
    this.length = 0;
  }

  push(delta) {
    if (this.done) return [];
    const text = this.started ? delta : delta.trimStart();
    if (!text) return [];
    this.started = true;
    const end = text.indexOf('\n');
    if (end < 0) return this.fitting(this.sentences.push(text));
    const out = this.fitting([...this.sentences.push(text.slice(0, end)), ...this.sentences.flush()]);
    this.done = true;
    return out;
  }

  /** What is left of the headline so far. */
  flush() {
    const rest = this.sentences.flush();
    return this.done ? [] : this.fitting(rest);
  }

  /** The message is complete; the next one has a headline of its own. */
  end() {
    const rest = this.flush();
    this.reset();
    return rest;
  }

  fitting(sentences) {
    const out = [];
    for (const s of sentences) {
      if (this.length && this.length + s.length > MAX_HEADLINE) this.done = true;
      if (this.done) break;
      this.length += s.length;
      out.push(s);
    }
    return out;
  }
}

/** What is spoken of a complete text. */
export function spokenHeadline(text) {
  const s = new HeadlineStream();
  return [...s.push(String(text ?? '')), ...s.end()].join(' ');
}

const GERMAN_SHORT = [
  [/\bz\.\s?B\./g, 'zum Beispiel'],
  [/\bd\.\s?h\./g, 'das heißt'],
  [/\bu\.\s?a\./g, 'unter anderem'],
  [/\bbzw\./g, 'beziehungsweise'],
  [/\busw\./g, 'und so weiter'],
  [/\bggf\./g, 'gegebenenfalls'],
  [/\bevtl\./g, 'eventuell'],
  [/\bca\./g, 'circa'],
  [/\bNr\./g, 'Nummer'],
];

/** German abbreviations, versions and file names the way a person reads them out. */
export function spellOutGerman(text) {
  let t = text;
  for (const [re, words] of GERMAN_SHORT) t = t.replace(re, words);
  return t
    .replace(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){1,3}(?!\.?\d)/g, (v) => (/^\d{1,3}(\.\d{3})+$/.test(v) ? v : v.replaceAll('.', ' Punkt '))) // 2.1, but not 1.000
    .replace(/(?<=[\p{L}\d_-])\.([a-z]{1,4})\b/gu, (_m, ext) => ` Punkt ${ext.length <= 3 ? [...ext.toUpperCase()].join(' ') : ext}`);
}

const NAMES = [
  [/\b(?:cloud|clode|clod|klod|claude)[ -]code\b/gi, 'Claude Code'],
  [/\bopen[ -]code\b/gi, 'OpenCode'],
  [/\b(?:vika|vikar|wikar|wicar)\b/gi, 'Vicar'],
];

/** Names of Vicar and its agents the way they are written; speech recognition does not know them. */
export function fixNames(text) {
  return NAMES.reduce((t, [re, name]) => t.replace(re, name), String(text ?? ''));
}

/** Remove what a voice should not read: markdown, URLs, ids, long paths. */
export function speakable(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/https?:\/\/\S+/g, tr('a link'))
    .replace(/\b[a-z0-9_-]+\/w\d+:p\d+\b/gi, '') // session ids
    .replace(/\b[wtp]\d+:[tp]?\d+\b/g, '')
    .replace(/(?:~|\/)[\w.-]+(?:\/[\w.-]+){2,}/g, (p) => p.split('/').filter(Boolean).pop()) // long paths -> last part
    .replace(/[*_#>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
