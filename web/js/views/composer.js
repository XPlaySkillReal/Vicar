// The message box: text, files, dictation, the Souffleur, and one round button
// that sends, or stops the agent. A thread, a new thread and the orchestrator
// all use it; `tools` is what stands below the text on the left.

import { h, clear, icon } from '../dom.js';
import { post } from '../api.js';
import { draftFiles, draftText, keepText } from '../drafts.js';
import { bindTalk } from '../talk.js';
import { on, state } from '../store.js';
import { toast, toastError } from '../toast.js';
import { AttachTray } from './attach.js';
import { tr } from '../i18n.js';

const MAX_HEIGHT = 260;

export class Composer {
  /**
   * @param {object} o
   * @param {string} o.id           whose draft this is: a thread, 'new' or 'orchestrator'
   * @param {object} o.voice
   * @param {string} o.placeholder
   * @param {Node[]} [o.tools]
   * @param {(msg: { text: string, attachments: string[], steer: boolean }) => Promise<unknown>} o.onSend  rejects: the text comes back
   * @param {() => void} [o.onStop]
   * @param {() => string[]} [o.commands]   what "/" offers
   * @param {object} [o.talk]       how the microphone listens (voice.begin)
   * @param {boolean} [o.souffleur]
   */
  constructor(o) {
    Object.assign(this, { souffleur: true, commands: () => [], ...o });
    this.working = false;
    this.input = h('textarea.composer-input', {
      rows: 1,
      placeholder: o.placeholder,
      'aria-label': o.label ?? o.placeholder,
      oninput: () => this.changed(),
      onkeydown: (ev) => this.key(ev),
    });
    this.tray = new AttachTray({ to: o.to ?? null, pasteTarget: this.input, keep: o.to ? null : draftFiles(o.id), onChange: () => this.go && this.update() });
    this.mic = h('button.icon-btn.mic', { type: 'button', title: tr('Dictate: hold it, or tap to start and stop'), 'aria-label': tr('Dictate') }, icon('mic'));
    bindTalk(this.mic, o.voice, o.talk ?? (() => ({ target: o.id })));
    this.quill = h('button.icon-btn', { type: 'button', title: tr('Souffleur: improve this message'), 'aria-label': tr('Souffleur: improve this message'), onclick: () => this.improve() }, icon('quill'));
    this.go = h('button.go', { type: 'button', onclick: () => (this.isStop() ? o.onStop?.() : this.send()) });
    this.live = h('div.live-line', { hidden: true });
    this.menu = h('div.slash-menu', { hidden: true, role: 'listbox' });
    this.el = h(
      'div.composer-box',
      this.menu,
      (this.card = h('div.composer-card', { onclick: (ev) => ev.target === this.card && this.input.focus() }, this.live, this.tray.el, this.input, h('div.composer-tools', this.tray.button, o.tools, h('span.grow'), this.souffleur ? this.quill : null, this.mic, this.go))),
    );
    this.unsubs = [
      on('voiceui', () => this.renderVoice()),
      on('voicelevel', (level) => this.mic.style.setProperty('--level', String(level))),
      on('dictated', (_v, target) => target === o.id && this.set(draftText(o.id), { end: true })),
    ];
    this.set(draftText(o.id));
    this.renderVoice();
  }

  destroy() {
    this.unsubs.forEach((u) => u());
    this.tray.dispose();
    const { voice } = this;
    if (voice.phase === 'listening' && voice.target === this.id) voice.cancel();
  }

  get text() {
    return this.input.value;
  }

  focus() {
    if (matchMedia('(pointer: fine)').matches) this.input.focus();
  }

  set(text, { end = false } = {}) {
    this.input.value = text;
    this.changed();
    if (end) this.input.scrollTop = this.input.scrollHeight;
  }

  changed() {
    keepText(this.id, this.input.value);
    this.input.style.height = '';
    if (this.input.value) this.input.style.height = `${Math.min(MAX_HEIGHT, this.input.scrollHeight)}px`;
    this.update();
    this.offer();
    this.onChange?.();
  }

  hasMessage() {
    return Boolean(this.input.value.trim()) || this.tray.hasFiles();
  }

  /** While the agent works, an empty box stops it; with something in it, that waits. */
  setWorking(working) {
    this.working = working;
    this.update();
  }

  isStop() {
    return this.working && !this.hasMessage() && Boolean(this.onStop);
  }

