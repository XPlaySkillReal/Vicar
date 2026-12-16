// Microphone capture (16 kHz float32 for Kroko) and speech playback
// (int16 PCM frames from the server, or the browser's own voice).

export class Mic {
  constructor({ onChunk, onLevel }) {
    this.onChunk = onChunk;
    this.onLevel = onLevel;
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.run = 0; // bumped by stop(), so a start still under way gives up
    this.pending = false;
  }

  async start() {
    if (this.ctx || this.pending) return;
    const run = ++this.run;
    this.pending = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      // Released while the browser was still asking for the microphone.
      if (run !== this.run) return stream.getTracks().forEach((t) => t.stop());
      this.stream = stream;
      this.ctx = new AudioContext();
      await this.ctx.audioWorklet.addModule('/js/mic-worklet.js');
      if (run !== this.run) return;
      const src = this.ctx.createMediaStreamSource(this.stream);
      this.node = new AudioWorkletNode(this.ctx, 'vicar-mic', { processorOptions: { targetRate: 16000 } });
      this.node.port.onmessage = (ev) => {
        const { samples, level } = ev.data;
        this.onLevel?.(level);
        this.onChunk?.(samples);
      };
      src.connect(this.node);
    } catch (err) {
      if (run === this.run) throw err;
    } finally {
      if (run === this.run) this.pending = false;
    }
  }

  stop() {
    this.run += 1;
    this.pending = false;
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
    this.ctx = this.stream = this.node = null;
    this.onLevel?.(0);
  }

  get active() {
    return Boolean(this.ctx) || this.pending;
  }
}

export class Speaker {
  constructor({ onState } = {}) {
    this.ctx = null;
    this.nextTime = 0;
    this.sources = new Set();
    this.onState = onState;
    this.enabled = true;
  }

  ensure() {
    if (!this.ctx) this.ctx = new AudioContext();
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  /** Frame: [u8 kind=1][u32 sampleRate LE][int16 PCM...] */
  playFrame(buf) {
    if (!this.enabled) return;
    const view = new DataView(buf);
    if (view.getUint8(0) !== 1) return;
    const rate = view.getUint32(1, true);
    // The 5-byte header leaves the samples unaligned, so copy them out.
    const pcm = new Int16Array(buf.slice(5, 5 + ((buf.byteLength - 5) & ~1)));
    const ctx = this.ensure();
    const audio = ctx.createBuffer(1, pcm.length, rate);
    const ch = audio.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = audio;
    src.connect(ctx.destination);
    const at = Math.max(ctx.currentTime + 0.03, this.nextTime);
    src.start(at);
    this.nextTime = at + audio.duration;
    this.sources.add(src);
    this.onState?.(true);
    src.onended = () => {
      this.sources.delete(src);
      if (!this.sources.size) this.onState?.(false);
    };
  }

  speakText(text, lang) {
    if (!this.enabled || !('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    if (lang) u.lang = lang;
    u.rate = 1.05;
    u.onstart = () => this.onState?.(true);
    u.onend = () => this.onState?.(speechSynthesis.speaking);
    speechSynthesis.speak(u);
  }

  stop() {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.sources.clear();
    this.nextTime = 0;
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    this.onState?.(false);
  }

  get speaking() {
    return this.sources.size > 0 || ('speechSynthesis' in window && speechSynthesis.speaking);
  }
}

/** Fallback recognizer when Kroko is not installed: the browser's Web Speech API. */
export class BrowserRecognizer {
  static get supported() {
    return 'webkitSpeechRecognition' in window || 'SpeechRecognition' in window;
  }

  constructor({ lang, onPartial, onFinal, onError, continuous }) {
    const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    this.rec = new Rec();
    this.rec.lang = lang;
    this.rec.interimResults = true;
    this.rec.continuous = Boolean(continuous);
    this.finals = [];
    this.continuous = Boolean(continuous);
    this.rec.onresult = (ev) => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        if (r.isFinal) {
          if (this.continuous) onFinal(r[0].transcript.trim());
          else this.finals.push(r[0].transcript.trim());
        } else interim += r[0].transcript;
      }
      onPartial([...this.finals, interim].filter(Boolean).join(' '));
    };
    this.rec.onerror = (ev) => onError?.(ev.error);
    this.rec.onend = () => {
      if (!this.continuous) onFinal(this.finals.join(' ').trim());
      else if (!this.stopped) this.rec.start();
    };
  }

  start() {
    this.rec.start();
  }

  stop() {
    this.stopped = true;
    this.rec.stop();
  }
}
