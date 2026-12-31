// The orchestrator: you talk or type, it hands the work to threads of its own
// and reports. The threads it started show like subagents, and whatever any
// agent asks can be answered right here.

import { h, clear, icon, clockTime, timeAgo } from '../dom.js';
import { post } from '../api.js';
import { draftText, keepText } from '../drafts.js';
import { saveSettings } from '../main.js';
import { markdown } from '../markdown.js';
import { menuItem, menuLine, popover } from '../menu.js';
import { STATE_LABEL, allThreads, brainLabel, findThread, on, state, threadTitle, projectName } from '../store.js';
import { resultsOf } from '../results.js';
import { stepsLine } from '../steps.js';
import { toastError } from '../toast.js';
import { answeredAsk, askCard, askFrame, planCard } from './ask-card.js';
import { sentFiles } from './attach.js';
import { planRows } from './automations.js';
import { Composer } from './composer.js';
import { copyButton } from './items.js';
import { agentBadge } from './parts.js';
import { resultCard, stepNow, stepper } from './result-card.js';
import { souffleurStatus, toggleSouffleur } from './souffleur.js';
import { agentsAtWork, endedTasks, taskEl } from './task-list.js';
import { tr } from '../i18n.js';

const TOOL_LABELS = {
  work: 'Gave out work',
  look: 'Looked closer',
  answer: 'Answered',
  thread: 'Tidied up',
  land: 'Brought it in',
  run_command: 'Ran a command',
  ask_user: 'Asked you',
  automate: 'Planned',
  remember: 'Remembered',
  recall: 'Recalled',
  forget: 'Forgot',
  write_note: 'Wrote a note',
  usage_limits: 'Looked at the usage limits',
  list_tasks: 'Checked tasks',
};
const DID = { stop: 'Stopped an agent', settle: 'Put a thread aside', activate: 'Brought a thread back', rename: 'Renamed a thread', delete: 'Deleted a thread' };
const CARD_COMES_MS = 3000;
const LANDED_SHOWN = 3; // results that are in the project already

function toolLabel(t) {
  const base = tr((t.name === 'thread' && DID[t.input?.do]) || (TOOL_LABELS[t.name] ?? t.name.replace(/_/g, ' ')));
  const thread = t.input?.thread && findThread(String(t.input.thread));
  const target = thread ? threadTitle(thread) : (t.input?.title ?? t.input?.machine ?? null);
  return target ? `${base}: ${target}` : base;
}

