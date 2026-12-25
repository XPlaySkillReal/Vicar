// Voice controller: talk button, push-to-talk / hands-free, Kroko or the
// browser recognizer as fallback, playback and barge-in.

import { Mic, Speaker, BrowserRecognizer } from './audio.js';
import { draftText, keepText } from './drafts.js';
import { emit, state, set } from './store.js';
import { toast } from './toast.js';
import { tr } from './i18n.js';

const LANG_TAGS = { en: 'en-US', de: 'de-DE', fr: 'fr-FR', es: 'es-ES', it: 'it-IT', nl: 'nl-NL', pt: 'pt-PT', sv: 'sv-SE', tr: 'tr-TR', he: 'he-IL' };

export class Voice {
  constructor(socket) {
    this.socket = socket;
    this.phase = 'idle'; // idle | listening | finishing
    this.live = '';
    this.continuous = false;
    this.target = null; // the session you dictate a message for; null: the orchestrator
    this.readyForAudio = false;
    this.backlog = [];
    this.recognizer = null;
    this.mic = new Mic({
      onChunk: (samples) => this.onChunk(samples),
      onLevel: (level) => set('voicelevel', level),
    });
    this.speaker = new Speaker({ onState: () => set('voiceui', this.ui()) });
    this.speaker.enabled = localStorage.getItem('vicar-speaker') !== 'off';
    set('voiceui', this.ui());
  }

  ui() {
    return {
      phase: this.phase,
      live: this.live,
      speaking: this.speaker.speaking,
      speakerOn: this.speaker.enabled,
      continuous: this.continuous,
      target: this.target,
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

  /** `target`: a session. What you say only ever goes into its message box, never to the orchestrator. */
  async begin({ continuous = false, target = null } = {}) {
    if (this.phase === 'listening') return;
    this.target = target;
    this.speaker.ensure(); // unlock audio playback with this user gesture
    this.hush();
    this.continuous = continuous;
    this.update({ phase: 'listening', live: '' });
    if (this.useKroko) {
      this.readyForAudio = false;
      this.endWhenReady = false;
      this.backlog = [];
      this.socket.send({ type: 'stt.start', dictate: Boolean(target) });
      try {
        await this.mic.start();
      } catch (err) {
        this.micFailed(err);
      }
    } else if (BrowserRecognizer.supported) {
      const lang = LANG_TAGS[state.settings?.voice?.stt?.language] ?? 'en-US';
      const rec = new BrowserRecognizer({
        lang,
        continuous,
        onPartial: (text) => this.update({ live: text }),
        onFinal: (text) => {
          if (rec.dropped) return;
          // Hands-free and still listening: every pause sends. Otherwise the
          // microphone is off, and the server says what becomes of it (onFinal).
          if (continuous && this.recognizer === rec) {
            if (text) this.socket.send({ type: 'say', text });
            this.update({ live: '' });
            return;
          }
          if (this.recognizer === rec) this.recognizer = null;
          if (text) this.socket.send({ type: 'stt.text', text, dictate: Boolean(target) });
          else if (!continuous) this.update({ phase: 'idle', live: '' });
        },
        onError: (code) => {
          if (code === 'no-speech' || code === 'aborted') return;
          toast(tr('Speech recognition stopped: {code}', { code }), { level: 'warn' });
          this.cancel();
        },
      });
      this.recognizer = rec;
      try {
        rec.start();
      } catch (err) {
        this.micFailed(err);
      }
    } else {
      toast(tr('Voice input needs the Kroko speech model (Settings → Voice → Download) or a browser with speech recognition, such as Chrome.'), {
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
      if (this.backlog.length > 600) this.backlog.shift();
      return;
    }
    this.socket.send(samples.buffer);
  }

  /** Server says Kroko is listening: send what we captured meanwhile. */
  onReady() {
    if (this.phase === 'idle') return;
    this.readyForAudio = true;
    for (const s of this.backlog.splice(0)) this.socket.send(s.buffer);
    if (!this.endWhenReady) return;
    this.endWhenReady = false;
    this.socket.send({ type: 'stt.stop' });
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
    // Said while the model still loads: it goes there first, then the end.
    if (this.readyForAudio) this.socket.send({ type: 'stt.stop' });
    else this.endWhenReady = true;
    this.update({ phase: 'finishing', continuous: false });
  }

  cancel() {
    if (this.recognizer) this.recognizer.dropped = true;
    this.recognizer?.stop();
    this.recognizer = null;
    if (this.mic.active || this.endWhenReady) {
      this.endWhenReady = false;
      this.mic.stop();
      this.socket.send({ type: 'stt.cancel' });
    }
    this.update({ phase: 'idle', live: '', continuous: false });
  }

  micFailed(err) {
    const insecure = !window.isSecureContext;
    const msg =
      err?.name === 'NotAllowedError'
        ? tr('Microphone access was denied. Allow it in the site settings of your browser.')
        : insecure
          ? tr('The microphone only works over https or on localhost.')
          : tr('Could not open the microphone: {error}', { error: err?.message ?? err });
    toast(msg, { level: 'warn', timeout: 10000 });
    this.cancel();
  }

  // server messages
  onPartial(text) {
    if (this.phase !== 'idle') this.update({ live: text });
  }

  onFinal(text, draft = false) {
    if (text && this.target) {
      keepText(this.target, [draftText(this.target).trimEnd(), text].filter(Boolean).join(' '));
      emit('dictated', this.target);
    } else if (text && draft) set('voicedraft', [state.voicedraft, text].filter(Boolean).join(' '));
    if (this.continuous && this.phase === 'listening') {
      this.update({ live: '' });
      return;
    }
    if (this.phase !== 'listening') this.update({ phase: 'idle', live: '' });
    if (!text) toast(tr("I didn't catch that."), { timeout: 2500 });
  }

  onError(message) {
    toast(message, { level: 'warn', timeout: 10000 });
    this.cancel();
  }
}
