// AudioWorklet: downsample the microphone to 16 kHz mono float32 and post
// ~100 ms chunks plus an RMS level for the talk button ring.

class VicarMic extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.target = options.processorOptions?.targetRate ?? 16000;
    this.ratio = sampleRate / this.target;
    this.buf = new Float32Array(Math.round(this.target * 0.1));
    this.len = 0;
    this.pos = 0; // fractional read position carried between blocks
    this.acc = 0;
    this.accN = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    // Simple averaging decimator (good enough for speech recognition).
    let i = this.pos;
    while (i < input.length) {
      const start = Math.floor(i);
      const end = Math.min(input.length, Math.floor(i + this.ratio));
      let sum = 0;
      let n = 0;
      for (let k = start; k < end; k++) {
        sum += input[k];
        n++;
      }
      const s = n ? sum / n : input[start] ?? 0;
      this.buf[this.len++] = s;
      this.acc += s * s;
      this.accN++;
      if (this.len === this.buf.length) {
        const level = Math.min(1, Math.sqrt(this.acc / this.accN) * 6);
        this.port.postMessage({ samples: this.buf.slice(0), level });
        this.len = 0;
        this.acc = 0;
        this.accN = 0;
      }
      i += this.ratio;
    }
    this.pos = i - input.length;
    return true;
  }
}

registerProcessor('vicar-mic', VicarMic);
