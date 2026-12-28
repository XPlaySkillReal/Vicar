// The message box: text, files, dictation, the Souffleur, and one round button
// that sends, or stops the agent. A thread, a new thread and the orchestrator
// all use it; `tools` is what stands below the text on the left.

import { h, clear, icon } from '../dom.js';
import { post } from '../api.js';
import { draftFiles, draftText, keepText } from '../drafts.js';
import { bindTalk } from '../talk.js';
import { on, state, threadTitle } from '../store.js';
import { toast, toastError } from '../toast.js';
import { AttachTray } from './attach.js';
import { bareCommand, commandAt, commandsFor, rankCommands } from '../commands.js';
import { findMentions, mentionAt, threadFile } from '../mention.js';
import { tr } from '../i18n.js';

const MAX_HEIGHT = 260;
const MAX_MENU = 340;
const LONG_PASTE = 20_000; // characters; more goes along as a file

export class Composer {
  /**
   * @param {object} o
   * @param {string} o.id           whose draft this is: a thread, 'new' or 'orchestrator'
   * @param {object} o.voice
   * @param {string} o.placeholder
   * @param {Node[]} [o.tools]
   * @param {(msg: { text: string, attachments: string[], steer: boolean }) => Promise<unknown>} o.onSend  rejects: the text comes back
   * @param {() => void} [o.onStop]
   * @param {() => object} [o.commands]    where "/" looks: { thread } or { machine, agent, cwd }
   * @param {Record<string, () => void>} [o.menus]  commands without anything behind them that open something here
   * @param {() => object} [o.mentions]    where "@" looks: { machine, cwd, thread? }
   * @param {() => string[]} [o.earlier]    what you sent before, oldest first, for the arrow up
   * @param {object} [o.talk]       how the microphone listens (voice.begin)
   * @param {boolean} [o.souffleur]
   */
  constructor(o) {
    Object.assign(this, { souffleur: true, commands: null, menus: {}, mentions: null, earlier: () => [], ...o });
    this.working = false;
    this.input = h('textarea.composer-input', {
      rows: 1,
      placeholder: o.placeholder,
      'aria-label': o.label ?? o.placeholder,
      oninput: () => this.changed(),
      onkeydown: (ev) => this.key(ev),
    });
    this.tray = new AttachTray({ to: o.to ?? null, pasteTarget: this.input, keep: o.to ? null : draftFiles(o.id), onChange: () => this.go && this.update() });
    this.input.addEventListener('paste', (ev) => this.paste(ev));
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
    clearTimeout(this.asking);
    this.dead = true;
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
    if (this.recallKey(ev)) return ev.preventDefault();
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
    const name = this.tray.hasFiles() ? null : bareCommand(this.input.value);
    const own = this.known?.some((c) => c.own && c.name === name) && this.menus[name];
    if (own) return this.openMenu(own);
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

  // --- what you sent before, and long texts ----------------------------------------------

  /** Arrow up in an empty box brings back what you sent; further up and down as long as you leave it as it is. */
  recallKey(ev) {
    const step = { ArrowUp: -1, ArrowDown: 1 }[ev.key];
    if (!step || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    const { recalled } = this;
    const on = recalled && this.input.value === recalled.text;
    if (!on && (step > 0 || this.input.value)) return false;
    const list = on ? recalled.list : this.earlier();
    const at = (on ? recalled.at : list.length) + step;
    if (at < 0 || !list.length) return Boolean(on);
    this.recalled = at < list.length ? { list, at, text: list[at] } : null;
    this.set(this.recalled?.text ?? '', { end: true });
    this.menu.hidden = true;
    this.input.setSelectionRange(this.input.value.length, this.input.value.length);
    return true;
  }

  paste(ev) {
    const text = ev.clipboardData?.getData('text/plain') ?? '';
    if (text.length < LONG_PASTE || ev.clipboardData.files.length) return;
    const before = this.tray.items.length;
    this.tray.add([new File([text], 'pasted-text.txt', { type: 'text/plain' })]);
    if (this.tray.items.length === before) return; // no room for another file
    ev.preventDefault();
    const item = this.tray.items.at(-1);
    toast(tr('The long text is attached as a file.'), {
      action: {
        label: tr('Put it in the message'),
        run: () => {
          this.tray.remove(item);
          this.insert(text);
        },
      },
      timeout: 12000,
    });
  }

  /** Put text where the cursor is, or in the place of what is from `from` on. */
  insert(text, from = this.input.selectionStart) {
    this.input.setRangeText(text, from, this.input.selectionEnd, 'end');
    this.input.focus();
    this.changed();
  }

  // --- "/" and "@" -----------------------------------------------------------------------

  offer() {
    clearTimeout(this.asking);
    const { value, selectionStart: caret } = this.input;
    const command = this.commands && commandAt(value, caret);
    if (command) return void this.offerCommands(command);
    const at = this.mentions && mentionAt(value, caret);
    if (at) return this.offerMentions(at);
    this.show([]);
  }

  async offerCommands({ sign, from, query }) {
    const { value } = this.input;
    const now = () => !this.dead && this.input.value === value;
    // Asking an agent that does not run yet takes a moment.
    const wait = setTimeout(() => now() && sign === '/' && !query && this.show([], tr('Looking for commands…')), 150);
    let list = [];
    let failed = null;
    try {
      list = this.known = await commandsFor(this.commands());
    } catch (err) {
      failed = err.message;
    }
    clearTimeout(wait);
    if (!now()) return;
    const hits = rankCommands(sign === '$' ? list.filter((c) => c.dollar) : list, query);
    this.show(
      hits.map((c) => {
        const whole = `${sign}${c.name}`;
        // One that needs something behind it opens its menu; otherwise you may want to write on.
        const menu = c.own && c.hint?.startsWith('<') && this.menus[c.name];
        return { label: whole, hint: c.hint, note: c.own ? tr(c.note) : c.note, tag: c.skill ? tr('Skill') : null, whole, command: true, take: () => (menu ? this.openMenu(menu) : this.insert(`${whole} `, from)) };
      }),
      failed && sign === '/' ? failed : null,
    );
  }

  /** The box is empty again, and what the command is about opens. */
  openMenu(open) {
    this.set('');
    setTimeout(open); // the click that chose it would close it again
  }

  offerMentions({ from, query }) {
    this.asking = setTimeout(async () => {
      const value = this.input.value;
      const hits = await findMentions(this.mentions(), query);
      // You typed on meanwhile: that asks again by itself.
      if (this.dead || this.input.value !== value) return;
      this.show(hits.map((m) => ({ ...m, take: () => this.takeMention(m, from) })));
    }, 120);
  }

  async takeMention({ text, thread }, from) {
    this.menu.hidden = true;
    if (text) return this.insert(`${text} `, from);
    this.insert(`${tr('“{name}” (attached)', { name: threadTitle(thread) })} `, from);
    try {
      const file = await threadFile(thread);
      if (!this.dead) this.tray.add([file]);
    } catch (err) {
      toastError(err);
    }
  }

  /** `text` stands there when there is nothing to choose. */
  show(hits, text = null) {
    this.menu.hidden = !hits.length && !text;
    this.menuText = text;
    this.hits = hits;
    this.at = 0;
    if (!this.menu.hidden) this.placeMenu();
    this.renderMenu();
  }

  /** Above the box, or below it where that has more room (a new thread on a phone). */
  placeMenu() {
    const box = this.el.getBoundingClientRect();
    const top = this.el.closest('.view')?.querySelector('.bar')?.getBoundingClientRect().bottom ?? 0;
    const above = box.top - top - 12;
    const below = (window.visualViewport?.height ?? innerHeight) - box.bottom - 12;
    const under = above < 200 && below > above;
    this.menu.classList.toggle('under', under);
    this.menu.style.maxHeight = `${Math.max(110, Math.min(MAX_MENU, under ? below : above))}px`;
  }

  renderMenu() {
    // The box keeps the focus, and with it the keyboard of a phone.
    const hold = (ev) => ev.preventDefault();
    clear(
      this.menu,
      this.hits.length
        ? this.hits.map((c, n) =>
            h(
              'button.menu-item',
              { type: 'button', role: 'option', tabindex: '-1', 'aria-selected': String(n === this.at), class: n === this.at ? 'at' : '', onmousedown: hold, onclick: () => c.take() },
              c.command
                ? h('span.menu-text', h('span.command-line', h('span.mono', c.label), c.hint ? h('span.command-hint', c.hint) : null, c.tag ? h('span.command-tag', c.tag) : null), c.note ? h('span.menu-note.one-line', c.note) : null)
                : [icon(c.icon), h('span.menu-text', h('span', c.label), h('span.menu-note', c.note))],
            ),
          )
        : h('p.menu-empty', this.menuText),
    );
    this.menu.children[this.at]?.scrollIntoView({ block: 'nearest' });
  }

  menuKey(ev) {
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    const hit = this.hits[this.at];
    if (!hit && ev.key !== 'Escape') return false;
    if (step) this.at = (this.at + step + this.hits.length) % this.hits.length;
    else if (ev.key === 'Tab' || (ev.key === 'Enter' && !ev.shiftKey && this.input.value !== hit.whole)) hit.take();
    else if (ev.key === 'Escape') this.menu.hidden = true;
    else return false;
    ev.preventDefault();
    ev.stopPropagation();
    if (step) this.renderMenu();
    return true;
  }
}
