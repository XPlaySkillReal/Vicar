// Connects the headline of the orchestrator's streamed reply to the speaker, and each
// client's microphone to Kroko.

import { HeadlineStream, spokenLine } from './speech.js';
import { logger } from '../log.js';
import { mayInterrupt } from '../../web/js/quiet.js';
import { LANGUAGES, getLanguage, inLanguage, tr } from '../../web/js/i18n.js';

const log = logger('voice');

export class VoicePipeline {
  constructor({ settings, orchestrator, kroko, tts, hub }) {
    this.settings = settings;
    this.orchestrator = orchestrator;
    this.kroko = kroko;
    this.tts = tts;
    this.hub = hub;
    this.gen = 0;
    this.headlines = new Map(); // turn id -> HeadlineStream
    this.queue = Promise.resolve();
    this.listening = new Map(); // client -> { stream, finals, partial }

    // `said`: what is announced in place of the answer, which is then only shown.
    orchestrator.on('speech.start', ({ id, unasked, urgent, said }) => {
      if (unasked && !this.maySpeakUp(urgent)) return;
      const headline = new HeadlineStream();
      this.headlines.set(id, headline);
      if (!said) return;
      headline.close();
      this.speak(said);
    });
    orchestrator.on('speech.delta', ({ id, delta }) => {
      const s = this.headlines.get(id);
      if (!s) return;
      if (typeof delta === 'function') {
        // Vicar's own text (a question to you) takes the place of the answer.
        s.close();
        return this.speak(delta);
      }
      const line = s.push(delta);
      if (line) this.speak(line);
    });
    orchestrator.on('speech.flush', ({ id }) => this.headlines.get(id)?.end());
    orchestrator.on('speech.end', ({ id, cancelled }) => {
      const line = this.headlines.get(id)?.finish();
      this.headlines.delete(id);
      if (line && !cancelled) this.speak(line);
    });
    orchestrator.on('speech.say', ({ text, unasked, urgent }) => {
      if (!unasked || this.maySpeakUp(urgent)) this.speak(text);
    });
  }

  /** Not in quiet hours, unless someone waits for an answer. */
  maySpeakUp(urgent = false) {
    return mayInterrupt(this.settings.get().notifications?.quiet, urgent);
  }

  get engine() {
    const engine = this.settings.get().voice.tts.engine;
    if (engine === 'server' && process.env.VICAR_SPEECH_MODELS === 'off') return 'browser';
    // Vicar's own voice does not speak this language (yet: the German voice
    // is downloaded on request): the browser's voice steps in.
    return engine === 'server' && !this.tts?.canSpeak() ? 'browser' : engine;
  }

  /** What `make()` returns with `tr` in the language Vicar speaks. */
  inSpoken(make) {
    return inLanguage(this.tts?.language ?? getLanguage(), make);
  }

  /** The browser voice's language tag for what Vicar speaks. */
  get locale() {
    return LANGUAGES[this.tts?.language]?.locale;
  }

  /**
   * Queue a text for playback on every client with its speaker on: whatever
   * comes in, only one short line of it is spoken (`spokenLine`).
   * Vicar's own texts come as a function: built in the language it speaks,
   * which need not be the one the app shows.
   */
  speak(raw) {
    const text = this.inSpoken(() => spokenLine(typeof raw === 'function' ? raw() : raw));
    if (!text || this.engine === 'off') return;
    if (this.engine === 'browser') {
      this.hub.broadcast({ type: 'speak', text, lang: this.locale }, { audio: true });
      return;
    }
    // Nobody would hear it: don't load the model or spend CPU on it.
    if (!this.hub.hasListeners) return;
    const gen = this.gen;
    const stale = () => gen !== this.gen;
    let heard = false;
    // One line is synthesized after the other, so their sound comes in order.
    const onAudio = (pcm, sampleRate) => {
      if (stale()) return;
      heard = true;
      this.hub.sendAudio(pcm, sampleRate);
    };
    const job = this.tts.synth(text, { stale, onAudio });
    this.queue = this.queue.then(async () => {
      try {
        await job;
      } catch (err) {
        if (stale()) return;
        if (heard) return log.warn(`TTS broke off: ${err.message}`); // not the same line twice
        log.warn(`TTS failed, falling back to browser speech: ${err.message}`);
        this.hub.broadcast({ type: 'speak', text, lang: this.locale }, { audio: true });
      }
    });
  }

  /** Stop talking now (barge-in, stop button, new utterance). */
  silence() {
    this.gen += 1;
    for (const s of this.headlines.values()) s.skip();
    this.hub.stopSpeaking();
  }

  preload() {
    if (this.engine === 'server') this.tts.load().catch(() => {});
  }

  // --- microphone -----------------------------------------------------------

  /** `dictate`: words for one agent's message box. Vicar itself never takes them as an answer or a request. */
  async startListening(client, { dictate = false } = {}) {
    this.silence();
    await this.stopListening(client, { submit: false });
    const state = { stream: null, finals: [], partial: '', closed: false, dictate };
    this.listening.set(client, state);
    try {
      state.stream = await this.kroko.openStream();
    } catch (err) {
      this.listening.delete(client);
      client.send({ type: 'stt.error', message: err.message });
      return;
    }
    if (state.closed) return state.stream.close();
    const handsfree = () => !dictate && this.settings.get().voice.mode === 'handsfree';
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
    const failed = (message) => {
      if (state.closed) return;
      state.closed = true;
      if (this.listening.get(client) === state) this.listening.delete(client);
      client.send({ type: 'stt.error', message });
      state.stream.close();
    };
    state.stream.on('error', (err) => failed(err.message));
    // Unloaded or replaced under an open microphone: say so instead of hearing nothing.
    state.stream.on('close', () => failed(tr('Speech recognition was restarted. Turn the microphone on again.')));
    client.send({ type: 'stt.ready' });
  }

  silenceIfSpeaking() {
    // Barge-in: the user started talking while Vicar speaks.
    if (this.hub.speaking) this.silence();
  }

  feed(client, buffer) {
    const state = this.listening.get(client);
    if (!state?.stream) return;
    // ws hands out slices of its read buffer at any offset, but Float32Array
    // needs a multiple of four: copy the samples out.
    const end = buffer.byteOffset + (buffer.byteLength & ~3);
    const f32 = new Float32Array(buffer.buffer.slice(buffer.byteOffset, end));
    state.stream.write(f32);
  }

  /** The microphone was turned off: let Kroko finalize the last words, then hand them over. */
  async stopListening(client, { submit = true } = {}) {
    const state = this.listening.get(client);
    if (!state) return;
    this.listening.delete(client);
    state.closed = true;
    state.stopping = true;
    if (state.stream) {
      if (submit) await state.stream.finish();
      state.stream.close();
    }
    if (submit) this.heard(client, [...state.finals, state.partial].filter(Boolean).join(' '), { dictate: state.dictate });
  }

  /**
   * What you said until you turned the microphone off goes into the message
   * box, to check and send yourself. Only the answer to a question Vicar just
   * asked aloud (yes, no, new session) counts at once.
   */
  heard(client, words, { dictate = false } = {}) {
    const text = String(words ?? '').trim();
    const draft = Boolean(text) && (dictate || !this.orchestrator.isAnswer(text));
    client.send({ type: 'stt.final', text, draft });
    if (text && !draft) this.orchestrator.say(text, { source: 'voice' });
  }

  dropClient(client) {
    this.stopListening(client, { submit: false });
  }
}
