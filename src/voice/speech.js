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
