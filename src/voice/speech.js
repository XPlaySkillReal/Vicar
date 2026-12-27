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

export const MAX_SPOKEN = 140; // characters: about ten seconds

/**
 * The one short line that is spoken of any text: its first line with words in
 * it, without markup. Too long, it ends after the last sentence that fits, or
 * else between two words. Everything Vicar says goes through here.
 */
export function spokenLine(text, max = MAX_SPOKEN) {
  const lines = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, '\n').split('\n');
  const line = lines.map((l) => speakable(l.replace(/^\s*[-*+]\s+/, ''))).find((l) => /[\p{L}\p{N}]/u.test(l)) ?? '';
  if (line.length <= max) return line;
  const sentences = new SentenceStream();
  let fits = '';
  for (const s of [...sentences.push(line), ...sentences.flush()]) {
    const more = fits ? `${fits} ${s}` : s;
    if (more.length > max) break;
    fits = more;
  }
  // "The result:" alone says nothing.
  if (fits && !/[:;]$/.test(fits)) return fits;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

/** A question to you: with its choices when both are short, else the question alone. */
export function spokenQuestion(text, choices = '') {
  const whole = [text, choices].filter(Boolean).join(' ');
  if (whole.length <= MAX_SPOKEN) return whole;
  if (text.length <= MAX_SPOKEN) return text;
  // A long one explains first and asks at its end.
  const sentences = new SentenceStream();
  return spokenLine([...sentences.push(text), ...sentences.flush()].findLast((s) => s.endsWith('?')) ?? text);
}

/**
 * Picks what is spoken of a turn's streamed messages: the headline of its
 * answer. With details below it, a headline is given out at once. Without, it
 * waits for the end of the turn: when another message follows, it was only a
 * remark on the way ("I'll have a look") and is not spoken.
 */
export class HeadlineStream {
  constructor() {
    this.buf = '';
    this.done = false; // the rest of this message is not spoken
    this.ended = false; // the message is complete
    this.closed = false; // nothing more of this turn is spoken
  }

  /** The headline, once it is certain; else null. */
  push(delta) {
    if (this.ended) {
      this.buf = '';
      this.done = this.ended = false;
    }
    if (this.done || this.closed) return null;
    this.buf += delta;
    // Something has to follow the line: a line break at the very end is no details.
    const last = this.buf.trimEnd().lastIndexOf('\n');
    const line = last < 0 ? '' : this.buf.slice(0, last);
    if (!spokenLine(line)) return null;
    this.done = true;
    return line;
  }

  /** The message is complete. */
  end() {
    this.ended = true;
  }

  /** The turn is over: the headline still waiting, or null. */
  finish() {
    return this.done || this.closed || !this.buf.trim() ? null : this.buf;
  }

  /** Not a word more of the message so far (you interrupted it). */
  skip() {
    if (this.buf) this.done = true;
  }

  /** Something else is said in place of the answer. */
  close() {
    this.closed = true;
  }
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
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/https?:\/\/\S+/g, tr('a link'))
    .replace(/\b[a-z0-9_-]+\/w\d+:p\d+\b/gi, '') // session ids
    .replace(/\b[wtp]\d+:[tp]?\d+\b/g, '')
    .replace(/(?:~|\/)[\w.-]+(?:\/[\w.-]+){2,}/g, (p) => p.split('/').filter(Boolean).pop()) // long paths -> last part
    .replace(/[*_#>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