  update() {
    const stop = this.isStop();
    const label = stop ? tr('Stop') : this.working ? tr('Send when it is done (Ctrl+Enter: right now)') : tr('Send');
    this.go.classList.toggle('stop', stop);
    this.go.disabled = this.sending || (!stop && !this.hasMessage());
    this.go.title = label;
    this.go.setAttribute('aria-label', label);
    clear(this.go, icon(stop ? 'stop' : 'up'));
    this.quill.disabled = this.improving || !this.input.value.trim();
  }

  key(ev) {
    if (ev.isComposing) return;
    if (!this.menu.hidden && this.menuKey(ev)) return;
    if (ev.key === 'Enter' && !ev.shiftKey) {
      // On a phone Enter is a new line; the button sends.
      if (matchMedia('(pointer: coarse)').matches && !ev.ctrlKey) return;
      ev.preventDefault();
      this.send({ steer: ev.ctrlKey || ev.metaKey });
    } else if (ev.key === 'Tab' && ev.shiftKey && this.onPlan) {
      ev.preventDefault();
      this.onPlan();
    }
  }

  async send({ steer = false } = {}) {
    if (this.sending || !this.hasMessage()) return;
    this.sending = true;
    this.update();
    const text = this.input.value;
    try {
      await this.tray.settled();
      this.tray.dropFailed();
      if (!text.trim() && !this.tray.hasFiles()) return;
      await this.onSend({ text, attachments: this.to ? [] : this.tray.ids(), steer });
      // What you typed on while it was on its way stays: it is the next message.
      if (this.input.value.startsWith(text)) this.set(this.input.value.slice(text.length).trimStart(), { end: true });
      if (!this.to) this.tray.clear();
    } catch (err) {
      if (!err.quiet) toastError(err); // the text is still in the box
    } finally {
      this.sending = false;
      this.update();
    }
  }

  /** The Souffleur writes it anew by your rules; what you had is one tap away. */
  async improve() {
    const before = this.input.value;
    this.improving = true;
    this.quill.classList.add('busy');
    this.update();
    try {
      const p = await post('/api/souffleur/enhance', { text: before, target: this.improveTarget ?? 'auto' });
      if (this.input.value !== before) return toast(p.title, { kicker: tr('Your prompt is ready'), action: { label: tr('Open'), run: () => (location.hash = `#/souffleur/p/${p.id}`) }, timeout: 15000 });
      this.set(p.revisions.at(-1).text, { end: true });
      toast(tr('Improved by the Souffleur.'), { action: { label: tr('Undo'), run: () => this.set(before) }, timeout: 12000 });
    } catch (err) {
      toastError(err);
    } finally {
      this.improving = false;
      this.quill.classList.remove('busy');
      this.update();
    }
  }

  renderVoice() {
    const v = state.voiceui ?? {};
    const mine = this.to === 'orchestrator' ? !v.target : v.target === this.id;
    const listening = mine && v.phase === 'listening';
    this.mic.classList.toggle('listening', listening);
    this.live.hidden = !mine || !['listening', 'finishing'].includes(v.phase);
    this.live.textContent = v.live || (listening ? tr('Listening…') : tr('Got it…'));
  }

  // --- "/" ---------------------------------------------------------------------------

  offer() {
    const typed = /^\/([\w:.-]*)$/.exec(this.input.value)?.[1];
    const all = typed === undefined ? [] : this.commands();
    const hits = all.filter((c) => c.toLowerCase().includes(typed.toLowerCase())).sort((a, b) => b.startsWith(typed) - a.startsWith(typed)).slice(0, 8);
    this.menu.hidden = !hits.length;
    this.hits = hits;
    this.at = 0;
    this.renderMenu();
  }

  renderMenu() {
    clear(this.menu, (this.hits ?? []).map((c, n) => h('button.menu-item', { type: 'button', role: 'option', 'aria-selected': String(n === this.at), class: n === this.at ? 'at' : '', onclick: () => this.take(c) }, h('span.mono', `/${c}`))));
  }

  take(command) {
    this.set(`/${command} `, { end: true });
    this.input.focus();
  }

  menuKey(ev) {
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    if (step) this.at = (this.at + step + this.hits.length) % this.hits.length;
    else if (ev.key === 'Tab' || (ev.key === 'Enter' && !ev.shiftKey && this.input.value !== `/${this.hits[this.at]}`)) this.take(this.hits[this.at]);
    else if (ev.key === 'Escape') this.menu.hidden = true;
    else return false;
    ev.preventDefault();
    ev.stopPropagation();
    if (step) this.renderMenu();
    return true;
  }
}
