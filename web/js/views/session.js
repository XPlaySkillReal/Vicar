import { h, clear, clockTime, icon } from '../dom.js';
import { post, del } from '../api.js';
import { ansiToHtml, cutAnsi, stripAnsi } from '../ansi.js';
import { parseChat } from '../chat-parse.js';
import { blockEl } from '../chat-view.js';
import { state, on, findSession, glyph, sessionTitle, agentName, STATUS_LABEL, shownStatus, tildify } from '../store.js';
import { toast, toastError } from '../toast.js';
import { QuestionCards } from './question-card.js';
import { usageStrip } from './usage.js';
import { askCloseSession } from './close-session.js';
import { renameButton } from './rename-session.js';
import { AttachTray } from './attach.js';
import { ChangesPane } from './changes.js';
import { LiveTerminal } from './live-terminal.js';
import { draftFiles, draftText, keepText } from '../drafts.js';
import { bindTalk } from '../talk.js';
import { tr } from '../i18n.js';

const VIEW_PREF = 'vicar.sessionView';

/**
 * Swap a list of children for a new one with as few changes as possible, so
 * what you are reading stays in place: unchanged items are kept, new ones
 * added above or below, gone ones removed. `prev`/`next` are keys;
 * `make(i)` builds the element for next[i].
 */
function syncChildren(box, prev, next, make) {
  const kids = [...box.children];
  let pre = 0;
  while (pre < prev.length && pre < next.length && prev[pre] === next[pre]) pre++;
  let suf = 0;
  while (suf < prev.length - pre && suf < next.length - pre && prev[prev.length - 1 - suf] === next[next.length - 1 - suf]) suf++;
  if (!prev.length || pre + suf >= prev.length / 2) {
    // Changed in one place (usually the end): replace just that.
    for (let i = pre; i < prev.length - suf; i++) kids[i].remove();
    const before = kids[prev.length - suf] ?? null;
    for (let i = pre; i < next.length - suf; i++) box.insertBefore(make(i), before);
    return;
  }
  // Both ends changed (more loaded above while the live end moved, or old
  // items dropped above): keep the longest unchanged run, found from a few
  // items in the middle of the old list, and rebuild around it.
  let best = null;
  for (const p of [prev.length >> 1, prev.length >> 2, (prev.length * 3) >> 2]) {
    let tries = 0;
    for (let j = 0; j < next.length && tries < 40; j++) {
      if (next[j] !== prev[p]) continue;
      tries++;
      const d = j - p;
      let a = p;
      let b = p + 1;
      while (a > 0 && a - 1 + d >= 0 && prev[a - 1] === next[a - 1 + d]) a--;
      while (b < prev.length && b + d < next.length && prev[b] === next[b + d]) b++;
      if (!best || b - a > best.b - best.a) best = { a, b, d };
    }
    if (best && best.b - best.a >= prev.length / 2) break;
  }
  if (!best) {
    box.replaceChildren(...next.map((_, i) => make(i)));
    return;
  }
  const { a, b, d } = best;
  for (let i = 0; i < a; i++) kids[i].remove();
  for (let i = b; i < prev.length; i++) kids[i].remove();
  for (let i = 0; i < a + d; i++) box.insertBefore(make(i), kids[a]);
  for (let i = b + d; i < next.length; i++) box.append(make(i));
}

