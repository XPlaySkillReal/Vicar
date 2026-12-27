import { h, clear, icon, timeAgo } from '../dom.js';
import { post } from '../api.js';
import { state, on, allSessions, sessionTitle, brainLabel, findSession } from '../store.js';
import { QuestionCards } from './question-card.js';
import { openUsage, usageOverview } from './usage.js';
import { AttachTray, sentFiles } from './attach.js';
import { souffleurStatus, toggleSouffleur } from './souffleur.js';
import { cacheChip, tokensText } from './cache.js';
import { saveSettings } from '../main.js';
import { draftText, keepText } from '../drafts.js';
import { openTasks, taskList } from './task-list.js';
import { chainButton, planList } from './plan-list.js';
import { stepsLine } from '../steps.js';
import { bindTalk } from '../talk.js';
import { tr } from '../i18n.js';

const TOOL_LABELS = {
  list_sessions: 'Looked at sessions',
  list_machines: 'Checked machines',
  read_session: 'Read session',
  send_prompt: 'Sent prompt',
  send_later: 'Planned a prompt',
  start_agent: 'Started agent',
  wait_for_session: 'Waited',
  answer_session: 'Answered',
  interrupt_session: 'Interrupted',
  close_session: 'Closed session',
  focus_session: 'Focused',
  rename_session: 'Renamed',
  run_command: 'Ran command',
  remember: 'Remembered',
  recall: 'Recalled',
  forget: 'Forgot',
  write_note: 'Wrote a note',
  plan: 'Planned',
  list_tasks: 'Checked tasks',
  usage_limits: 'Looked at usage limits',
};

function toolLabel(t) {
  // Held back (a cold cache, or an unclear task): the orchestrator asks you first.
  const held = ['send_prompt', 'send_later'].includes(t.name) && /^(The task was )?NOT sent/.test(t.result ?? '');
  const base = held ? tr('Not sent yet') : tr(TOOL_LABELS[t.name] ?? t.name.replace(/_/g, ' '));
  let target = t.input?.session ?? t.input?.name ?? t.input?.machine ?? null;
  if (target) {
    const s = findSession(String(target));
    target = s ? sessionTitle(s) : String(target).split('/').pop();
  }
  return target ? `${base}: ${target}` : base;
}

export class OrchestratorView {
  constructor(ctx) {
    this.ctx = ctx;
    this.voice = ctx.voice;
    this.unsubs = [];
    this.entryEls = new Map();
    this.openSteps = new Set(); // replies whose steps you unfolded; survives redraws

    this.sub = h('div.sub');
    const openTerminal = () => state.orchestrator.brainSession && ctx.navigate(`#/s/${encodeURIComponent(state.orchestrator.brainSession)}`);
    const item = (name, label, onclick) => h('button.more-item', { type: 'button', onclick: () => ((this.more.open = false), onclick()) }, icon(name), label);
    this.more = h(
      'details.orch-more',
      h('summary.icon-btn', { title: tr('More'), 'aria-label': tr('More') }, icon('more')),
      h(
        'div.more-menu',
        item('gauge', tr('All usage limits'), openUsage),
        (this.termBtn = item('terminal', tr('Open its terminal'), openTerminal)),
        (this.soufBtn = h('button.more-item', { type: 'button', onclick: toggleSouffleur })),
      ),
    );
    const topbar = h(
      'header.topbar',
      h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
      h('div.grow', h('div.orch-title', h('h1', 'Orchestrator'), (this.cacheBox = h('span'))), this.sub),
      // Narrow screens: the side column opens over the conversation.
      (this.sideBtn = h('button.btn.small.ghost.side-btn', { type: 'button', onclick: () => this.showSide(!this.sideOpen) })),
      h(
        'button.btn.small.ghost',
        {
          title: tr('Start a fresh conversation (memory stays)'),
          'aria-label': tr('New conversation'),
          onclick: async () => {
            await post('/api/conversation/new');
            state.transcript = [];
            this.renderTranscript();
          },
        },
        icon('plus'),
        h('span.hide-narrow', tr('New conversation')),
      ),
      this.more,
    );
    // Right above the message box: what Vicar is doing, and the way to stop it.
    this.nowText = h('span.grow');
    this.nowDot = h('span.dot.working');
    this.stopBtn = h('button.btn.small', { type: 'button', onclick: () => ctx.socket.send({ type: 'cancel' }) }, icon('stop'), tr('Stop'));
    this.okBtn = h('button.btn.small.primary', { type: 'button', onclick: openTerminal }, icon('terminal'), tr('Open its terminal'));
    this.nowBar = h('div.now-bar', { hidden: true }, h('div.now-inner', this.nowDot, this.nowText, this.okBtn, this.stopBtn));

    this.list = h('div.transcript-inner');
    this.confirmBox = h('div');
    this.scroller = h('div.transcript', { 'aria-live': 'polite' }, this.list, this.confirmBox);

    // dock
    this.talk = h('button.talk', { 'aria-label': tr('Hold to talk') }, icon('mic'));
    this.liveLine = h('div.live-line', { hidden: true });
    this.hint = h('span.dock-hint');
    this.input = h('textarea.input', {
      rows: 1,
      placeholder: tr('Type a task…'),
      'aria-label': tr('Message the orchestrator'),
      onkeydown: (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          this.send();
        }
      },
      oninput: () => this.setText(this.input.value),
    });
    // Files wait on the server for your next message, typed or spoken.
    this.tray = new AttachTray({ to: 'orchestrator', pasteTarget: this.input });
    this.modeSeg = h('div.segmented');
    this.speakerBtn = h('button.icon-btn', { onclick: () => this.voice.setSpeaker(!this.voice.speaker.enabled) });
    this.hushBtn = h('button.btn.small.ghost.hidden', { onclick: () => this.voice.hush() }, icon('stop'), tr('Stop speaking'));
    const dock = h(
      'div.dock',
      h(
        'div.dock-inner',
        this.talk,
        h(
          'div.dock-right',
          this.liveLine,
          this.tray.el,
          h('div.composer', this.tray.button, this.input, (this.sendBtn = h('button.btn.primary', { onclick: () => this.send(), 'aria-label': tr('Send') }, icon('send')))),
          h('div.dock-tools', this.modeSeg, this.speakerBtn, this.hushBtn, this.hint),
        ),
      ),
    );

