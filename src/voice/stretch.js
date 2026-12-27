// Speaking faster or slower at the same pitch, for a voice without a speed of
// its own (WSOLA): short pieces of the sound are laid over each other closer
// together or further apart, each where it fits the one before best.

const PIECE = 0.015; // seconds of overlap, and of new sound per step
const SEARCH = 0.008; // how far a piece may move to fit

export class Stretcher {
  constructor(speed, sampleRate) {
    this.speed = Math.min(2, Math.max(0.5, Number(speed) || 1));
    this.hop = Math.round(PIECE * sampleRate);
    this.reach = Math.round(SEARCH * sampleRate);
    this.input = new Int16Array(0);
    this.at = 0; // where the next piece would be taken from, in `input`
    this.tail = null; // what followed the last piece, faded out under the next
  }

  /** @returns {Int16Array} what is ready of the sound so far */
  push(samples, last = false) {
    if (Math.abs(this.speed - 1) < 0.01) return samples;
    const { hop, reach } = this;
    const x = new Int16Array(this.input.length + samples.length);
    x.set(this.input);
    x.set(samples, this.input.length);
    const out = [];
    while (Math.round(this.at) + reach + 2 * hop <= x.length) {
      const from = this.tail ? this.fit(x, Math.round(this.at)) : 0;
      const piece = x.slice(from, from + hop);
      if (this.tail) for (let i = 0; i < hop; i++) piece[i] = (this.tail[i] * (hop - i) + piece[i] * i) / hop;
      out.push(piece);
      this.tail = x.slice(from + hop, from + 2 * hop);
      this.at += hop * this.speed;
    }
    if (last) {
      if (this.tail) out.push(this.tail);
      const rest = Math.round(this.at) + (this.tail ? hop : 0);
      if (rest < x.length) out.push(x.slice(rest));
    }
    const drop = Math.max(0, Math.min(x.length, Math.round(this.at) - reach));
    this.input = x.slice(drop);
    this.at -= drop;
    return concat(out);
  }

  /** The start near `at` whose sound is most like what followed the last piece. */
  fit(x, at) {
    let best = at;
    let most = -Infinity;
    for (let from = Math.max(0, at - this.reach); from <= at + this.reach; from += 2) {
      let same = 0;
      let power = 1;
      for (let i = 0; i < this.hop; i += 4) {
        same += x[from + i] * this.tail[i];
        power += x[from + i] * x[from + i];
      }
      const score = same / Math.sqrt(power);
      if (score > most) [most, best] = [score, from];
    }
    return best;
  }
}

export function concat(parts) {
  const all = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}
