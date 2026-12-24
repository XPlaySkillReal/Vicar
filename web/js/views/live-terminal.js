// The herdr tab of a session: its terminal itself, in the browser. What you
// press goes straight into it; Vicar's own shortcuts stay out of the way.

import { h, clear } from '../dom.js';
import { BASE } from '../ansi.js';
import { tr } from '../i18n.js';

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const FONT = "ui-monospace, 'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace";

let loading = null;
/** xterm.js, loaded with the first terminal you open. */
function loadXterm() {
  loading ??= Promise.all([
    import('../../vendor/xterm/xterm.mjs'),
    import('../../vendor/xterm/addon-fit.mjs'),
    new Promise((resolve, reject) => document.head.append(h('link', { rel: 'stylesheet', href: '/vendor/xterm/xterm.css', onload: resolve, onerror: () => reject(new Error('xterm.css')) }))),
  ])
    .then(([x, f]) => ({ Terminal: x.Terminal, FitAddon: f.FitAddon }))
    .catch((err) => {
      loading = null; // try again next time
      throw err;
    });
  return loading;
}

function theme() {
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  const colors = Object.fromEntries(NAMES.flatMap((n, i) => [[n, BASE[i]], [`bright${n[0].toUpperCase()}${n.slice(1)}`, BASE[i + 8]]]));
  return { ...colors, background: v('--term-bg'), foreground: v('--term-text'), cursor: v('--term-text'), cursorAccent: v('--term-bg'), selectionBackground: 'rgba(130, 160, 220, 0.4)' };
}

/**
 * Pasted text as a terminal sends it. Several lines are marked as pasted, so
 * that a line break in them does not send the first line off on its own.
 */
export function pasted(text) {
  const t = String(text).replace(/\x1b/g, '').replace(/\r?\n/g, '\r');
  return t.includes('\r') ? `\x1b[200~${t}\x1b[201~` : t;
}

const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

let count = 0;

export class LiveTerminal {
  constructor(sessionId, socket) {
    this.id = sessionId;
    this.socket = socket;
    this.n = 0; // the connection in use; 0: none
    this.ready = false;
    this.wantFocus = false;
    this.screen = h('div.live-screen');
    this.over = h('div.live-over', { role: 'status' });
    this.hint = h('div.live-hint');
    this.el = h('div.live-wrap', h('div.live-box', this.screen, this.over), this.hint);
    // Keys belong to the session: nothing gets past here to Vicar's shortcuts.
    for (const type of ['keydown', 'keyup', 'keypress']) this.screen.addEventListener(type, (ev) => ev.stopPropagation());
    this.screen.addEventListener(
      'paste',
      (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const text = ev.clipboardData?.getData('text/plain');
        if (text) this.type(pasted(text));
      },
      true,
    );
    for (const type of ['dragover', 'drop']) this.el.addEventListener(type, (ev) => ev.preventDefault());
    for (const type of ['focusin', 'focusout']) this.screen.addEventListener(type, () => this.renderHint());
    this.bindTouch();
    this.renderHint();
  }

  /** Connect; `takeover`: even if another client has this terminal. */
  async open({ takeover = false } = {}) {
    this.disconnect();
    const n = ++count;
    this.n = n;
    this.say(tr('Connecting…'));
    try {
      const lib = await loadXterm();
      if (this.n !== n) return;
      if (!this.term) this.build(lib);
    } catch (err) {
      if (this.n === n) this.ended(tr('The terminal could not be loaded: {error}', { error: err.message }));
      return;
    }
    this.fit.fit();
    const { cols, rows } = this.term;
    if (!this.socket.sendNow({ type: 'term.open', n, session: this.id, cols, rows, takeover })) this.ended(tr('No connection to Vicar.'));
  }