    this.side = h('aside.side-col', { 'aria-label': tr('Delegated tasks') });
    // Narrow screens (phones) have no side column: who waits shows above the conversation.
    this.strip = h('nav.attn-strip', { 'aria-label': tr('Needs you'), hidden: true });
    const conv = h('div.conv-col', this.strip, this.scroller, this.nowBar, dock);
    this.tray.bindDrop(conv);
    this.el = h('section.main', { style: { flex: 1, minHeight: 0 } }, topbar, (this.orch = h('div.orch', conv, this.side)));
    bindTalk(this.talk, this.voice, () => ({ continuous: state.settings.voice.mode === 'handsfree' }));

    this.unsubs.push(
      on('transcript', (_v, d) => this.onTranscript(d)),
      on(['orchestrator', 'settings'], () => {
        this.renderState();
        this.renderConfirms();
      }),
      on(['cache', 'orchestrator', 'fleet'], () => this.renderCache()),
      on(['souffleur', 'settings'], () => this.renderSouffleur()),
      on(['fleet', 'tasks', 'plans', 'questions', 'usage'], () => this.renderSide()),
      on('questions', () => this.renderConfirms()),
      on('voiceui', () => this.renderVoice()),
      on('voicedraft', () => this.takeDraft()),
      on('voicelevel', (level) => this.talk.style.setProperty('--level', String(level))),
      on(['settings', 'voice'], () => {
        this.renderMode();
        this.renderVoice();
      }),
    );
    // The menu closes like any other: a click elsewhere, or Escape.
    const away = (ev) => {
      if (this.more.open && (ev.type === 'keydown' ? ev.key === 'Escape' : !this.more.contains(ev.target))) this.more.open = false;
    };
    for (const type of ['pointerdown', 'keydown']) {
      document.addEventListener(type, away);
      this.unsubs.push(() => document.removeEventListener(type, away));
    }
    this.renderTranscript();
    this.renderState();
    this.renderCache();
    this.renderSouffleur();
    this.renderConfirms();
    this.renderSide();
    this.renderMode();
    this.renderVoice();
    // The side column shows ages ("2 min ago") that move on without any event.
    const clock = setInterval(() => {
      this.renderSide();
      this.renderCache();
    }, 30000);
    this.unsubs.push(() => clearInterval(clock));
  }

  mounted() {
    this.setText(draftText('orchestrator'));
    this.scrollToEnd(true);
    if (matchMedia('(pointer: fine)').matches) this.input.focus();
    this.takeDraft();
  }

  destroy() {
    this.tray.dispose();
    this.unsubs.forEach((u) => u());
    if (this.voice.phase === 'listening' && !this.voice.continuous) this.voice.cancel();
  }

  /** Only where the side column has no room of its own. */
  showSide(open) {
    this.sideOpen = open;
    this.orch.classList.toggle('show-side', open);
    this.sideBtn.setAttribute('aria-expanded', String(open));
    this.sideBtn.classList.toggle('on', open);
  }

  /** The box grows with its text, so a longer message can be read before it goes. */
  setText(text) {
    if (this.input.value !== text) this.input.value = text;
    keepText('orchestrator', text);
    if (!text.trim()) this.spoken = false;
    this.input.style.height = '';
    if (text) this.input.style.height = `${Math.min(180, this.input.scrollHeight + 2)}px`;
    this.renderVoice();
  }

  /** What you said goes into the box; you send it. */
  takeDraft() {
    const said = state.voicedraft;
    if (!said) return;
    state.voicedraft = '';
    this.spoken = true;
    this.setText([this.input.value.trim(), said].filter(Boolean).join(' '));
    this.input.scrollTop = this.input.scrollHeight;
    // Enter sends, and Space still talks. Not on a phone: nothing should pop up there.
    if (matchMedia('(pointer: fine)').matches) this.sendBtn.focus();
  }

  async send() {
    const text = this.input.value.trim();
    if (!text && !this.tray.hasFiles()) return;
    this.voice.speaker.ensure();
    this.voice.hush();
    this.setText('');
    // The files are on the server once uploaded; the message takes them along.
    await this.tray.settled();
    this.tray.dropFailed();
    if (!text && !this.tray.hasFiles()) return;
    this.ctx.socket.send({ type: 'say', text });
  }

  renderMode() {
    const mode = state.settings.voice.mode;
    const set = async (m) => {
      if (this.voice.phase === 'listening') this.voice.cancel();
      await saveSettings({ voice: { mode: m } });
    };
    clear(
      this.modeSeg,
      h('button', { class: mode === 'ptt' ? 'on' : '', onclick: () => set('ptt') }, tr('Push to talk')),
      h('button', { class: mode === 'handsfree' ? 'on' : '', onclick: () => set('handsfree') }, tr('Hands-free')),
    );
  }

  renderVoice() {
    const v = state.voiceui ?? {};
    const handsfree = state.settings.voice.mode === 'handsfree';
    this.talk.classList.toggle('listening', v.phase === 'listening');
    this.talk.classList.toggle('busy', v.phase === 'finishing');
    this.talk.setAttribute(
      'aria-label',
      v.phase === 'listening' ? tr('Stop listening') : handsfree ? tr('Start listening') : tr('Hold to talk, or tap to start'),
    );
    clear(this.talk, icon(v.phase === 'listening' && handsfree ? 'stop' : 'mic'));
    let line;
    let hint = '';
    if (v.phase === 'listening') line = v.live || (handsfree ? tr('Listening. Just talk; tap to stop.') : tr('Listening…'));
    else if (v.phase === 'finishing') line = v.live || tr('Got it…');
    else {
      const ready = this.spoken && this.input.value.trim();
      const stt = state.voice?.stt;
      hint = ready ? tr('Check your message, then send it.') : stt?.installed || state.settings.voice.stt.engine === 'browser'
        ? handsfree
          ? tr('Tap the microphone and talk. Vicar answers when you pause.')
          : tr(matchMedia('(pointer: coarse)').matches ? 'Hold the microphone while you talk.' : 'Hold the microphone (or Space) while you talk.')
        : tr('No speech model yet (Settings → Voice): the browser listens.');
    }
    this.liveLine.textContent = line ?? '';
    this.liveLine.hidden = !line;
    this.hint.textContent = hint;
    this.hint.title = hint;
    clear(this.speakerBtn, icon(v.speakerOn ? 'speaker' : 'mute'));
    this.speakerBtn.classList.toggle('on', Boolean(v.speakerOn));
    this.speakerBtn.title = v.speakerOn ? tr('Voice replies on') : tr('Voice replies off');
    this.speakerBtn.setAttribute('aria-label', this.speakerBtn.title);
    this.hushBtn.classList.toggle('hidden', !v.speaking);
  }

  /** Whether Claude sessions get improved prompts; a tap switches it. */
  renderSouffleur() {
    const s = souffleurStatus();
    this.soufBtn.classList.toggle('warn', s.warn);
    this.soufBtn.title = `${s.text}. ${s.title}`;
    this.soufBtn.setAttribute('aria-pressed', String(s.on));
    clear(this.soufBtn, icon('quill'), s.on ? tr('Souffleur on') : tr('Souffleur off'));
  }

  renderState() {
    const o = state.orchestrator;
    this.termBtn.classList.toggle('hidden', !o.brainSession);
    this.sub.textContent = brainLabel() ?? tr('No agent yet');
    this.renderNow();
  }

  /** What Vicar is doing, or that it is stuck at a prompt of its own. */
  renderNow() {
    const o = state.orchestrator;
    this.nowBar.hidden = !o.busy && !o.brainWaiting;
    if (this.nowBar.hidden) return;
    const last = o.busy ? state.transcript.findLast((e) => e.role === 'assistant') : null;
    const step = last?.tools?.findLast((t) => t.state === 'running');
    const text = o.brainWaiting ? tr('Waiting for your OK in its terminal') : [tr('Vicar is working'), step ? toolLabel(step) : null].filter(Boolean).join(' · ');
    this.nowText.textContent = [text, o.queued ? tr('{n} more waiting', { n: o.queued }) : null].filter(Boolean).join(' · ');
    this.nowDot.className = `dot ${o.brainWaiting ? 'blocked' : 'working'}`;
    this.okBtn.classList.toggle('hidden', !o.brainWaiting || !o.brainSession);
    this.stopBtn.classList.toggle('hidden', !o.busy);
  }

  renderCache() {
    const id = state.orchestrator.brainSession;
    clear(this.cacheBox, id ? cacheChip(id) : null);
  }

  /** Your message waits: the orchestrator's cache is cold. */
  heldCard(m) {
    const choose = (choice) => this.ctx.socket.send({ type: 'held', id: m.id, choice });
    return h(
      'div.confirm-card',
      { role: 'alertdialog', 'aria-label': tr('The cache is cold') },
      h('div.t', tr('The cache is cold. Send it anyway?')),
      h('div', tr('The orchestrator would read the whole conversation (about {n} tokens) in again, which uses more of your limit. A new session starts small; memory stays.', { n: tokensText(m.tokens) })),
      h('pre', m.text || tr('{n} attached files', { n: m.files })),
      h(
        'div.row.held-row',
        h('button.btn.primary', { onclick: () => choose('new') }, icon('plus'), tr('In a new session')),
        h('button.btn', { onclick: () => choose('send') }, icon('send'), tr('Send anyway')),
        h(
          'button.btn.ghost',
          {
            onclick: () => {
              // Back into the box, to change or keep it.
              this.setText([m.text, this.input.value].filter(Boolean).join('\n'));
              choose('discard');
              this.input.focus();
            },
          },
          tr('Do not send'),
        ),
      ),
    );
  }

  /** It cannot give out a task before it knows this. Typing or talking answers, too. */
  askCard(q) {
    const answer = (option) => this.ctx.socket.send({ type: 'answer', id: q.id, option });
    return h(
      'div.confirm-card',
      { role: 'group', 'aria-label': tr('Vicar asks you something') },
      h('div.t', q.text),
      h('div.faint', q.why),
      h(
        'div.row.held-row.ask-row',
        q.options.map((o, i) => h('button.btn', { type: 'button', onclick: () => answer(i) }, o)),
        h('button.btn.ghost', { type: 'button', onclick: () => answer(null) }, tr('Decide yourself')),
      ),
      h('div.faint.ask-hint', tr('Or answer in your own words.')),
    );
  }

  // ---- transcript ----
  renderTranscript() {
    this.entryEls.clear();
    const entries = state.transcript.filter((e) => e.role !== 'system' || e.state === 'error' || e.text);
    if (!entries.length) clear(this.list, this.welcome());
    else clear(this.list, entries.map((e) => this.entryEl(e)));
    this.scrollToEnd(true);
  }

  welcome() {
    const s = state.fleet.summary ?? {};
    const count = (n, one, many) => tr(n === 1 ? one : many, { n });
    const status = s.agents
      ? [
          tr('{agents} on {machines}', { agents: count(s.agents, '1 agent', '{n} agents'), machines: count(s.online, '1 machine', '{n} machines') }),
          s.working ? tr('{n} working', { n: s.working }) : null,
          s.blocked ? tr('{n} waiting for you', { n: s.blocked }) : null,
        ].filter(Boolean).join(', ') + '.'
      : tr('No agents are running yet.');
    const ask = (t) => h('li', h('button.btn', { type: 'button', onclick: () => (this.setText(t), this.input.focus()) }, `“${t}”`));
    return h(
      'div.welcome',
      h('h2', tr('What should your agents do?')),
      h('p', status, tr(' Talk to Vicar, and it delegates to the right session, keeps track, and tells you when something is done or needs you.')),
      h(
        'ul',
        ask(tr("What's everyone working on?")),
        ask(tr('Start Claude in ~/projects/shop and have it fix the failing tests.')),
        ask(tr('Tell the codex agent to commit its work, then summarize the diff.')),
        ask(tr('Who needs my input right now?')),
      ),
      h('p.faint', { style: { fontSize: '13px' } }, tr('To look at a session yourself, pick it on the left. Your messages there go straight to that agent.')),
    );
  }

  entryEl(e) {
    let el;
    if (e.role === 'user') {
      el = h('div.entry.user', h('div.who', e.source === 'voice' ? tr('You said') : tr('You'), h('span.when', timeAgo(e.ts))), e.text ? h('div.text', e.text) : null, sentFiles(e.attachments));
    } else if (e.role === 'event') {
      el = h('div.entry.event', e.text);
    } else if (e.role === 'system') {
      el = h('div.entry.system' + (e.state === 'error' ? '.error' : ''), e.text);
    } else {
      el = h('div.entry.assistant');
      this.fillAssistant(el, e);
    }
    this.entryEls.set(e.id, el);
    return el;
  }

  fillAssistant(el, e) {
    el.classList.toggle('streaming', e.state === 'streaming');
    const tools = e.tools ?? [];
    const showText = e.text || (e.state === 'streaming' && !tools.length ? '' : null);
    clear(
      el,
      h('div.who', 'Vicar', h('span.when', timeAgo(e.ts)), e.state === 'cancelled' ? h('span.badge', tr('stopped')) : null),
      tools.length ? this.steps(e.id, tools) : null,
      showText !== null ? h('div.text', e.text ?? '') : null,
      e.error ? h('div.error', e.error) : null,
    );
  }

  /** One line for all steps of a reply; unfolded, each with its result as a tooltip. */
  steps(id, tools) {
    const status = tools.some((t) => t.state === 'running') ? 'running' : tools.some((t) => t.state === 'error') ? 'error' : 'ok';
    const line = [h('span.dot'), h('span.steps-text', stepsLine(tools, toolLabel))];
    if (tools.length === 1) return h(`div.reply-steps.${status}`, { title: tools[0].result || JSON.stringify(tools[0].input ?? {}) }, line);
    return h(
      `details.reply-steps.${status}`,
      { open: this.openSteps.has(id), ontoggle: (ev) => (ev.target.open ? this.openSteps.add(id) : this.openSteps.delete(id)) },
      h('summary', line, icon('chevron')),
      h('ol', tools.map((t) => h(`li.${t.state}`, { title: t.result || JSON.stringify(t.input ?? {}) }, h('span.dot'), toolLabel(t)))),
    );
  }

  onTranscript(d) {
    this.renderNow();
    if (!d) return this.renderTranscript();
    const near = this.isNearEnd();
    if (d.op === 'add') {
      if (this.list.querySelector('.welcome')) clear(this.list);
      if (d.entry.role === 'system' && !d.entry.text) return;
      this.list.append(this.entryEl(d.entry));
      // A tab left open for days should not keep every entry ever shown.
      while (this.entryEls.size > 300) {
        const [id, el] = this.entryEls.entries().next().value;
        el.remove();
        this.entryEls.delete(id);
      }
    } else if (d.op === 'delta') {
      const el = this.entryEls.get(d.id);
      const text = el?.querySelector('.text');
      if (text && d.entry) text.textContent = d.entry.text;
      else if (el && d.entry) this.fillAssistant(el, d.entry);
    } else if (d.entry) {
      const el = this.entryEls.get(d.id);
      if (el) this.fillAssistant(el, d.entry);
    }
    if (near || d.op === 'add') this.scrollToEnd();
  }

  isNearEnd() {
    const s = this.scroller;
    return s.scrollHeight - s.scrollTop - s.clientHeight < 120;
  }

  scrollToEnd(instant = false) {
    requestAnimationFrame(() => this.scroller.scrollTo({ top: this.scroller.scrollHeight, behavior: instant ? 'instant' : 'smooth' }));
  }

  renderConfirms() {
    const own = (state.questions ?? []).filter((q) => q.orchestrator);
    this.ownCards ??= new QuestionCards();
    this.ownCards.redraw(own, () => this.drawConfirms(own));
  }

  drawConfirms(own) {
    const cs = state.orchestrator.confirms ?? [];
    const openOwn = () => state.orchestrator.brainSession && this.ctx.navigate(`#/s/${encodeURIComponent(state.orchestrator.brainSession)}`);
    const { held, question } = state.orchestrator;
    clear(
      this.confirmBox,
      question ? this.askCard(question) : null,
      held ? this.heldCard(held) : null,
      own.map((q) => h('div.confirm-card', this.ownCards.card(q, { showLabel: false, open: openOwn }))),
      cs.map((c) =>
        h(
          'div.confirm-card',
          { role: 'alertdialog', 'aria-label': c.title },
          h('div.t', c.title + '?'),
          c.detail ? h('pre', c.detail) : null,
          h(
            'div.row',
            h('button.btn.primary', { onclick: () => this.ctx.socket.send({ type: 'confirm', id: c.id, approve: true }) }, icon('check'), tr('Yes, do it')),
            h('button.btn', { onclick: () => this.ctx.socket.send({ type: 'confirm', id: c.id, approve: false }) }, tr('No')),
            h('span.faint', { style: { fontSize: '13px' } }, tr('or say “yes” / “no”')),
          ),
        ),
      ),
    );
    if (cs.length || own.length || held || question) this.scrollToEnd();
  }

  // ---- right column: attention + tasks ----
  renderSide() {
    this.sideCards ??= new QuestionCards();
    this.sideCards.redraw((state.questions ?? []).filter((q) => !q.orchestrator), () => this.drawSide());
  }

  drawSide() {
    const blocked = allSessions().filter((s) => s.status === 'blocked');
    const asks = new Map((state.questions ?? []).filter((q) => !q.orchestrator).map((q) => [q.sessionId, q]));
    const open = (id) => this.ctx.navigate(`#/s/${encodeURIComponent(id)}`);
    this.strip.hidden = !blocked.length;
    clear(
      this.strip,
      blocked.length ? h('span.attn-strip-label', tr('Needs you')) : null,
      blocked.map((s) => h('button.attn-chip', { type: 'button', onclick: () => open(s.id), title: `${s.machine.label} · ${s.workspace.label}` }, h('span.dot.blocked'), sessionTitle(s))),
    );
    const running = openTasks(state.tasks).length;
    this.sideBtn.setAttribute('aria-label', tr('Delegated tasks'));
    this.sideBtn.title = tr('Delegated tasks');
    clear(this.sideBtn, icon('tasks'), h('span.hide-narrow', tr('Tasks')), running ? h('span.count', String(running)) : null);
    clear(
      this.side,
      blocked.length ? h('div.panel-title', tr('Needs you')) : null,
      blocked.length
        ? h(
            'div.attention',
            blocked.map((s) =>
              asks.has(s.id)
                ? this.sideCards.card({ ...asks.get(s.id), label: sessionTitle(s) }, { compact: true, open: () => open(s.id) })
                : h(
                    'button.attn',
                    { onclick: () => open(s.id) },
                    h('div.row', h('span.dot.blocked'), h('strong', sessionTitle(s))),
                    h('span.faint', { style: { fontSize: '12px' } }, `${s.machine.label} · ${s.workspace.label}`),
                  ),
            ),
          )
        : null,
      taskList({ open, redraw: () => this.renderSide() }),
      h('div', h('div.panel-title', tr('Planned')), planList(), chainButton()),
      h('div.panel-title.row.side-limits', h('span.grow', tr('Usage limits')), h('button.btn.small.ghost', { type: 'button', onclick: () => openUsage() }, tr('Details'))),
      usageOverview({ compact: true }),
    );
  }
}
