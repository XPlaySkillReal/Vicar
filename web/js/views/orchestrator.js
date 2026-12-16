import { h, clear, icon, timeAgo } from '../dom.js';
import { post } from '../api.js';
import { state, on, allSessions, sessionTitle, brainLabel, findSession } from '../store.js';
import { questionCard } from './question-card.js';
import { saveSettings } from '../main.js';
import { toast } from '../toast.js';

const TOOL_LABELS = {
  list_sessions: 'Looked at sessions',
  list_machines: 'Checked machines',
  read_session: 'Read session',
  send_prompt: 'Sent prompt',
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
  list_tasks: 'Checked tasks',
};

function toolLabel(t) {
  const base = TOOL_LABELS[t.name] ?? t.name.replace(/_/g, ' ');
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

    this.sub = h('div.sub');
    this.stopBtn = h('button.btn.small', { onclick: () => ctx.socket.send({ type: 'cancel' }) }, icon('stop'), 'Stop');
    const topbar = h(
      'header.topbar',
      h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': 'Menu' }, icon('menu')),
      h('div.grow', h('h1', 'Orchestrator'), this.sub),
      this.stopBtn,
      (this.termBtn = h(
        'button.btn.small.ghost.hidden',
        { title: 'The orchestrator agent’s own terminal', onclick: () => state.orchestrator.brainSession && ctx.navigate(`#/s/${encodeURIComponent(state.orchestrator.brainSession)}`) },
        icon('terminal'),
        'Terminal',
      )),
      h(
        'button.btn.small.ghost',
        {
          title: 'Start a fresh conversation (memory stays)',
          onclick: async () => {
            await post('/api/conversation/new');
            state.transcript = [];
            this.renderTranscript();
          },
        },
        icon('plus'),
        h('span.hide-narrow', 'New conversation'),
      ),
    );

    this.list = h('div.transcript-inner');
    this.confirmBox = h('div');
    this.scroller = h('div.transcript', { 'aria-live': 'polite' }, this.list, this.confirmBox);

    // dock
    this.talk = h('button.talk', { 'aria-label': 'Hold to talk' }, icon('mic'));
    this.liveLine = h('div.live-line');
    this.input = h('input.input', {
      placeholder: 'Or type a task for your agents…',
      'aria-label': 'Message the orchestrator',
      onkeydown: (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          this.send();
        }
      },
    });
    this.modeSeg = h('div.segmented');
    this.speakerBtn = h('button.icon-btn', { onclick: () => this.voice.setSpeaker(!this.voice.speaker.enabled) });
    this.hushBtn = h('button.btn.small.ghost.hidden', { onclick: () => this.voice.hush() }, icon('stop'), 'Stop speaking');
    const dock = h(
      'div.dock',
      h(
        'div.dock-inner',
        this.talk,
        h(
          'div.dock-right',
          this.liveLine,
          h('div.composer', this.input, h('button.btn.primary', { onclick: () => this.send(), 'aria-label': 'Send' }, icon('send'))),
          h('div.dock-tools', this.modeSeg, this.speakerBtn, this.hushBtn, h('span.grow'), h('span.kbd-hint', 'Hold Space to talk · Esc to stop')),
        ),
      ),
    );

    this.side = h('aside.side-col');
    this.el = h('section.main', { style: { flex: 1, minHeight: 0 } }, topbar, h('div.orch', h('div.conv-col', this.scroller, dock), this.side));
    this.bindTalk();

    this.unsubs.push(
      on('transcript', (_v, d) => this.onTranscript(d)),
      on(['orchestrator', 'settings'], () => {
        this.renderState();
        this.renderConfirms();
      }),
      on(['fleet', 'tasks', 'questions'], () => this.renderSide()),
      on('questions', () => this.renderConfirms()),
      on('voiceui', () => this.renderVoice()),
      on(['settings', 'voice'], () => {
        this.renderMode();
        this.renderVoice();
      }),
    );
    this.renderTranscript();
    this.renderState();
    this.renderConfirms();
    this.renderSide();
    this.renderMode();
    this.renderVoice();
  }

  mounted() {
    this.scrollToEnd(true);
    if (matchMedia('(pointer: fine)').matches) this.input.focus();
  }

  destroy() {
    this.unsubs.forEach((u) => u());
    if (this.voice.phase === 'listening' && !this.voice.continuous) this.voice.cancel();
  }

  send() {
    const text = this.input.value.trim();
    if (!text) return;
    this.voice.speaker.ensure();
    this.voice.hush();
    this.ctx.socket.send({ type: 'say', text });
    this.input.value = '';
  }

  // ---- talk button: hold to talk, or tap to start/stop ----
  bindTalk() {
    let downAt = 0;
    let latched = false;
    this.talk.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      this.talk.setPointerCapture?.(ev.pointerId);
      const handsfree = state.settings.voice.mode === 'handsfree';
      if (this.voice.phase === 'listening') {
        latched = false;
        this.voice.end();
        downAt = 0;
        return;
      }
      downAt = Date.now();
      latched = false;
      this.voice.begin({ continuous: handsfree });
      if (handsfree) downAt = 0;
    });
    const release = () => {
      if (!downAt) return;
      const held = Date.now() - downAt;
      downAt = 0;
      if (held < 350) latched = true; // a tap keeps listening until the next tap
      else if (!latched) this.voice.end();
    };
    this.talk.addEventListener('pointerup', release);
    this.talk.addEventListener('pointercancel', release);
    this.talk.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (this.voice.phase === 'listening') this.voice.end();
        else this.voice.begin({ continuous: state.settings.voice.mode === 'handsfree' });
      }
    });
  }

  renderMode() {
    const mode = state.settings.voice.mode;
    const set = async (m) => {
      if (this.voice.phase === 'listening') this.voice.cancel();
      await saveSettings({ voice: { mode: m } });
    };
    clear(
      this.modeSeg,
      h('button', { class: mode === 'ptt' ? 'on' : '', onclick: () => set('ptt') }, 'Push to talk'),
      h('button', { class: mode === 'handsfree' ? 'on' : '', onclick: () => set('handsfree') }, 'Hands-free'),
    );
  }

  renderVoice() {
    const v = state.voiceui ?? {};
    const handsfree = state.settings.voice.mode === 'handsfree';
    this.talk.classList.toggle('listening', v.phase === 'listening');
    this.talk.classList.toggle('busy', v.phase === 'finishing');
    this.talk.style.setProperty('--level', String(v.level ?? 0));
    this.talk.setAttribute(
      'aria-label',
      v.phase === 'listening' ? 'Stop listening' : handsfree ? 'Start listening' : 'Hold to talk, or tap to start',
    );
    clear(this.talk, icon(v.phase === 'listening' && handsfree ? 'stop' : 'mic'));
    let line;
    let hint = false;
    if (v.phase === 'listening') line = v.live || (handsfree ? 'Listening. Just talk; tap to stop.' : 'Listening…');
    else if (v.phase === 'finishing') line = v.live || 'Got it…';
    else {
      hint = true;
      const stt = state.voice?.stt;
      line = stt?.installed || state.settings.voice.stt.engine === 'browser'
        ? handsfree
          ? 'Tap the microphone and talk. Vicar answers when you pause.'
          : 'Hold the microphone (or Space) while you talk.'
        : 'The speech model is not downloaded yet (Settings → Voice), so the browser recognizes your speech.';
    }
    this.liveLine.textContent = line;
    this.liveLine.classList.toggle('hint', hint);
    clear(this.speakerBtn, icon(v.speakerOn ? 'speaker' : 'mute'));
    this.speakerBtn.classList.toggle('on', Boolean(v.speakerOn));
    this.speakerBtn.title = v.speakerOn ? 'Voice replies on' : 'Voice replies off';
    this.speakerBtn.setAttribute('aria-label', this.speakerBtn.title);
    this.hushBtn.classList.toggle('hidden', !v.speaking);
  }

  renderState() {
    const o = state.orchestrator;
    this.stopBtn.classList.toggle('hidden', !o.busy);
    this.termBtn.classList.toggle('hidden', !o.brainSession);
    this.termBtn.classList.toggle('primary', Boolean(o.brainWaiting));
    const parts = [o.brainWaiting ? 'Waiting for your OK in its terminal' : (brainLabel() ?? 'No agent yet')];
    if (o.busy) parts.push(o.queued ? `working, ${o.queued} queued` : 'working');
    this.sub.textContent = parts.join(' · ');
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
    const status = s.agents
      ? `${s.agents} agent${s.agents === 1 ? '' : 's'} on ${s.online} machine${s.online === 1 ? '' : 's'}${s.working ? `, ${s.working} working` : ''}${s.blocked ? `, ${s.blocked} waiting for you` : ''}.`
      : 'No agents are running yet.';
    const ask = (t) => h('li', h('button.btn.ghost.small', { onclick: () => ((this.input.value = t), this.input.focus()) }, `“${t}”`));
    return h(
      'div.welcome',
      h('h2', 'What should your agents do?'),
      h('p', status, ' Talk to Vicar, and it delegates to the right session, keeps track, and tells you when something is done or needs you.'),
      h(
        'ul',
        { style: { listStyle: 'none', padding: 0 } },
        ask("What's everyone working on?"),
        ask('Start Claude in ~/projects/shop and have it fix the failing tests.'),
        ask('Tell the codex agent to commit its work, then summarize the diff.'),
        ask('Who needs my input right now?'),
      ),
      h('p.faint', { style: { fontSize: '13px' } }, 'To look at a session yourself, pick it on the left. Your messages there go straight to that agent.'),
    );
  }

  entryEl(e) {
    let el;
    if (e.role === 'user') {
      el = h('div.entry.user', h('div.who', e.source === 'voice' ? 'You said' : 'You'), h('div.text', e.text));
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
    const tools = (e.tools ?? []).map((t) =>
      h(`span.tool-chip.${t.state}`, { title: t.result ? t.result : JSON.stringify(t.input ?? {}) }, h('span.dot'), toolLabel(t)),
    );
    const showText = e.text || (e.state === 'streaming' && !tools.length ? '' : null);
    clear(
      el,
      h('div.who', 'Vicar', h('span', { style: { fontWeight: 400 } }, timeAgo(e.ts)), e.state === 'cancelled' ? h('span.badge', 'stopped') : null),
      tools.length ? h('div.tools', tools) : null,
      showText !== null ? h('div.text', e.text ?? '') : null,
      e.error ? h('div.error', e.error) : null,
    );
  }

  onTranscript(d) {
    if (!d || d.op === 'reset') return this.renderTranscript();
    const near = this.isNearEnd();
    if (d.op === 'add') {
      if (this.list.querySelector('.welcome')) clear(this.list);
      if (d.entry.role === 'system' && !d.entry.text) return;
      this.list.append(this.entryEl(d.entry));
    } else if (d.op === 'delta') {
      const el = this.entryEls.get(d.id);
      const text = el?.querySelector('.text');
      if (text && d.entry) text.textContent = d.entry.text;
      else if (el && d.entry) this.fillAssistant(el, d.entry);
    } else if (d.entry) {
      const el = this.entryEls.get(d.id);
      if (el) this.fillAssistant(el, d.entry);
      if (d.op === 'done' && d.entry.state === 'error' && d.entry.error && /api key|credential|not configured|sign in|login/i.test(d.entry.error)) {
        toast('The orchestrator needs a model. Open Settings → Orchestrator.', {
          level: 'warn',
          action: { label: 'Open', run: () => this.ctx.openSettings('orchestrator') },
        });
      }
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
    const cs = state.orchestrator.confirms ?? [];
    const own = (state.questions ?? []).filter((q) => q.orchestrator);
    const openOwn = () => state.orchestrator.brainSession && this.ctx.navigate(`#/s/${encodeURIComponent(state.orchestrator.brainSession)}`);
    clear(
      this.confirmBox,
      own.map((q) => h('div.confirm-card', questionCard(q, { showLabel: false, open: openOwn }))),
      cs.map((c) =>
        h(
          'div.confirm-card',
          { role: 'alertdialog', 'aria-label': c.title },
          h('div.t', c.title + '?'),
          c.detail ? h('pre', c.detail) : null,
          h(
            'div.row',
            h('button.btn.primary', { onclick: () => this.ctx.socket.send({ type: 'confirm', id: c.id, approve: true }) }, icon('check'), 'Yes, do it'),
            h('button.btn', { onclick: () => this.ctx.socket.send({ type: 'confirm', id: c.id, approve: false }) }, 'No'),
            h('span.faint', { style: { fontSize: '13px' } }, 'or say “yes” / “no”'),
          ),
        ),
      ),
    );
    if (cs.length || own.length) this.scrollToEnd();
  }

  // ---- right column: attention + tasks ----
  renderSide() {
    const blocked = allSessions().filter((s) => s.status === 'blocked');
    const asks = new Map((state.questions ?? []).filter((q) => !q.orchestrator).map((q) => [q.sessionId, q]));
    const tasks = state.tasks.slice(0, 12);
    const open = (id) => this.ctx.navigate(`#/s/${encodeURIComponent(id)}`);
    clear(
      this.side,
      h('div.panel-title', 'Needs you'),
      blocked.length
        ? h(
            'div.attention',
            blocked.map((s) =>
              asks.has(s.id)
                ? questionCard({ ...asks.get(s.id), label: sessionTitle(s) }, { compact: true, open: () => open(s.id) })
                : h(
                    'button.attn',
                    { onclick: () => open(s.id) },
                    h('div.row', h('span.dot.blocked'), h('strong', sessionTitle(s))),
                    h('span.faint', { style: { fontSize: '12px' } }, `${s.machine.label} · ${s.workspace.label}`),
                  ),
            ),
          )
        : h('p.faint', { style: { fontSize: '13px', margin: '0 0 20px' } }, 'Nothing is waiting for you.'),
      h('div.panel-title', 'Delegated tasks'),
      tasks.length
        ? tasks.map((t) =>
            h(
              'div.task',
              h(
                'div.head',
                h('button.btn.ghost.small', { style: { padding: 0, height: 'auto' }, onclick: () => open(t.sessionId) }, t.sessionLabel ?? t.sessionId),
                h(`span.status-text.${t.state === 'blocked' ? 'blocked' : t.state === 'done' ? 'done' : t.state === 'working' || t.state === 'sent' ? 'working' : ''}`, t.state),
              ),
              h('div.what', t.text),
              h('div.faint', { style: { fontSize: '12px' } }, timeAgo(t.updatedAt)),
            ),
          )
        : h('p.faint', { style: { fontSize: '13px', margin: 0 } }, 'Tasks you give through Vicar show up here.'),
    );
  }
}
