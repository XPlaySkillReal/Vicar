// Voice controller: talk button, push-to-talk / hands-free, Kroko or the
// browser recognizer as fallback, playback and barge-in.

import { Mic, Speaker, BrowserRecognizer } from './audio.js';
import { state, set } from './store.js';
import { toast } from './toast.js';

const LANG_TAGS = { en: 'en-US', de: 'de-DE', fr: 'fr-FR', es: 'es-ES', it: 'it-IT', nl: 'nl-NL', pt: 'pt-PT', sv: 'sv-SE', tr: 'tr-TR', he: 'he-IL' };

export class Voice {
  constructor(socket) {
    this.socket = socket;
    this.phase = 'idle'; // idle | listening | finishing
    this.live = '';
    this.level = 0;
    this.continuous = false;
    this.readyForAudio = false;
    this.backlog = [];
    this.recognizer = null;
    this.mic = new Mic({
      onChunk: (samples) => this.onChunk(samples),
      onLevel: (level) => {
        this.level = level;
        set('voiceui', this.ui());
      },
    });
    this.speaker = new Speaker({ onState: () => set('voiceui', this.ui()) });
    this.speaker.enabled = localStorage.getItem('vicar-speaker') !== 'off';
    set('voiceui', this.ui());
  }

  ui() {
    return {
      phase: this.phase,
      live: this.live,
      level: this.level,
      speaking: this.speaker.speaking,
      speakerOn: this.speaker.enabled,
      continuous: this.continuous,
    };
  }

  update(patch) {
    Object.assign(this, patch);
    set('voiceui', this.ui());
  }

  get mode() {
    return state.settings?.voice?.mode ?? 'ptt';
  }

  get useKroko() {
    const stt = state.voice?.stt;
    return state.settings?.voice?.stt?.engine !== 'browser' && Boolean(stt?.installed);
  }

  setSpeaker(on) {
    this.speaker.enabled = on;
    localStorage.setItem('vicar-speaker', on ? 'on' : 'off');
    if (!on) this.speaker.stop();
    this.socket.send({ type: 'audio', enabled: on });
    set('voiceui', this.ui());
  }

  /** Interrupt playback locally and on the server. */
  hush() {
    this.speaker.stop();
    this.socket.send({ type: 'tts.stop' });
  }

  async begin({ continuous = false } = {}) {
    if (this.phase === 'listening') return;
    this.speaker.ensure(); // unlock audio playback with this user gesture
    this.hush();
    this.continuous = continuous;
    this.update({ phase: 'listening', live: '' });
    if (this.useKroko) {
      this.readyForAudio = false;
      this.backlog = [];
      this.socket.send({ type: 'stt.start' });
      try {
        await this.mic.start();
      } catch (err) {
        this.micFailed(err);
      }
    } else if (BrowserRecognizer.supported) {
      const lang = LANG_TAGS[state.settings?.voice?.stt?.language] ?? 'en-US';
      this.recognizer = new BrowserRecognizer({
        lang,
        continuous,
        onPartial: (text) => this.update({ live: text }),
        onFinal: (text) => {
          if (text) this.socket.send({ type: 'say', text });
          if (!continuous) {
            this.recognizer = null;
            this.update({ phase: 'idle', live: '' });
          } else this.update({ live: '' });
        },
        onError: (code) => {
          if (code === 'no-speech' || code === 'aborted') return;
          toast(`Speech recognition stopped: ${code}`, { level: 'warn' });
          this.cancel();
        },
      });
      try {
        this.recognizer.start();
      } catch (err) {
        this.micFailed(err);
      }
    } else {
      toast('Voice input needs the Kroko speech model (Settings → Voice → Download) or a browser with speech recognition, such as Chrome.', {
        level: 'warn',
        timeout: 10000,
      });
      this.update({ phase: 'idle' });
    }
  }

  onChunk(samples) {
    if (this.phase !== 'listening' || !this.useKroko) return;
    if (!this.readyForAudio) {
      this.backlog.push(samples);
      if (this.backlog.length > 60) this.backlog.shift();
      return;
    }
    this.socket.send(samples.buffer);
  }

  /** Server says Kroko is listening: send what we captured meanwhile. */
  onReady() {
    this.readyForAudio = true;
    for (const s of this.backlog.splice(0)) this.socket.send(s.buffer);
  }

  end() {
    if (this.phase !== 'listening') return;
    if (this.recognizer) {
      this.recognizer.stop();
      if (this.continuous) {
        this.recognizer = null;
        this.update({ phase: 'idle', live: '', continuous: false });
      } else this.update({ phase: 'finishing' });
      return;
    }
    this.mic.stop();
    this.socket.send({ type: 'stt.stop' });
    this.update({ phase: 'finishing', continuous: false });
  }

  cancel() {
    this.recognizer?.stop();
    this.recognizer = null;
    if (this.mic.active) {
      this.mic.stop();
      this.socket.send({ type: 'stt.cancel' });
    }
    this.update({ phase: 'idle', live: '', continuous: false });
  }

  micFailed(err) {
    const insecure = !window.isSecureContext;
    const msg =
      err?.name === 'NotAllowedError'
        ? 'Microphone access was denied. Allow it in the site settings of your browser.'
        : insecure
          ? 'The microphone only works over https or on localhost.'
          : `Could not open the microphone: ${err?.message ?? err}`;
    toast(msg, { level: 'warn', timeout: 10000 });
    this.cancel();
  }

  // server messages
  onPartial(text) {
    if (this.phase !== 'idle') this.update({ live: text });
  }

  onFinal(text) {
    if (this.continuous && this.phase === 'listening') {
      this.update({ live: '' });
      return;
    }
    this.update({ phase: 'idle', live: '' });
    if (!text) toast("I didn't catch that.", { timeout: 2500 });
  }

  onError(message) {
    toast(message, { level: 'warn', timeout: 10000 });
    this.cancel();
  }
}
