import { h, clear, icon } from '../dom.js';
import { post } from '../api.js';
import { ansiToHtml } from '../ansi.js';
import { state, on, findSession, glyph, sessionTitle, agentName, STATUS_LABEL, tildify } from '../store.js';
import { toast, toastError } from '../toast.js';
import { questionCard } from './question-card.js';
import { tr } from '../i18n.js';

const KEYS = [
  ['Enter', 'enter'],
  ['Esc', 'esc'],
  ['Ctrl+C', 'ctrl+c'],
  ['↑', 'up'],
  ['↓', 'down'],
  ['Tab', 'tab'],
  ['1', '1'],
  ['2', '2'],
  ['3', '3'],
  ['y', 'y'],
  ['n', 'n'],
];

export class SessionView {
  constructor(id, ctx) {
    this.id = id;
    this.ctx = ctx;
    this.mode = 'screen';
    this.unsubs = [];
    this.lastText = null;

    this.head = h('div.grow', { style: { minWidth: 0 } });
    this.glyph = h('span.glyph');
    this.modeSeg = h('div.segmented');
    const topbar = h(
      'header.topbar',
      h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
      this.glyph,
      this.head,
      this.modeSeg,
      h('button.btn.small.ghost', { title: tr('Show this pane in herdr'), onclick: () => this.focus() }, icon('focus'), h('span.hide-narrow', tr('Focus in herdr'))),
    );
    this.pre = h('pre');
    this.term = h('div.terminal', { tabindex: 0, 'aria-label': tr('Terminal output') }, h('div.term-empty', tr('Loading…')));
    this.box = h('textarea.input', {
      rows: 2,
      style: { minHeight: '44px', height: '44px' },
      placeholder: tr('Message this agent directly…'),
      onkeydown: (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          this.send();
        }
      },
      oninput: () => {
        this.box.style.height = 'auto';
        this.box.style.height = Math.min(200, this.box.scrollHeight + 2) + 'px';
      },
    });
    this.sendBtn = h('button.btn.primary', { onclick: () => this.send() }, icon('send'), tr('Send'));
    const compose = h(
      'div.session-compose',
      h('div.row', { style: { alignItems: 'flex-end' } }, h('div.grow', this.box), this.sendBtn),
      h(
        'div.keys',
        h('span.faint', { style: { fontSize: '12px', alignSelf: 'center', marginRight: '4px' } }, tr('Keys')),
        KEYS.map(([label, key]) => h('button.btn', { title: tr('Send {key}', { key: label }), onclick: () => this.key(key) }, label)),
      ),
    );
    this.askBox = h('div.session-ask');
    this.el = h('section.session-view', topbar, this.term, this.askBox, compose);

    this.unsubs.push(
      on('fleet', () => this.renderHead()),
      on('questions', () => this.renderAsk()),
      on('screen', (_v, msg) => this.onScreen(msg)),
      on('rewatch', () => this.watch()),
    );
    this.renderHead();
    this.renderMode();
    this.renderAsk();
    this.watch();
    // Nobody looks at a hidden tab: don't keep reading the pane for it.
    this.onVisibility = () => (document.hidden ? this.ctx.socket.send({ type: 'unwatch' }) : this.watch());
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  /** The question this agent waits on, with its options as buttons. */
  renderAsk() {
    const q = (state.questions ?? []).find((x) => x.sessionId === this.id);
    // Its own screen is right above: no need to repeat an unreadable one.
    clear(this.askBox, q ? questionCard({ ...q, screen: '' }, { showLabel: false }) : null);
  }

  mounted() {
    if (matchMedia('(pointer: fine)').matches) this.box.focus();
  }

  destroy() {
    this.unsubs.forEach((u) => u());
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.ctx.socket.send({ type: 'unwatch' });
  }

  get session() {
    return findSession(this.id);
  }

  watch() {
    if (document.hidden) return;
    this.ctx.socket.send({ type: 'watch', session: this.id, mode: this.mode });
  }

  renderMode() {
    const set = (m) => {
      this.mode = m;
      this.lastText = null;
      this.renderMode();
      this.watch();
    };
    clear(
      this.modeSeg,
      h('button', { class: this.mode === 'screen' ? 'on' : '', onclick: () => set('screen'), title: tr('What the terminal shows now') }, tr('Screen')),
      h('button', { class: this.mode === 'history' ? 'on' : '', onclick: () => set('history'), title: tr('Scrollback, unwrapped') }, tr('History')),
    );
  }

  renderHead() {
    const s = this.session;
    if (!s) {
      clear(this.head, h('h1', tr('Session not found')), h('div.sub', tr('It may have been closed. Pick another one on the left.')));
      this.glyph.textContent = '?';
      return;
    }
    this.glyph.textContent = glyph(s.agent);
    const where = [s.machine.label, s.workspace.label, tildify(s.cwd)].filter(Boolean).join(' · ');
    clear(
      this.head,
      h(
        'div.row',
        { style: { gap: '10px' } },
        h('h1', sessionTitle(s)),
        s.name && s.agent ? h('span.badge', agentName(s.agent)) : null,
        h(`span.dot.${s.status}`),
        STATUS_LABEL[s.status] ? h(`span.status-text.${s.status}`, tr(STATUS_LABEL[s.status])) : null,
      ),
      h('div.sub', where),
    );
    this.box.placeholder = s.agent ? tr('Message {name} directly…', { name: sessionTitle(s) }) : tr('Type a command for this shell…');
    this.el.classList.toggle('offline', s.machine.status !== 'online');
  }

  onScreen(msg) {
    if (msg.session !== this.id || msg.mode !== this.mode) return;
    if (msg.error) {
      clear(this.term, h('div.term-empty', msg.error));
      this.lastText = null;
      return;
    }
    if (msg.text === this.lastText) return;
    const stick = this.lastText === null || this.term.scrollHeight - this.term.scrollTop - this.term.clientHeight < 60;
    this.lastText = msg.text;
    const text = this.mode === 'screen' ? msg.text.replace(/\s+$/, '') : msg.text;
    this.pre.innerHTML = ansiToHtml(text) || ' ';
    if (!this.term.contains(this.pre)) clear(this.term, this.pre);
    if (stick) this.term.scrollTop = this.term.scrollHeight;
  }

  async send() {
    const text = this.box.value;
    if (!text.trim()) return;
    this.sendBtn.disabled = true;
    try {
      await post(`/api/sessions/${encodeURIComponent(this.id)}/prompt`, { text });
      this.box.value = '';
      this.box.style.height = '44px';
    } catch (err) {
      if (err.code === 'agent_blocked') toast(tr('The agent is waiting for an answer. Pick one of its options above, or use the key buttons (for example 1, y or Enter).'), { level: 'warn' });
      else toastError(err);
    } finally {
      this.sendBtn.disabled = false;
      this.box.focus();
    }
  }

  async key(k) {
    try {
      await post(`/api/sessions/${encodeURIComponent(this.id)}/keys`, { keys: [k] });
    } catch (err) {
      toastError(err);
    }
  }

  async focus() {
    try {
      await post(`/api/sessions/${encodeURIComponent(this.id)}/focus`);
      toast(tr('Focused in herdr.'), { timeout: 2000 });
    } catch (err) {
      toastError(err);
    }
  }
}