export class OrchestratorView {
  constructor(ctx) {
    this.ctx = ctx;
    this.voice = ctx.voice;
    this.entries = new Map();
    this.shownAt = new Map(); // entry of an ask -> when this page first drew it
    this.openSteps = new Set(); // replies whose steps you unfolded; survives redraws
    this.asks = new Map(); // cards of open asks and plans: id -> element

    this.sub = h('span.bar-sub');
    this.bar = h(
      'header.bar',
      h('button.icon-btn.menu-btn', { type: 'button', onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
      h('div.bar-what', h('h1.bar-title', 'Orchestrator'), this.sub),
      h('span.grow'),
      h('button.btn.small.ghost', { type: 'button', title: tr('Start a fresh conversation (memory stays)'), 'aria-label': tr('New conversation'), onclick: () => this.fresh() }, icon('plus'), h('span.hide-narrow', tr('New conversation'))),
      h('button.icon-btn.details-btn', { type: 'button', title: tr('Details'), 'aria-label': tr('Details'), onclick: (ev) => popover(ev.currentTarget, () => this.details(), { cls: 'details-pop', align: 'end' }) }, icon('info')),
      h('button.icon-btn', { type: 'button', title: tr('More'), 'aria-label': tr('More'), 'aria-haspopup': 'menu', onclick: (ev) => this.menu(ev.currentTarget) }, icon('more')),
    );
    this.list = h('div.items');
    this.below = h('div.items');
    this.status = h('div.live-status', { hidden: true, 'aria-live': 'polite' });
    this.scroller = h('div.chat', { onscroll: () => (this.jump.hidden = this.atEnd()) }, h('div.chat-inner', this.list, this.below, this.status));
    this.jump = h('button.jump', { type: 'button', hidden: true, onclick: () => this.toEnd(true) }, icon('chevron'), tr('Latest'));

    this.handsfree = h('button.chip.toggle-chip', { type: 'button', onclick: () => this.toggleHandsfree() }, icon('mic'), h('span.chip-text', tr('Hands-free')));
    this.speaker = h('button.icon-btn', { type: 'button', onclick: () => this.voice.setSpeaker(!this.voice.speaker.enabled) });
    this.hush = h('button.btn.small.ghost', { type: 'button', hidden: true, onclick: () => this.voice.hush() }, icon('stop'), tr('Stop speaking'));
    this.composer = new Composer({
      id: 'orchestrator',
      to: 'orchestrator',
      voice: ctx.voice,
      placeholder: tr('What should your agents do?'),
      label: tr('Message the orchestrator'),
      tools: [this.speaker, this.handsfree, this.hush],
      talk: () => ({ continuous: state.settings.voice.mode === 'handsfree' }),
      onSend: async ({ text }) => {
        this.voice.speaker.ensure();
        this.voice.hush();
        ctx.socket.send({ type: 'say', text: text.trim() });
      },
      onStop: () => ctx.socket.send({ type: 'cancel' }),
    });
    this.composer.mic.classList.add('big');
    this.hint = h('p.dock-hint');
    this.side = h('aside.thread-side.details');
    this.main = h('div.thread-main', this.scroller, h('div.composer-dock', this.jump, this.composer.el, this.hint));
    this.composer.tray.bindDrop(this.main);
    this.el = h('section.view.thread.orch', this.bar, h('div.thread-body', this.main, this.side));

    this.unsubs = [
      on('transcript', (_v, d) => this.onTranscript(d)),
      on(['orchestrator', 'settings', 'fleet', 'tasks'], () => this.renderBelow()),
      on(['orchestrator', 'settings'], () => this.renderState()),
      on(['fleet', 'tasks', 'plans', 'usage'], () => this.renderSide()),
      on(['voiceui', 'voice', 'settings'], () => this.renderVoice()),
      on('voicedraft', () => this.takeDraft()),
    ];
    // Ages ("2 min ago") move on without any event.
    this.clock = setInterval(() => this.renderSide(), 30_000);
    this.renderTranscript();
    this.renderBelow();
    this.renderState();
    this.renderSide();
    this.renderVoice();
  }

  mounted() {
    this.composer.set(draftText('orchestrator'));
    this.takeDraft();
    this.toEnd();
    this.composer.focus();
  }

  destroy() {
    clearInterval(this.clock);
    this.unsubs.forEach((u) => u());
    this.composer.destroy();
    if (this.voice.phase === 'listening' && !this.voice.continuous) this.voice.cancel();
  }

  async fresh() {
    try {
      await post('/api/conversation/new');
      state.transcript = [];
      this.renderTranscript();
    } catch (err) {
      toastError(err);
    }
  }

  menu(anchor) {
    const s = souffleurStatus();
    popover(
      anchor,
      (close) => [
        state.orchestrator.brainSession ? menuItem({ label: tr('Everything it did, as a thread'), icon: 'panel', run: () => (close(), this.ctx.navigate(`#/t/${encodeURIComponent(state.orchestrator.brainSession)}`)) }) : null,
        menuItem({ label: s.on ? tr('Souffleur on') : tr('Souffleur off'), note: s.title, icon: 'quill', on: s.on, run: () => (close(), toggleSouffleur()) }),
        menuLine(),
        menuItem({ label: tr('Settings'), icon: 'settings', run: () => (close(), this.ctx.openSettings('orchestrator')) }),
      ],
      { align: 'end' },
    );
  }

  // --- voice ---------------------------------------------------------------------------

  /** What you said goes into the box; you send it. */
  takeDraft() {
    const said = state.voicedraft;
    if (!said) return;
    state.voicedraft = '';
    this.composer.set([this.composer.text.trim(), said].filter(Boolean).join(' '), { end: true });
    // Enter sends, and Space still talks. Not on a phone: nothing should pop up there.
    if (matchMedia('(pointer: fine)').matches) this.composer.go.focus();
  }

  async toggleHandsfree() {
    if (this.voice.phase === 'listening') this.voice.cancel();
    await saveSettings({ voice: { mode: state.settings.voice.mode === 'handsfree' ? 'ptt' : 'handsfree' } }).catch(toastError);
  }

  renderVoice() {
    const v = state.voiceui ?? {};
    const free = state.settings.voice.mode === 'handsfree';
    this.handsfree.classList.toggle('on', free);
    this.handsfree.setAttribute('aria-pressed', String(free));
    this.handsfree.title = tr('It keeps listening and answers when you pause');
    clear(this.speaker, icon(v.speakerOn ? 'speaker' : 'mute'));
    this.speaker.classList.toggle('on', Boolean(v.speakerOn));
    this.speaker.title = v.speakerOn ? tr('Voice replies on') : tr('Voice replies off');
    this.speaker.setAttribute('aria-label', this.speaker.title);
    this.hush.hidden = !v.speaking;
    const model = state.voice?.stt?.installed || state.settings.voice.stt.engine === 'browser';
    this.hint.textContent = !model ? tr('No speech model yet (Settings → Voice): the browser listens.') : free ? tr('Tap the microphone and talk. Vicar answers when you pause.') : matchMedia('(pointer: coarse)').matches ? tr('Hold the microphone while you talk.') : tr('Hold the microphone (or Space) while you talk.');
  }

  renderState() {
    const o = state.orchestrator;
    this.sub.textContent = brainLabel() ?? tr('No agent yet');
    this.composer.setWorking(Boolean(o.busy));
    this.renderStatus();
  }

  /** What it is doing right now. */
  renderStatus() {
    const o = state.orchestrator;
    this.status.hidden = !o.busy && !o.brainError;
    if (this.status.hidden) return;
    if (!o.busy) return void clear(this.status, icon('alert'), h('span', o.brainError), h('button.link', { type: 'button', onclick: () => this.ctx.openSettings('orchestrator') }, tr('Settings')));
    const step = state.transcript.findLast((e) => e.role === 'assistant')?.tools?.findLast((t) => t.state === 'running');
    clear(this.status, h('span.spin'), h('span', [step ? toolLabel(step) : tr('Thinking…'), o.queued ? tr('{n} more waiting', { n: o.queued }) : null].filter(Boolean).join(' · ')));
  }

  // --- the conversation --------------------------------------------------------------------

  atEnd() {
    const s = this.scroller;
    return s.scrollHeight - s.scrollTop - s.clientHeight < 120;
  }

  toEnd(smooth = false) {
    requestAnimationFrame(() => this.scroller.scrollTo({ top: this.scroller.scrollHeight, behavior: smooth ? 'smooth' : 'instant' }));
  }

  renderTranscript() {
    this.entries.clear();
    const list = state.transcript.filter((e) => e.role !== 'system' || e.state === 'error' || e.text);
    clear(this.list, list.length ? list.map((e) => this.entry(e)) : this.welcome());
    this.toEnd();
  }

  welcome() {
    const s = state.fleet.summary ?? {};
    const ask = (t) => h('button.suggest', { type: 'button', onclick: () => (this.composer.set(t), this.composer.input.focus()) }, t);
    return h(
      'div.welcome',
      h('h2', tr('What should your agents do?')),
      h('p', s.agents ? [s.working ? tr('{n} working', { n: s.working }) : null, s.blocked ? tr('{n} waiting for you', { n: s.blocked }) : null].filter(Boolean).join(', ') : null, ' ', tr('Talk to Vicar. It starts the right agent, keeps track, and tells you when something is done or needs you.')),
      h('div.suggests', ask(tr("What's everyone working on?")), ask(tr('Start Claude in ~/projects/shop and have it fix the failing tests.')), ask(tr('Who needs my input right now?'))),
    );
  }

  entry(e) {
    let el;
    if (e.role === 'user') el = h('div.me', sentFiles(e.attachments), e.text ? h('div.bubble', h('div.said', e.text)) : null, h('div.me-acts', h('span.faint', { title: clockTime(e.ts) }, e.source === 'voice' ? `${tr('spoken')} · ${timeAgo(e.ts)}` : timeAgo(e.ts)), e.text ? copyButton(e.text) : null));
    else if (e.role === 'event') el = h('div.divider', h('span', e.text));
    else if (e.role === 'system') el = e.state === 'error' ? h('div.notice.error', icon('alert'), h('div', e.text)) : h('div.divider', h('span', e.text));
    else this.fill((el = h('div.orch-reply')), e);
    this.entries.set(e.id, el);
    return el;
  }

  fill(el, e) {
    const tools = e.tools ?? [];
    if (e.ask) return this.fillAsk(el, e);
    clear(
      el,
      tools.length ? this.steps(e.id, tools) : null,
      e.text ? h(`div.md.answer${e.state === 'streaming' ? '.streaming' : ''}`, markdown(e.text), e.state === 'streaming' ? null : h('div.answer-acts', copyButton(e.text), h('span.faint', { title: clockTime(e.ts) }, timeAgo(e.ts)))) : null,
      e.state === 'cancelled' ? h('div.divider', h('span', tr('stopped'))) : null,
      e.error ? h('div.notice.error', icon('alert'), h('div', e.error)) : null,
    );
  }

  /** Its card is there, or about to be: the fleet comes a moment after the entry. */
  hasCard({ id, ask }) {
    return this.asks.has(ask.id) || (ask.state === 'open' && Date.now() - this.shownAt.get(id) < CARD_COMES_MS);
  }

  /** What an agent asked: below as a card while that is open, here in one line once it is over. */
  fillAsk(el, e) {
    const { ask } = e;
    const t = findThread(ask.session);
    const from = [agentBadge(ask.agent), t ? threadTitle(t) : ask.name];
    // By this page's clock: the server's may be ahead. Looked at again in any case: none may come (its machine is away), or one that came may be gone.
    if (!this.shownAt.has(e.id)) {
      this.shownAt.set(e.id, Date.now());
      setTimeout(() => this.entries.has(e.id) && (this.entries.get(e.id).hidden = this.hasCard(e)), CARD_COMES_MS + 50);
    }
    el.hidden = this.hasCard(e);
    clear(el, answeredAsk(ask, t ? h('button.link.ask-who', { type: 'button', onclick: () => this.open(t.id) }, from) : h('span.ask-who', from)));
  }

  /** One line for all steps of a reply; unfolded, each with its result. */
  steps(id, tools) {
    return h(
      'details.worked',
      { open: this.openSteps.has(id), ontoggle: (ev) => ev.target === ev.currentTarget && (ev.target.open ? this.openSteps.add(id) : this.openSteps.delete(id)) },
      h('summary', h('span', stepsLine(tools, toolLabel)), icon('chevron')),
      h('div.fold-body.steps', tools.map((t) => h(`details.step${t.state === 'error' ? '.failed' : ''}`, h('summary', h('span.step-icon', icon('wrench')), h('span.step-title', toolLabel(t)), t.state === 'error' ? h('span.tag.bad', tr('failed')) : null, t.state === 'running' ? h('span.spin') : icon('chevron')), h('div.fold-body', Object.keys(t.input ?? {}).length ? h('pre.out.cmd', JSON.stringify(t.input, null, 2)) : null, t.result ? h('pre.out', t.result) : null)))),
    );
  }

  onTranscript(d) {
    this.renderStatus();
    if (!d) return this.renderTranscript();
    const near = this.atEnd();
    if (d.op === 'add') {
      if (d.entry.role === 'system' && !d.entry.text) return;
      if (!this.entries.size) clear(this.list);
      this.list.append(this.entry(d.entry));
      // A tab left open for days should not keep every entry ever shown.
      while (this.entries.size > 300) {
        const [id, el] = this.entries.entries().next().value;
        el.remove();
        this.entries.delete(id);
      }
    } else if (d.entry) {
      const el = this.entries.get(d.id);
      if (el) this.fill(el, d.entry);
    }
    if (near || d.op === 'add') this.toEnd();
  }

  // --- below it: the threads at work and everything that waits for you -------------------------

  renderBelow() {
    const near = this.atEnd();
    const { question, confirms = [], brainSession } = state.orchestrator;
    // What a thread asks and plans are cards of their own; a result it has besides stays what it is.
    const besidesPlan = (id) => {
      const t = findThread(id);
      return t?.proposed && !t.settled ? { ...t, proposed: null } : t;
    };
    const results = resultsOf(state.tasks, besidesPlan).filter((r) => !r.thread.asks.length);
    const working = results.filter((r) => r.state === 'working');
    // Checked or brought in: its agent rests, but it is still under way.
    const atWork = agentsAtWork(state.tasks, allThreads());
    const open = [...atWork, ...working.filter((r) => !atWork.some((a) => a.id === r.task.sessionId)).map(({ task, thread }) => ({ id: task.sessionId, state: 'working', task, thread }))];
    const waits = new Set(); // the threads with a card of their own below
    const landed = results.filter((r) => r.state === 'landed').slice(0, LANDED_SHOWN);
    const shown = [...landed, ...results.filter((r) => ['ready', 'needs_you'].includes(r.state))];
    const cards = new Map();
    for (const t of allThreads({ own: true })) {
      if (t.role && t.id !== brainSession) continue;
      for (const item of t.asks) {
        waits.add(t.id);
        cards.set(item.id, this.asks.get(item.id) ?? this.askFor(t, item));
      }
    }
    // A plan waits at once, also while subagents of its thread go on: then that shows as at work, too.
    for (const thread of allThreads()) {
      const id = thread.proposed?.id;
      if (!id || thread.settled) continue;
      if (thread.status === 'idle') waits.add(thread.id);
      cards.set(id, this.asks.get(id) ?? planCard(thread, (to) => this.open(to)));
    }
    this.asks = cards;
    const busy = open.filter((a) => !waits.has(a.id));
    for (const e of state.transcript) if (e.ask && this.entries.has(e.id)) this.entries.get(e.id).hidden = this.hasCard(e);
    const sig = JSON.stringify([shown.map(({ task, thread, state: st }) => [st, task, thread.title]), question, confirms, busy.map(({ id, state: st, task, thread }) => [id, st, task?.id, task?.gate, task?.land, thread?.todos, thread?.agents[0]?.title, thread?.title]), [...cards.keys()]]);
    if (sig === this.belowSig) return;
    this.belowSig = sig;
    const typing = this.below.contains(document.activeElement) ? document.activeElement : null;
    clear(
      this.below,
      shown.map((r) => resultCard(r, { open: (id) => this.open(id) })),
      busy.length ? this.running(busy) : null,
      [...cards.values()],
      question ? this.questionCard(question) : null,
      confirms.map((c) => this.confirmCard(c)),
    );
    if (typing?.isConnected) typing.focus({ preventScroll: true });
    if (near) this.toEnd();
  }

  running(agents) {
    return h(
      'div.agents-box',
      h('div.agents-head', icon('conductor'), h('strong', tr(agents.length === 1 ? '1 agent at work for you' : '{n} agents at work for you', { n: agents.length }))),
      agents.map(({ id, state: st, task, thread }) => {
        const waits = st === 'blocked';
        const now = waits ? tr(STATE_LABEL.waiting) : ((task && stepNow(task)) ?? thread?.todos?.now ?? thread?.agents[0]?.title ?? tr(STATE_LABEL.working));
        return h(
          'button.agent-row',
          { type: 'button', onclick: () => this.open(id) },
          waits ? h('span.dot.waiting') : h('span.spin'),
          h('span.agent-text', h('span.agent-title', thread ? threadTitle(thread) : (task.sessionLabel ?? '')), h('span.agent-last', { class: waits ? 'waits' : '' }, [now, thread ? projectName(thread) : null].filter(Boolean).join(' · '))),
          task?.gate !== undefined ? stepper(task, waits ? 'needs_you' : 'working') : null,
          icon('chevron'),
        );
      }),
    );
  }

  open(id) {
    this.ctx.navigate(`#/t/${encodeURIComponent(id)}`);
  }

  /** What an agent asks, answered without leaving. */
  askFor(t, item) {
    return askCard(item, (reply) => post(`/api/threads/${encodeURIComponent(t.id)}/answer`, { ask: item.id, reply }).then(() => true, (err) => (toastError(err), false)), { who: t.role ? 'Vicar' : { thread: t, open: () => this.open(t.id) } });
  }

  /** It cannot give out a task before it knows this. Typing or talking answers, too. */
  questionCard(q) {
    const answer = (option) => this.ctx.socket.send({ type: 'answer', id: q.id, option });
    return askFrame(
      { mark: 'help', tone: 'blue', tag: tr('Question'), who: 'Vicar', title: q.text, label: tr('Vicar asks you something') },
      q.why ? h('p.ask-why', q.why) : null,
      h('div.card-acts', q.options.map((o, i) => h('button.btn', { type: 'button', onclick: () => answer(i) }, o)), h('button.btn.ghost', { type: 'button', onclick: () => answer(null) }, tr('Decide yourself')), h('span.faint.card-hint', tr('Or answer in your own words.'))),
    );
  }

  confirmCard(c) {
    const answer = (approve) => this.ctx.socket.send({ type: 'confirm', id: c.id, approve });
    return askFrame(
      { mark: 'shield', tag: tr('Needs your OK'), who: 'Vicar', title: `${c.title}?`, label: c.title, role: 'alertdialog' },
      c.detail ? h('pre.out', c.detail) : null,
      h('div.card-acts', h('button.btn.primary', { type: 'button', onclick: () => answer(true) }, tr('Yes, do it')), h('button.btn', { type: 'button', onclick: () => answer(false) }, tr('No')), h('span.faint.card-hint', tr('or say “yes” / “no”'))),
    );
  }

  // --- next to it ------------------------------------------------------------------------------

  renderSide() {
    clear(this.side, this.details());
  }

  details() {
    const ended = endedTasks(state.tasks).filter((t) => t.gate === undefined); // results have cards of their own
    const open = (id) => this.open(id);
    return h(
      'div.det',
      ended.length || !state.plans.length ? h('div.det-block', h('div.det-title', tr('Finished tasks')), ended.length ? [ended.slice(0, 8).map((t) => taskEl(t, open)), h('button.link', { type: 'button', onclick: () => post('/api/tasks/dismiss-finished').catch(toastError) }, tr('Clear the list'))] : h('p.det-note', tr('Tasks you give through Vicar show up here once they are done.'))) : null,
      state.plans.length ? h('div.det-block', h('div.det-title', tr('Planned')), planRows()) : null,
    );
  }
}

/** Text that did not get through, back in the box after signing in again. */
export const keepUnsent = (texts) => keepText('orchestrator', [...texts, draftText('orchestrator')].filter(Boolean).join('\n'));
