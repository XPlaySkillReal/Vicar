import { h, clear, icon } from '../dom.js';
import { post, del } from '../api.js';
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
  ['PgUp', 'pageup'],
  ['PgDn', 'pagedown'],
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
    // Scrollback above the live screen, one element per line so that loading
    // more above (or dropping old lines) keeps what you are reading in place.
    this.hist = h('div.term-history', { hidden: true });
    this.history = '';
    this.histLines = [];
    this.more = false;
    this.term = h('div.terminal', { tabindex: 0, 'aria-label': tr('Terminal output') }, h('div.term-empty', tr('Loading…')));
    // Follow the newest output unless you scrolled up to read; keep doing so
    // while the box below grows, a question card comes and goes, or the
    // window changes size.
    this.stuck = true;
    this.term.addEventListener('scroll', () => {
      // Our own jump to the bottom reports a frame late, when the box below
      // may have grown again: still at the bottom as far as you are concerned.
      if (this.term.scrollTop === this.autoTop) this.stuck = true;
      else this.stuck = this.term.scrollHeight - this.term.scrollTop - this.term.clientHeight < 40;
      this.maybeMore();
      this.maybeLess();
      // Far up: a way back down.
      const far = this.term.scrollHeight - this.term.scrollTop - this.term.clientHeight > this.term.clientHeight;
      this.latestBtn.hidden = !(this.agentPages || far);
    });
    this.resizeObs = new ResizeObserver(() => this.stuck && this.toBottom());
    this.resizeObs.observe(this.term);
    // Agents with a view of their own (Claude Code, OpenCode) keep older
    // output there, not in the terminal: scrolling up past the top pages
    // their view back, and "Back to the latest" returns it.
    this.agentPages = 0;
    this.latestBtn = h('button.btn.small.term-latest', { type: 'button', hidden: true, onclick: () => this.agentLatest() }, tr('Back to the latest'));
    this.termWrap = h('div.term-wrap', this.term, this.latestBtn);
    this.term.addEventListener('wheel', (ev) => ev.deltaY < 0 && this.pastTop(), { passive: true });
    let touchY = null;
    this.term.addEventListener('touchstart', (ev) => (touchY = this.term.scrollTop <= 0 ? ev.touches[0].clientY : null), { passive: true });
    this.term.addEventListener('touchend', (ev) => {
      if (touchY !== null && this.term.scrollTop <= 0 && ev.changedTouches[0].clientY - touchY > 60) this.pastTop();
      touchY = null;
    });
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
        // Measuring shrinks the box for a moment, the terminal above grows and
        // the browser cuts its scroll position: put it back at the bottom.
        this.box.style.height = 'auto';
        this.box.style.height = Math.min(200, this.box.scrollHeight + 2) + 'px';
        if (this.stuck) this.toBottom();
      },
    });
    this.sendBtn = h('button.btn.primary', { onclick: () => this.send() }, icon('send'), tr('Send'));
    // While the agent works: hold the message until its turn is over.
    this.laterBtn = h(
      'button.btn',
      { type: 'button', hidden: true, title: tr('Send this when the agent is done with its current task'), onclick: () => this.sendLater() },
      icon('clock'),
      h('span.hide-narrow', tr('When done')),
    );
    this.laterBox = h('div.later-list');
    const compose = h(
      'div.session-compose',
      this.laterBox,
      h('div.row', { style: { alignItems: 'flex-end' } }, h('div.grow', this.box), this.laterBtn, this.sendBtn),
      h(
        'div.keys',
        h('span.faint', { style: { fontSize: '12px', alignSelf: 'center', marginRight: '4px' } }, tr('Keys')),
        KEYS.map(([label, key]) => h('button.btn', { title: tr('Send {key}', { key: label }), onclick: () => this.key(key) }, label)),
      ),
    );
    this.askBox = h('div.session-ask');
    this.el = h('section.session-view', topbar, this.termWrap, this.askBox, compose);

    this.unsubs.push(
      on('fleet', () => this.renderHead()),
      on('questions', () => this.renderAsk()),
      on('later', () => this.renderLater()),
      on('screen', (_v, msg) => this.onScreen(msg)),
      on('rewatch', () => this.watch()),
    );
    this.renderHead();
    this.renderMode();
    this.renderAsk();
    this.renderLater();
    this.keyHandler = (ev) => this.onKey(ev);
    document.addEventListener('keydown', this.keyHandler);
    this.watch();
    // Nobody looks at a hidden tab: don't keep reading the pane for it.
    this.onVisibility = () => (document.hidden ? this.ctx.socket.send({ type: 'unwatch' }) : this.watch());
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  /** The question this agent waits on, with its options to pick. */
  renderAsk() {
    const q = (state.questions ?? []).find((x) => x.sessionId === this.id);
    // Its own screen is right above: no need to repeat an unreadable one.
    this.card = q ? questionCard({ ...q, screen: '' }, { showLabel: false, keys: matchMedia('(pointer: fine)').matches }) : null;
    clear(this.askBox, this.card);
  }

  /** 1–9 pick an option of the open question, unless you are typing somewhere. */
  onKey(ev) {
    if (!this.card?.isConnected || !/^[1-9]$/.test(ev.key) || ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat) return;
    const el = document.activeElement;
    if ((el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) || document.querySelector('.modal-backdrop')) return;
    ev.preventDefault();
    this.card.choose(Number(ev.key) - 1);
  }

  mounted() {
    // With a question open, the keys answer it; otherwise you can type right away.
    if (matchMedia('(pointer: fine)').matches && !this.card) this.box.focus();
  }

  destroy() {
    clearTimeout(this.moreTimer);
    clearTimeout(this.lessTimer);
    this.resizeObs.disconnect();
    document.removeEventListener('keydown', this.keyHandler);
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
      this.history = '';
      this.histLines = [];
      this.hist.textContent = '';
      this.hist.hidden = true;
      this.more = false;
      this.grown = false;
      this.stuck = true;
      clear(this.term, h('div.term-empty', tr('Loading…')));
      this.renderMode();
      this.watch();
    };
    clear(
      this.modeSeg,
      h('button', { class: this.mode === 'screen' ? 'on' : '', onclick: () => set('screen'), title: tr('What the terminal shows now') }, tr('Screen')),
      h('button', { class: this.mode === 'history' ? 'on' : '', onclick: () => set('history'), title: tr('Everything so far, as plain text') }, tr('History')),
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
    this.laterBtn.hidden = !(s.agent && (s.status === 'working' || s.status === 'blocked'));
    this.el.classList.toggle('offline', s.machine.status !== 'online');
  }

  onScreen(msg) {
    if (msg.session !== this.id || msg.mode !== this.mode) return;
    if (msg.error) {
      clear(this.term, h('div.term-empty', msg.error));
      this.lastText = null;
      this.history = '';
      this.histLines = [];
      this.hist.textContent = '';
      return;
    }
    this.more = Boolean(msg.more);
    this.source = msg.source;
    this.hist.classList.toggle('transcript', msg.source === 'transcript');
    // History mode is all scrollback; Screen mode the live screen below it.
    const history = this.mode === 'history' ? msg.text : (msg.history ?? this.history);
    const text = this.mode === 'history' ? '' : msg.text.replace(/\s+$/, '');
    if (!this.term.contains(this.hist)) clear(this.term, this.hist, this.pre);
    if (history !== this.history) {
      this.history = history;
      this.moreAsked = false;
      this.setHistory(history);
    }
    if (text !== this.lastText) {
      this.lastText = text;
      this.pre.innerHTML = ansiToHtml(text) || ' ';
      this.pre.hidden = this.mode === 'history';
    }
    if (this.stuck) this.toBottom();
    else this.maybeMore();
  }

  /**
   * Swap the scrollback with as few changes as possible (lines added above,
   * added below, or dropped above) and keep the line you are reading where
   * it is on the screen.
   */
  setHistory(text) {
    const next = text ? text.split('\n') : [];
    const prev = this.histLines;
    const box = this.hist;
    const anchor = this.stuck ? null : this.firstVisibleLine();
    const anchorTop = anchor?.getBoundingClientRect().top;
    const line = (t) => {
      if (!t) return h('div', ' ');
      // Indentation and a leading marker (● ❯ ⎿) become a hanging indent, so
      // wrapped lines stay under their text instead of starting at the edge.
      const m = /^( *)([●❯⎿!] +)?/.exec(t);
      const pad = m[1].length;
      const hang = m[2]?.length ?? 0;
      if (!pad && !hang) return h('div', t);
      const el = h('div', t.slice(pad));
      el.style.paddingLeft = `${pad + hang}ch`;
      if (hang) el.style.textIndent = `-${hang}ch`;
      return el;
    };
    let pre = 0;
    while (pre < prev.length && pre < next.length && prev[pre] === next[pre]) pre++;
    let suf = 0;
    while (suf < prev.length - pre && suf < next.length - pre && prev[prev.length - 1 - suf] === next[next.length - 1 - suf]) suf++;
    // Old lines dropped above and new ones added below: find where the rest starts.
    let drop = -1;
    if (pre === 0 && suf === 0 && prev.length && next.length) {
      for (let k = 1; k < prev.length; k++) {
        if (prev[k] !== next[0] || prev.length - k > next.length) continue;
        let same = true;
        for (let i = k; i < prev.length && same; i++) same = prev[i] === next[i - k];
        if (same) {
          drop = k;
          break;
        }
      }
    }
    if (drop > 0) {
      for (let i = 0; i < drop; i++) box.firstChild.remove();
      box.append(...next.slice(prev.length - drop).map(line));
    } else {
      const kids = [...box.children];
      for (let i = pre; i < prev.length - suf; i++) kids[i].remove();
      const added = next.slice(pre, next.length - suf).map(line);
      const before = kids[prev.length - suf] ?? null;
      for (const el of added) box.insertBefore(el, before);
    }
    this.histLines = next;
    box.hidden = !next.length;
    if (anchor?.isConnected) this.term.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
  }

  /** The first scrollback line at the top of the view (binary search: lines are in order). */
  firstVisibleLine() {
    const kids = this.hist.children;
    if (this.hist.hidden || !kids.length) return null;
    const top = this.term.getBoundingClientRect().top;
    let lo = 0;
    let hi = kids.length - 1;
    if (kids[hi].getBoundingClientRect().bottom <= top) return null;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (kids[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
      else hi = mid;
    }
    return kids[lo];
  }

  /** Near the top of what is loaded: ask for more. */
  maybeMore() {
    if (!this.more || this.moreAsked || this.term.scrollTop > 800) return;
    this.moreAsked = true;
    this.grown = true;
    this.ctx.socket.send({ type: 'more' });
    clearTimeout(this.moreTimer);
    this.moreTimer = setTimeout(() => (this.moreAsked = false), 5000);
  }

  /** Back at the newest output for a while: the usual amount of scrollback again. */
  maybeLess() {
    if (!this.grown || !this.stuck || this.lessTimer) return;
    this.lessTimer = setTimeout(() => {
      this.lessTimer = null;
      if (!this.stuck || !this.grown) return;
      this.grown = false;
      this.ctx.socket.send({ type: 'less' });
    }, 15000);
  }

  /** Scrolled up past everything Vicar has: page the agent's own view back. */
  pastTop() {
    if (this.term.scrollTop > 0 || this.mode !== 'screen' || !this.session?.agent) return;
    // Only once Vicar has nothing more of its own; a transcript is all of it.
    if (this.more || this.source === 'transcript') return;
    const now = Date.now();
    if (now - (this.pagedAt ?? 0) < 350) return;
    this.pagedAt = now;
    this.agentPages++;
    this.latestBtn.hidden = false;
    this.key('pageup');
  }

  agentLatest() {
    const n = this.agentPages;
    this.agentPages = 0;
    this.latestBtn.hidden = true;
    this.stuck = true;
    this.toBottom();
    // Claude Code jumps with Ctrl+End; elsewhere page down as often as up.
    if (!n) return;
    if (this.session?.agent === 'claude') this.key('ctrl+end');
    else this.key(...Array(Math.min(n + 1, 12)).fill('pagedown'));
  }

  toBottom() {
    this.term.scrollTop = this.term.scrollHeight;
    this.autoTop = this.term.scrollTop;
  }

  async send() {
    const text = this.box.value;
    if (!text.trim()) return;
    this.sendBtn.disabled = true;
    try {
      await post(`/api/sessions/${encodeURIComponent(this.id)}/prompt`, { text });
      this.agentPages = 0;
      this.latestBtn.hidden = true;
      this.stuck = true;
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

  /** Messages waiting for this agent to finish, oldest first. */
  renderLater() {
    const items = (state.later ?? []).filter((i) => i.sessionId === this.id);
    clear(
      this.laterBox,
      items.length ? h('div.later-head', icon('clock'), tr('Sent when {name} is done:', { name: this.session ? sessionTitle(this.session) : tr('the agent') })) : null,
      items.map((i) =>
        h(
          'div.later-item',
          h('span.later-text', { title: i.text }, i.text),
          i.error ? h('span.badge.warn', { title: i.error }, tr('not sent yet')) : null,
          h('button.icon-btn', { type: 'button', title: tr('Don’t send'), 'aria-label': tr('Don’t send'), onclick: () => this.cancelLater(i.id) }, icon('close')),
        ),
      ),
    );
  }

  async sendLater() {
    const text = this.box.value;
    if (!text.trim()) return this.box.focus();
    this.laterBtn.disabled = true;
    try {
      await post(`/api/sessions/${encodeURIComponent(this.id)}/later`, { text });
      this.box.value = '';
      this.box.style.height = '44px';
    } catch (err) {
      toastError(err);
    } finally {
      this.laterBtn.disabled = false;
      this.box.focus();
    }
  }

  async cancelLater(id) {
    try {
      await del(`/api/later/${encodeURIComponent(id)}`);
    } catch (err) {
      toastError(err);
    }
  }

  async key(...keys) {
    try {
      await post(`/api/sessions/${encodeURIComponent(this.id)}/keys`, { keys });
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
