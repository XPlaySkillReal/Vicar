// Connects the orchestrator's streamed reply to the speaker, and each
// client's microphone to Kroko.

import { SentenceStream, speakable } from './speech.js';
import { logger } from '../log.js';

const log = logger('voice');

export class VoicePipeline {
  constructor({ settings, orchestrator, kroko, tts, hub }) {
    this.settings = settings;
    this.orchestrator = orchestrator;
    this.kroko = kroko;
    this.tts = tts;
    this.hub = hub;
    this.gen = 0;
    this.sentences = new Map(); // turn id -> SentenceStream
    this.queue = Promise.resolve();
    this.listening = new Map(); // client -> { stream, finals, partial }

    orchestrator.on('speech.start', ({ id }) => this.sentences.set(id, new SentenceStream()));
    orchestrator.on('speech.delta', ({ id, delta }) => {
      const s = this.sentences.get(id);
      if (s) for (const sentence of s.push(delta)) this.speak(sentence);
    });
    orchestrator.on('speech.flush', ({ id }) => {
      const s = this.sentences.get(id);
      if (s) for (const sentence of s.flush()) this.speak(sentence);
    });
    orchestrator.on('speech.end', ({ id, cancelled }) => {
      const s = this.sentences.get(id);
      this.sentences.delete(id);
      if (s && !cancelled) for (const sentence of s.flush()) this.speak(sentence);
    });
    orchestrator.on('speech.say', ({ text }) => this.speak(text));
  }

  get engine() {
    return this.settings.get().voice.tts.engine;
  }

  /** Queue one sentence for playback on every client with its speaker on. */
  speak(raw) {
    const text = speakable(raw);
    if (!text || this.engine === 'off') return;
    if (this.engine === 'browser') {
      this.hub.broadcast({ type: 'speak', text }, { audio: true });
      return;
    }
    const gen = this.gen;
    const job = this.tts.synth(text);
    this.queue = this.queue.then(async () => {
      try {
        const { pcm, sampleRate } = await job;
        if (gen !== this.gen) return;
        this.hub.sendAudio(pcm, sampleRate);
      } catch (err) {
        if (gen !== this.gen) return;
        log.warn(`TTS failed, falling back to browser speech: ${err.message}`);
        this.hub.broadcast({ type: 'speak', text }, { audio: true });
      }
    });
  }

  /** Stop talking now (barge-in, stop button, new utterance). */
  silence() {
    this.gen += 1;
    for (const s of this.sentences.values()) s.flush();
    this.hub.broadcast({ type: 'tts.stop' });
  }

  preload() {
    if (this.engine === 'kokoro') this.tts.load().catch(() => {});
  }

  // --- microphone -----------------------------------------------------------

  async startListening(client) {
    this.silence();
    await this.stopListening(client, { submit: false });
    const state = { stream: null, finals: [], partial: '', closed: false };
    this.listening.set(client, state);
    try {
      state.stream = await this.kroko.openStream();
    } catch (err) {
      this.listening.delete(client);
      client.send({ type: 'stt.error', message: err.message });
      return;
    }
    if (state.closed) return state.stream.close();
    const handsfree = () => this.settings.get().voice.mode === 'handsfree';
    state.stream.on('partial', (text) => {
      state.partial = text;
      if (text) this.silenceIfSpeaking();
      client.send({ type: 'stt.partial', text: [...state.finals, text].filter(Boolean).join(' ') });
    });
    state.stream.on('final', (text) => {
      state.partial = '';
      if (!text) return;
      if (handsfree() && !state.stopping) {
        // In hands-free mode every finished segment is an utterance.
        client.send({ type: 'stt.final', text });
        this.orchestrator.say(text, { source: 'voice' });
      } else {
        state.finals.push(text);
        client.send({ type: 'stt.partial', text: state.finals.join(' ') });
      }
    });
    state.stream.on('error', (err) => client.send({ type: 'stt.error', message: err.message }));
    client.send({ type: 'stt.ready' });
  }

  silenceIfSpeaking() {
    // Barge-in: the user started talking while Vicar speaks.
    if (this.hub.speaking) this.silence();
  }

  feed(client, buffer) {
    const state = this.listening.get(client);
    if (!state?.stream) return;
    const f32 = new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4));
    state.stream.write(f32);
  }

  /** End of push-to-talk: flush with silence so Kroko finalizes, then submit. */
  async stopListening(client, { submit = true } = {}) {
    const state = this.listening.get(client);
    if (!state) return;
    this.listening.delete(client);
    state.closed = true;
    state.stopping = true;
    if (state.stream) {
      if (submit) {
        const gotFinal = new Promise((resolve) => {
          state.stream.once('final', resolve);
          setTimeout(resolve, 1600);
        });
        state.stream.silence(1.2);
        await gotFinal;
      }
      state.stream.close();
    }
    const text = [...state.finals, state.partial].filter(Boolean).join(' ').trim();
    if (submit && text) {
      client.send({ type: 'stt.final', text });
      this.orchestrator.say(text, { source: 'voice' });
    } else if (submit) {
      client.send({ type: 'stt.final', text: '' });
    }
  }

  dropClient(client) {
    this.stopListening(client, { submit: false });
  }
}