  build({ Terminal, FitAddon }) {
    this.term = new Terminal({
      fontFamily: FONT,
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 0, // herdr has the scrollback, the wheel moves it there
      theme: theme(),
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.attachCustomKeyEventHandler((ev) => this.onKey(ev));
    this.term.attachCustomWheelEventHandler((ev) => {
      ev.preventDefault();
      const cell = this.cellHeight();
      const rows = ev.deltaMode === 1 ? ev.deltaY : ev.deltaMode === 2 ? ev.deltaY * this.term.rows : ev.deltaY / cell;
      this.scroll(rows, ev);
      return false;
    });
    this.term.open(this.screen);
    this.term.onData((data) => this.type(data));
    this.term.onResize(({ cols, rows }) => this.send({ type: 'term.resize', cols, rows }));
    this.resizeObs = new ResizeObserver(() => {
      clearTimeout(this.fitTimer);
      this.fitTimer = setTimeout(() => this.screen.isConnected && this.screen.clientWidth && this.fit.fit(), 80);
    });
    this.resizeObs.observe(this.screen);
    if (this.wantFocus) this.term.focus();
  }

  /** false: not for the terminal, the browser does what it does. */
  onKey(ev) {
    const ctrl = (ev.ctrlKey || ev.metaKey) && !ev.altKey;
    const key = ev.key.toLowerCase();
    // Pasting is the browser's: it has the clipboard.
    if ((ctrl && key === 'v') || (ev.shiftKey && key === 'insert')) return false;
    // With text marked, copy it; the next Ctrl+C is the session's again.
    if (ctrl && key === 'c' && (this.term.hasSelection() || ev.shiftKey || ev.metaKey)) {
      ev.preventDefault();
      if (ev.type === 'keydown' && this.term.hasSelection()) {
        navigator.clipboard?.writeText(this.term.getSelection()).catch(() => {});
        this.term.clearSelection();
      }
      return false;
    }
    // A new line instead of sending, in the form agents understand.
    if (key === 'enter' && ev.shiftKey && !ctrl && !ev.altKey) {
      ev.preventDefault();
      if (ev.type === 'keydown') this.type('\x1b\r');
      return false;
    }
    return true;
  }

  cellHeight() {
    return this.screen.clientHeight / (this.term?.rows || 24) || 17;
  }

  /** Move by `rows` (down is positive); parts of a row add up. */
  scroll(rows, at) {
    this.scrolled = (this.scrolled ?? 0) + rows;
    const lines = Math.trunc(this.scrolled);
    if (!lines) return;
    this.scrolled -= lines;
    const box = this.screen.getBoundingClientRect();
    const column = Math.floor(((at.clientX - box.left) / box.width) * this.term.cols);
    const row = Math.floor((at.clientY - box.top) / this.cellHeight());
    this.send({ type: 'term.scroll', up: lines < 0, lines: Math.abs(lines), column, row });
  }

  bindTouch() {
    let y = null;
    this.screen.addEventListener('touchstart', (ev) => (y = ev.touches.length === 1 ? ev.touches[0].clientY : null), { passive: true });
    this.screen.addEventListener(
      'touchmove',
      (ev) => {
        if (y === null || !this.term) return;
        ev.preventDefault();
        const t = ev.touches[0];
        this.scroll((y - t.clientY) / this.cellHeight(), t);
        y = t.clientY;
      },
      { passive: false },
    );
  }

  send(msg) {
    return Boolean(this.ready && this.socket.sendNow({ ...msg, n: this.n }));
  }

  type(data) {
    // Never kept for later: it would arrive in a screen you did not see.
    if (this.ready && !this.send({ type: 'term.input', data })) this.ended(tr('No connection to Vicar.'));
  }

  onMessage(msg) {
    if (msg.n !== this.n) return;
    if (msg.type === 'term.data') {
      if (!this.ready) {
        this.ready = true;
        this.say(null);
        // The window may have changed size while it connected.
        this.send({ type: 'term.resize', cols: this.term.cols, rows: this.term.rows });
      }
      this.term.write(fromBase64(msg.data));
    } else if (msg.type === 'term.closed') {
      if (msg.busy) this.ended(tr('This terminal is open somewhere else.'), { takeover: true });
      else this.ended(msg.reason);
    }
  }

  ended(reason, { takeover = false } = {}) {
    this.n = 0;
    this.ready = false;
    this.say(
      reason,
      h(
        'button.btn.small',
        {
          type: 'button',
          onclick: () => {
            this.focus();
            this.open({ takeover });
          },
        },
        takeover ? tr('Use it here') : tr('Connect again'),
      ),
    );
  }

  /** Over the screen: why nothing can be typed right now. */
  say(text, button = null) {
    this.over.hidden = !text;
    clear(this.over, text ? h('p', text) : null, button);
    this.renderHint();
  }

  renderHint() {
    const on = this.ready && this.screen.contains(document.activeElement);
    this.el.classList.toggle('typing', on);
    this.hint.textContent = !this.ready ? '' : on ? tr('Every key goes straight into this session.') : tr('Click into the terminal to type.');
  }

  focus() {
    this.wantFocus = true;
    this.term?.focus();
  }

  disconnect() {
    if (this.n) this.socket.sendNow({ type: 'term.close', n: this.n });
    this.n = 0;
    this.ready = false;
    this.wantFocus = this.screen.contains(document.activeElement) || this.wantFocus;
  }

  dispose() {
    this.disconnect();
    clearTimeout(this.fitTimer);
    this.resizeObs?.disconnect();
    this.term?.dispose();
    this.term = null;
    this.el.remove();
  }
}
