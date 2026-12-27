// AudioWorklet: resample the microphone to 16 kHz mono float32 and post
// ~100 ms chunks plus an RMS level for the talk button ring.
//
// Each output sample is a windowed-sinc average of the input around it. That
// removes what 16 kHz cannot carry (hiss and sibilants above 8 kHz) instead of
// folding it back into the speech, and works for any rate, 44.1 kHz included.

const ZEROS = 12; // zero crossings of the sinc on each side
const PHASES = 64; // positions between two input samples the filter is made for

class VicarMic extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.target = options.processorOptions?.targetRate ?? 16000;
    this.ratio = sampleRate / this.target;
    this.buf = new Float32Array(Math.round(this.target * 0.1));
    this.len = 0;
    this.acc = 0;
    // Cut off a little below the lower of the two Nyquist frequencies.
    const cutoff = 0.92 * Math.min(1, 1 / this.ratio);
    this.half = Math.ceil(ZEROS / cutoff);
    this.filters = Array.from({ length: PHASES + 1 }, (_, p) => lowpass(this.half, cutoff, p / PHASES));
    this.past = new Float32Array(0); // input still needed
    this.pos = 0; // where in it the next output sample lies
    this.push(new Float32Array(this.half)); // silence before the first sample
    this.pos = this.half;
  }

  push(input) {
    const all = new Float32Array(this.past.length + input.length);
    all.set(this.past);
    all.set(input, this.past.length);
    this.past = all;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    this.push(input);
    const { past, half } = this;
    while (Math.floor(this.pos) + half < past.length) {
      const whole = Math.floor(this.pos);
      const filter = this.filters[Math.round((this.pos - whole) * PHASES)];
      const from = whole - half + 1;
      let s = 0;
      for (let k = 0; k < filter.length; k++) s += filter[k] * past[from + k];
      this.emit(s);
      this.pos += this.ratio;
    }
    const done = Math.max(0, Math.floor(this.pos) - half + 1);
    this.past = past.slice(done);
    this.pos -= done;
    return true;
  }

  emit(s) {
    this.buf[this.len++] = s;
    this.acc += s * s;
    if (this.len < this.buf.length) return;
    const level = Math.min(1, Math.sqrt(this.acc / this.len) * 6);
    this.port.postMessage({ samples: this.buf.slice(0), level });
    this.len = 0;
    this.acc = 0;
  }
}

/** 2 × half taps around a point `offset` (0 to 1) after the middle one; they add up to 1. */
function lowpass(half, cutoff, offset) {
  const taps = new Float32Array(2 * half);
  let sum = 0;
  for (let k = 0; k < taps.length; k++) {
    const x = k - half + 1 - offset;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x * cutoff) / (Math.PI * x * cutoff);
    const window = Math.abs(x) < half ? 0.5 + 0.5 * Math.cos((Math.PI * x) / half) : 0;
    sum += taps[k] = sinc * window;
  }
  return taps.map((t) => t / sum);
}

registerProcessor('vicar-mic', VicarMic);