/** The first child at the top of the scrolled view (binary search: children are in order). */
function firstVisibleChild(box, view) {
  const kids = box.children;
  if (box.hidden || !kids.length) return null;
  const top = view.getBoundingClientRect().top;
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

// The key buttons, in groups: control, moving, answering.
const KEYS = [
  [
    ['Enter', 'enter'],
    ['Esc', 'esc'],
    ['Tab', 'tab'],
    ['Ctrl+C', 'ctrl+c'],
  ],
  [
    ['↑', 'up'],
    ['↓', 'down'],
    ['PgUp', 'pageup'],
    ['PgDn', 'pagedown'],
  ],
  [
    ['1', '1'],
    ['2', '2'],
    ['3', '3'],
    ['y', 'y'],
    ['n', 'n'],
  ],
];

export class SessionView {
  constructor(id, ctx) {
    this.id = id;
    this.ctx = ctx;
    // chat: the conversation laid out to read; screen: the terminal as it is.
    // Both read the same. herdr: the terminal itself, to type into.
    // changes: what git says about its folder; the screen is read on behind it.
    const kept = localStorage.getItem(VIEW_PREF);
    this.view = ['chat', 'screen', 'herdr'].includes(kept) ? kept : 'chat';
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
      h('button.icon-btn', { type: 'button', title: tr('Show this pane in herdr'), 'aria-label': tr('Show this pane in herdr'), onclick: () => this.focus() }, icon('focus')),
      (this.renameBox = h('span.rename-box')),
      (this.closeBtn = h('button.icon-btn', { title: tr('Delete session'), 'aria-label': tr('Delete session'), onclick: () => askCloseSession(this.id) }, icon('trash'))),
    );
    this.pre = h('pre');
    // Scrollback above the live screen, one element per line so that loading
    // more above (or dropping old lines) keeps what you are reading in place.
    this.hist = h('div.term-history', { hidden: true });
    this.history = '';
    this.histShown = null;
    this.histLines = [];
    this.screenAnsi = '';
    this.more = false;
    this.chatList = h('div.cv-list');
    this.chatLive = h('pre.cv-live', { hidden: true });
    this.chatEmpty = h('div.term-empty', { hidden: true }, tr('Nothing here yet.'));
    this.chat = h('div.cv', this.chatList, this.chatEmpty, this.chatLive);
    this.chatKeys = [];
    this.term = h('div.terminal', { tabindex: 0, 'aria-label': tr('Terminal output') }, h('div.term-empty', tr('Loading…')));
    // Follow the newest output unless you scrolled up to read; keep doing so
    // while the box below grows, a question card comes and goes, or the
    // window changes size.
    this.stuck = true;
    this.term.addEventListener('scroll', () => {
      // Our own jump to the bottom reports a frame late, when the box below
      // may have grown again: still at the bottom as far as you are concerned.
      if (this.shown === 'changes') return;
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
    this.box = h('textarea', {
      rows: 1,
      placeholder: tr('Message this agent directly…'),
      onkeydown: (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          this.send();
        }
      },
      oninput: () => {
        keepText(this.id, this.box.value);
        this.fitBox();
      },
    });
    this.sendBtn = h('button.btn.primary', { type: 'button', title: tr('Send'), 'aria-label': tr('Send'), onclick: () => this.send() }, icon('send'), h('span.hide-narrow', tr('Send')));
    // While the agent works: hold the message until its turn is over.
    this.laterBtn = h(
      'button.btn.ghost',
      { type: 'button', hidden: true, title: tr('Send this when the agent is done with its current task'), onclick: () => this.sendLater() },
      icon('clock'),
      h('span.hide-narrow', tr('When done')),
    );
    // What you say goes into the box, to check and send.
    this.mic = h('button.icon-btn.session-mic', { type: 'button', title: tr('Hold to talk, or tap to start'), 'aria-label': tr('Hold to talk, or tap to start') }, icon('mic'));
    bindTalk(this.mic, ctx.voice, () => ({ target: id }));
    this.liveLine = h('div.live-line', { hidden: true });
    this.laterBox = h('div.later-list');
    const compose = (this.compose = h('div.session-compose'));
    // Files go into the agent's folder; their paths go with the prompt.
    this.tray = new AttachTray({ dropZone: compose, pasteTarget: this.box, keep: draftFiles(id), onChange: () => this.stuck && this.toBottom() });
    clear(
      compose,
      this.laterBox,
      this.liveLine,
      h('div.compose-box', this.tray.el, h('div.compose-row', this.tray.button, this.mic, this.box, this.laterBtn, this.sendBtn)),
      h(
        'div.keys',
        { role: 'group', 'aria-label': tr('Keys') },
        KEYS.map((group) =>
          h(
            'div.key-group',
            group.map(([label, key]) => h('button.key', { type: 'button', title: tr('Send {key}', { key: label }), 'aria-label': tr('Send {key}', { key: label }), onclick: () => this.key(key) }, label)),
          ),
        ),
      ),
    );
    this.askBox = h('div.session-ask');
    this.usageStrip = usageStrip(() => this.session);
    this.overlapBox = h('div.callout.warn.session-overlap', { hidden: true });
    this.el = h('section.session-view', topbar, this.usageStrip, this.overlapBox, this.termWrap, this.askBox, compose);
    this.tray.bindDrop(this.termWrap); // dropping a file on the conversation works too

    this.unsubs.push(
      on('fleet', () => this.renderHead()),
      on('overlaps', () => this.renderOverlap()),
      on('questions', () => this.renderAsk()),
      on(['later', 'usage'], () => this.renderLater()),
      on('voiceui', () => this.renderVoice()),
      on('voicelevel', (level) => this.mic.style.setProperty('--level', String(level))),
      on('dictated', (_v, target) => target === id && this.takeDraft()),
      on('screen', (_v, msg) => this.onScreen(msg)),
      on('term', (_v, msg) => this.live?.onMessage(msg)),
      on('unwatched', () => this.live?.ended(tr('No connection to Vicar.'))),
      on('rewatch', () => this.watch()),
    );
    this.box.value = draftText(id);
    this.renderHead();
    this.renderOverlap();
    this.renderMode();
    this.renderAsk();
    this.renderLater();
    this.keyHandler = (ev) => this.onKey(ev);
    document.addEventListener('keydown', this.keyHandler);
    this.watch();
    // Nobody looks at a hidden tab: don't keep reading the pane for it.
    // The herdr terminal too: it has the size of this window while it is open.
    this.onVisibility = () => {
      if (!document.hidden) return this.watch();
      this.live?.disconnect();
      this.ctx.socket.send({ type: 'unwatch' });
    };
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  /** The question this agent waits on, with its options to pick. */
  renderAsk() {
    const q = (state.questions ?? []).find((x) => x.sessionId === this.id);
    // Its own screen is right above: no need to repeat an unreadable one.
    this.cards ??= new QuestionCards();
    this.cards.redraw(q ? [q] : [], () => {
      const card = q ? this.cards.card({ ...q, screen: '' }, { showLabel: false, keys: matchMedia('(pointer: fine)').matches }) : null;
      if (card === this.card && card?.isConnected) return;
      clear(this.askBox, (this.card = card));
    });
    // The card stands in for the agent's own dialog in the chat.
    this.chatLive.classList.toggle('carded', Boolean(q?.options.length));
  }

  /** 1–9 pick an option of the open question, unless you are typing somewhere. */
  onKey(ev) {
    // herdr tab with nothing focused: what you type is still for the session.
    if (this.live && (document.activeElement ?? document.body) === document.body && !document.querySelector('.modal-backdrop') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.stopPropagation(); // no dictation with Space, no shortcuts
      this.live.focus();
      return;
    }
    if (this.live) return; // its question is answered in the terminal
    if (!this.card?.isConnected || !/^[1-9]$/.test(ev.key) || ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat) return;
    const el = document.activeElement;
    if ((el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) || document.querySelector('.modal-backdrop')) return;
    ev.preventDefault();
    this.card.choose(Number(ev.key) - 1);
  }

  renderVoice() {
    const v = state.voiceui ?? {};
    const mine = v.target === this.id && v.phase !== 'idle';
    this.mic.classList.toggle('listening', mine && v.phase === 'listening');
    this.mic.classList.toggle('busy', mine && v.phase === 'finishing');
    this.liveLine.hidden = !mine;
    this.liveLine.textContent = v.live || (v.phase === 'finishing' ? tr('Got it…') : tr('Listening…'));
    if (this.stuck) this.toBottom();
  }

  /** What you said was added to the draft. */
  takeDraft() {
    this.box.value = draftText(this.id);
    this.fitBox();
    this.box.scrollTop = this.box.scrollHeight;
    if (matchMedia('(pointer: fine)').matches && !this.live) this.box.focus();
  }

  /** The box grows with its text. */
  fitBox() {
    // Measuring shrinks the box for a moment, the terminal above grows and
    // the browser cuts its scroll position: put it back at the bottom.
    this.box.style.height = 'auto';
    this.box.style.height = Math.min(200, this.box.scrollHeight) + 'px';
    if (this.stuck) this.toBottom();
  }

  /** It is sent; what you typed meanwhile stays. */
  sent(text) {
    if (draftText(this.id) === text) keepText(this.id, '');
    if (this.box.value !== text) return;
    this.box.value = '';
    this.box.style.height = '';
  }

  mounted() {
    if (this.live) return void (matchMedia('(pointer: fine)').matches && this.live.focus());
    if (this.box.value) this.fitBox();
    // With a question open, the keys answer it; otherwise you can type right away.
    if (matchMedia('(pointer: fine)').matches && !this.card) this.box.focus();
  }

  /** Its answer is on your screen: read, on your other devices too. */
  markSeen(s = findSession(this.id)) {
    if (s?.unread && !document.hidden) this.ctx.socket.send({ type: 'seen', id: this.id });
  }

  destroy() {
    const { voice } = this.ctx;
    if (voice.target === this.id && voice.phase === 'listening') voice.cancel();
    this.live?.dispose();
    this.usageStrip.dispose();
    this.tray.dispose();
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
    this.markSeen();
    if (document.hidden) return;
    if (this.view === 'herdr') {
      // Its own stream; the screen need not be read besides.
      this.ctx.socket.send({ type: 'unwatch' });
      this.live.open();
      return;
    }
    this.ctx.socket.send({ type: 'watch', session: this.id });
  }

  /** The view in use: chat only for agents, a shell has no conversation. */
  get shown() {
    return this.view === 'chat' && this.session && !this.session.agent ? 'screen' : this.view;
  }

  renderMode() {
    const set = (v) => {
      const before = this.shown;
      this.view = v;
      if (v !== 'changes') localStorage.setItem(VIEW_PREF, v); // a look, not a preference
      this.stuck = true;
      this.latestBtn.hidden = true;
      this.renderMode();
      if (before === this.shown) return;
      if (v === 'herdr') {
        this.watch();
        this.live.focus();
        return;
      }
      if (before === 'herdr') {
        // What is kept here is from before: read it anew.
        this.reset();
        clear(this.term, h('div.term-empty', tr('Loading…')));
        this.watch();
        if (v !== 'changes') return;
      }
      this.redraw(); // same data, another way to show it
    };
    const shown = this.shown;
    const agent = this.session?.agent;
    this.term.classList.toggle('chat', shown === 'chat');
    const live = shown === 'herdr';
    if (live && !this.live) {
      this.live = new LiveTerminal(this.id, this.ctx.socket);
      this.termWrap.after(this.live.el);
    } else if (!live && this.live) {
      this.live.dispose();
      this.live = null;
    }
    // The terminal has the message box and the questions in it. On a touch
    // screen the key buttons stay: its keyboard has no Esc or arrows.
    this.termWrap.hidden = live;
    this.askBox.hidden = live;
    this.compose.classList.toggle('keys-only', live);
    clear(
      this.modeSeg,
      agent || !this.session
        ? h('button', { class: shown === 'chat' ? 'on' : '', onclick: () => set('chat'), title: tr('The conversation, laid out to read') }, tr('Chat'))
        : null,
      h('button', { class: shown === 'screen' ? 'on' : '', onclick: () => set('screen'), title: tr('What the terminal shows now') }, tr('Terminal')),
      h('button', { class: shown === 'herdr' ? 'on' : '', onclick: () => set('herdr'), title: tr('The session itself: every key you press goes straight into it') }, 'herdr'),
      h('button', { class: shown === 'changes' ? 'on' : '', onclick: () => set('changes'), title: tr('What changed in its folder, from git') }, tr('Changes')),
    );
  }

  /** Forget what is shown (another mode is coming). */
  reset() {
    this.lastText = null;
    this.history = '';
    this.histShown = null;
    this.screenAnsi = '';
    this.histLines = [];
    this.hist.textContent = '';
    this.hist.hidden = true;
    this.chatKeys = [];
    this.chatList.textContent = '';
    this.chatSig = null;
    this.more = false;
    this.grown = false;
  }

  /** Another agent at work in the same checkout (overlap.js on the server). */
  renderOverlap() {
    const o = state.overlaps.find((x) => x.sessions.includes(this.id));
    this.overlapBox.hidden = !o;
    const others = o ? o.sessions.filter((id) => id !== this.id).map((id) => findSession(id)).filter(Boolean) : [];
    clear(this.overlapBox, tr('Also at work in this folder, so they may change the same files: {names}', { names: others.map((s) => sessionTitle(s)).join(', ') }));
  }

  renderHead() {
    const s = this.session;
    this.closeBtn.hidden = !s || Boolean(s.orchestrator) || s.machine.status !== 'online';
    clear(this.renameBox, s?.agent && !this.closeBtn.hidden ? renameButton(this.id, 'icon-btn') : null);
    if (!s) {
      clear(this.head, h('h1', tr('Session not found')), h('div.sub', tr('It may have been closed. Pick another one on the left.')));
      this.glyph.textContent = '?';
      return;
    }
    this.glyph.textContent = glyph(s.agent);
    this.markSeen(s);
    if (this.lastStatus === 'working' && s.status !== 'working' && this.shown === 'changes') this.changes?.load();
    this.lastStatus = s.status;
    const status = shownStatus({ ...s, unread: false }); // it is open: read
    const where = [s.machine.label, s.workspace.label, tildify(s.cwd)].filter(Boolean).join(' · ');
    clear(
      this.head,
      h(
        'div.row',
        { style: { gap: '10px' } },
        h('h1', { title: s.topic && s.title ? s.title : null }, sessionTitle(s)),
        (s.topic || s.name) && s.agent ? h('span.badge', agentName(s.agent)) : null,
        h(`span.dot.${status}`),
        STATUS_LABEL[status] ? h(`span.status-text.${status}`, tr(STATUS_LABEL[status])) : null,
      ),
      h('div.sub', where),
    );
    this.box.placeholder = s.agent ? tr('Message {name} directly…', { name: sessionTitle(s) }) : tr('Type a command for this shell…');
    // Whether it is an agent decides if there is a chat to show.
    const kind = s.agent ?? '';
    if (kind !== this.agentKind) {
      const first = this.agentKind === undefined;
      this.agentKind = kind;
      this.renderMode();
      if (!first || this.screenAnsi || this.history) this.redraw();
    }
    const idle = !(s.agent && (s.status === 'working' || s.status === 'blocked'));
    if (this.laterBtn.hidden !== idle) {
      this.laterBtn.hidden = idle;
      if (this.box.value) this.fitBox(); // the button takes width from the message
    }
    this.tray.button.hidden = !s.agent; // a shell would run the file paths as commands
    this.el.classList.toggle('offline', s.machine.status !== 'online');
  }

  onScreen(msg) {
    if (msg.session !== this.id || this.live) return;
    if (msg.error) {
      clear(this.term, h('div.term-empty', msg.error));
      this.reset();
      return;
    }
    this.more = Boolean(msg.more);
    this.source = msg.source;
    this.hist.classList.toggle('transcript', msg.source === 'transcript');
    const history = msg.history ?? this.history;
    if (history !== this.history) this.moreAsked = false;
    this.history = history;
    this.screenAnsi = msg.text.replace(/\s+$/, '');
    this.prompts = msg.prompts ?? [];
    this.below = msg.below ?? '';
    // Claude Code can go on without an answer; its screen counts down.
    const auto = /auto-continue in (\d+)\s*s\b/.exec(this.screenAnsi.replace(/\x1b\[[0-9;:]*m/g, '').slice(-600));
    this.card?.countdown(auto ? Number(auto[1]) : null);
    this.redraw();
  }

  redraw() {
    if (this.live) return;
    if (this.shown === 'changes') return this.showChanges();
    if (this.shown === 'chat') this.renderChat();
    else this.renderTerminal();
    if (this.stuck) this.toBottom();
    else this.maybeMore();
  }

  /** Read when you open it, and again when a turn ends. */
  showChanges() {
    this.changes ??= new ChangesPane(this.id);
    if (this.term.contains(this.changes.el)) return;
    clear(this.term, this.changes.el);
    this.term.scrollTop = 0;
    this.changes.load();
  }

  renderTerminal() {
    if (!this.term.contains(this.hist)) {
      clear(this.term, this.hist, this.pre);
      this.lastText = null;
    }
    if (this.history !== this.histShown) {
      this.histShown = this.history;
      this.setHistory(this.history);
    }
    if (this.screenAnsi !== this.lastText) {
      this.lastText = this.screenAnsi;
      this.pre.innerHTML = ansiToHtml(this.screenAnsi) || ' ';
    }
  }

  /** The conversation as blocks; the agent's own input area (and dialogs) below, as it is. */
  renderChat() {
    if (!this.term.contains(this.chat)) {
      clear(this.term, this.chat);
      this.chatSig = null;
    }
    const plain = stripAnsi(this.screenAnsi);
    const prompts = this.prompts ?? [];
    const sig = `${this.source}\u0000${prompts.length}\u0000${prompts.at(-1)}\u0000${this.history}\u0000${this.below}\u0000${plain}`;
    if (sig === this.chatSig) return;
    this.chatSig = sig;
    const { blocks, chrome, side, bubble } = parseChat({ history: this.history, screen: plain, source: this.source, agent: this.session?.agent, prompts, below: this.below });
    const keys = blocks.map((b) => b.key);
    const anchor = this.stuck ? null : firstVisibleChild(this.chatList, this.term);
    const anchorTop = anchor?.getBoundingClientRect().top;
    syncChildren(this.chatList, this.chatKeys, keys, (i) => blockEl(blocks[i]));
    this.chatKeys = keys;
    // The input box: its rules and an empty prompt say nothing; a dialog or typed text does.
    const live = this.screenAnsi
      .split('\n')
      // Without the figure beside the input area (Claude Code's /buddy) and what it says.
      .map((l, i) => (bubble?.cols[i - bubble.from] === undefined ? l : cutAnsi(l, bubble.cols[i - bubble.from])))
      .map((l, i) => (side && i >= side.from && i < side.to ? cutAnsi(l, side.col) : l))
      .slice(chrome)
      .filter((l) => {
        const t = stripAnsi(l).trim();
        return !/^[─━]{12,}$/.test(t) && !/^[❯›>]$/.test(t);
      });
    while (live.length && !stripAnsi(live[0]).trim()) live.shift();
    while (live.length && !stripAnsi(live.at(-1)).trim()) live.pop();
    const liveText = live.join('\n');
    if (liveText !== this.chatLiveText) {
      this.chatLiveText = liveText;
      this.chatLive.innerHTML = liveText ? ansiToHtml(liveText) : '';
      this.chatLive.hidden = !liveText;
    }
    this.chatEmpty.hidden = Boolean(blocks.length || liveText);
    if (anchor?.isConnected) this.term.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
  }

  /**
   * Swap the scrollback with as few changes as possible (lines added above,
   * added below, or dropped above) and keep the line you are reading where
   * it is on the screen.
   */
  setHistory(text) {
    const next = text ? text.split('\n') : [];
    const box = this.hist;
    const anchor = this.stuck ? null : firstVisibleChild(box, this.term);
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
    syncChildren(box, this.histLines, next, (i) => line(next[i]));
    this.histLines = next;
    box.hidden = !next.length;
    if (anchor?.isConnected) this.term.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
  }

  /** Near the top of what is loaded: ask for more. */
  maybeMore() {
    if (this.shown === 'changes' || !this.more || this.moreAsked || this.term.scrollTop > 800) return;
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
    if (this.shown === 'changes' || this.term.scrollTop > 0 || !this.session?.agent) return;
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
    if (this.shown === 'changes') return;
    this.term.scrollTop = this.term.scrollHeight;
    this.autoTop = this.term.scrollTop;
  }

  send() {
    if (!this.box.value.trim() && !this.tray.hasFiles()) return;
    return this.submit('prompt', this.sendBtn, () => {
      this.agentPages = 0;
      this.latestBtn.hidden = true;
      this.stuck = true;
    });
  }

  /** What is in the message box, and its files, to the server; one at a time. */
  async submit(route, button, onSent) {
    const text = this.box.value;
    if (this.sending) return; // Enter again while the last one is on its way would send it twice
    this.sending = true;
    button.disabled = true;
    try {
      await this.tray.settled();
      const attachments = this.tray.ids();
      if (!text.trim() && !attachments.length) return;
      await post(`/api/sessions/${encodeURIComponent(this.id)}/${route}`, { text, attachments });
      this.tray.clear();
      onSent?.();
      this.sent(text);
    } catch (err) {
      if (err.code === 'agent_blocked') toast(tr('The agent is waiting for an answer. Pick one of its options above, or use the key buttons (for example 1, y or Enter).'), { level: 'warn' });
      else toastError(err);
    } finally {
      this.sending = false;
      button.disabled = false;
      this.box.focus();
    }
  }

  /** Messages waiting for this agent to finish, oldest first. */
  renderLater() {
    const items = (state.later ?? []).filter((i) => i.sessionId === this.id);
    const stop = state.usage?.stops?.[this.id];
    clear(
      this.laterBox,
      stop && !stop.self && !items.length && stop.until > Date.now()
        ? h(
            'div.later-item',
            h('span.later-text', tr('Stopped at its usage limit until {time}.', { time: clockTime(stop.until) })),
            h('button.btn.small', { type: 'button', onclick: () => this.continueLater() }, icon('clock'), tr('Go on then')),
          )
        : null,
      items.length ? h('div.later-head', icon('clock'), tr('Sent when {name} is done:', { name: this.session ? sessionTitle(this.session) : tr('the agent') })) : null,
      items.map((i) =>
        h(
          'div.later-item',
          h('span.later-text', { title: i.text }, i.text),
          i.waitUntil ? h('span.badge', { title: tr('This agent is stopped at its usage limit.') }, tr('after the limit resets, {time}', { time: clockTime(i.waitUntil) })) : null,
          i.held ? h('button.btn.small', { type: 'button', title: tr('Vicar restarted since you wrote this, so it waits for your OK.'), onclick: () => this.releaseLater(i.id) }, icon('send'), tr('Still send it')) : null,
          i.error ? h('span.badge.warn', { title: i.error }, tr('not sent yet')) : null,
          h('button.icon-btn', { type: 'button', title: tr('Don’t send'), 'aria-label': tr('Don’t send'), onclick: () => this.cancelLater(i.id) }, icon('close')),
        ),
      ),
    );
  }

  sendLater() {
    if (this.sending) return;
    if (!this.box.value.trim() && !this.tray.hasFiles()) return this.box.focus();
    return this.submit('later', this.laterBtn);
  }

  async continueLater() {
    try {
      await post(`/api/sessions/${encodeURIComponent(this.id)}/continue`);
    } catch (err) {
      toastError(err);
    }
  }

  async releaseLater(id) {
    try {
      await post(`/api/later/${encodeURIComponent(id)}/release`);
    } catch (err) {
      toastError(err);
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
