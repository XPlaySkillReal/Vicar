// One thread: its conversation, the box to write in, and next to it either
// what is going on around it (details) or one thing opened up (its changes, a
// subagent).

import { h, clear, icon, debounce } from '../dom.js';
import { del, get, post, put } from '../api.js';
import { latestTodos } from '../blocks.js';
import { menuItem, menuLine, popover } from '../menu.js';
import { agentName, agentsOf, allThreads, findThread, knownAgent, on, STATE_LABEL, state, threadState, threadTitle, tildify, projectName } from '../store.js';
import { saidBefore } from '../mention.js';
import { toast, toastError } from '../toast.js';
import { cacheText } from './cache.js';
import { askActions, loadActions } from './actions.js';
import { ChangesPane, TurnChanges } from './changes.js';
import { Composer } from './composer.js';
import { askDeleteThread, askRenameThread } from './thread-dialogs.js';
import { ItemList, todoList } from './items.js';
import { modelPicker, modePicker, planToggle } from './pickers.js';
import { agentBadge, meter, tokensText } from './parts.js';
import { resultCard } from './result-card.js';
import { threadLimits } from './limit-cards.js';
import { resultsOf } from '../results.js';
import { tr } from '../i18n.js';

const url = (id, what = '') => `/api/threads/${encodeURIComponent(id)}${what}`;

/** What buttons in a conversation do, for a thread and for a subagent in it. */
const actions = (id, view) => ({
  answer: (ask, reply) =>
    post(url(id, '/answer'), { ask: ask.id, reply }).then(
      () => true,
      (err) => (toastError(err), false),
    ),
  implement: async (plan, fresh, button) => {
    button.disabled = true;
    try {
      const { thread } = await post(url(id, '/implement'), { item: plan.id, fresh });
      if (thread) view.ctx.navigate(`#/t/${encodeURIComponent(thread)}`);
    } catch (err) {
      button.disabled = false;
      toastError(err);
    }
  },
  stopRun: (item) => post(url(id, '/stop-run'), { item }).catch(toastError),
  openAgent: (item) => view.openPanel({ kind: 'agent', item }),
  openChanges: (item, file) => view.openPanel({ kind: 'turn', item, file }),
});

export class ThreadView {
  constructor(id, ctx) {
    this.id = id;
    this.ctx = ctx;
    this.panel = null;
    const t = this.thread;
    this.list = new ItemList({ cwd: t?.cwd, act: actions(id, this) });
    this.older = h('button.btn.small.older', { type: 'button', hidden: true, onclick: () => this.loadOlder() }, tr('Show earlier messages'));
    this.status = h('div.live-status', { hidden: true, 'aria-live': 'polite' });
    this.result = h('div.thread-result');
    this.scroller = h('div.chat', { onscroll: () => this.scrolled() }, h('div.chat-inner', this.older, this.list.el, this.result, this.status));
    this.jump = h('button.jump', { type: 'button', hidden: true, onclick: () => this.toEnd(true) }, icon('chevron'), tr('Latest'));
    this.queue = h('div.queue', { hidden: true });
    this.list.onBefore = () => (this.stuck = this.atEnd());
    this.list.onDrawn = () => this.stuck && this.toEnd();

    const update = (patch) => put(url(id), patch).catch(toastError);
    this.model = modelPicker({ locked: true, get: () => ({ agents: [this.agent].filter(Boolean), agent: this.thread?.agent, model: this.thread?.model, effort: this.thread?.effort }), set: (p) => update({ ...(p.model !== undefined ? { model: p.model } : {}), ...(p.effort !== undefined ? { effort: p.effort } : {}) }) });
    this.mode = modePicker({ get: () => ({ mode: this.thread?.mode, modes: this.agent?.modes ?? [this.thread?.mode ?? 'auto'] }), set: (mode) => update({ mode }) });
    const flipPlan = (plan = !this.thread?.plan) => this.agent?.plan !== false && update({ plan });
    this.plan = planToggle({ get: () => this.thread?.plan === true, set: flipPlan });
    this.composer = new Composer({
      id,
      voice: ctx.voice,
      placeholder: '',
      label: tr('Message'),
      tools: [this.model, this.mode, this.plan],
      commands: () => ({ thread: id }),
      menus: { model: () => this.model.click(), effort: () => this.model.click(), rename: () => askRenameThread(id), plan: () => flipPlan(true) },
      mentions: () => ({ machine: this.thread?.machine.id, cwd: this.thread?.cwd, thread: id }),
      earlier: () => saidBefore([...this.list.items.values()]),
      onSend: (msg) => this.send(msg),
      onStop: () => post(url(id, '/interrupt')).catch(toastError),
    });
    this.composer.onPlan = () => flipPlan();
    this.bar = h('header.bar');
    this.side = h('aside.thread-side');
    this.main = h('div.thread-main', this.scroller, h('div.composer-dock', this.jump, this.queue, this.composer.el));
    this.composer.tray.bindDrop(this.main);
    this.el = h('section.view.thread', this.bar, h('div.thread-body', this.main, this.side));

    this.unsubs = [
      on('fleet', () => this.render()),
      on('tasks', () => this.renderResult()),
      on('usage', () => this.renderSide()),
      on('threadItems', (_v, msg) => msg.thread === id && this.receive(msg)),
      on('rewatch', () => this.watch()),
    ];
    this.clock = setInterval(() => this.renderStatus(), 1000);
    const onResize = debounce(() => this.renderSide(), 150);
    window.addEventListener('resize', onResize);
    this.unsubs.push(() => window.removeEventListener('resize', onResize));
    const onVisible = () => this.tellHidden();
    document.addEventListener('visibilitychange', onVisible);
    this.unsubs.push(() => document.removeEventListener('visibilitychange', onVisible));
    const machine = id.split('/')[0];
    agentsOf(machine).then(() => !this.dead && this.render(), () => {});
    this.watch();
    this.render();
    // For the quick switcher; what is wrong with the file shows in its dialog.
    if (t) loadActions({ machine: t.machine.id, cwd: t.cwd }).catch(() => {});
  }

  get thread() {
    return findThread(this.id);
  }

  get agent() {
    const t = this.thread;
    return t && knownAgent(t.machine.id, t.agent);
  }

  mounted() {
    this.composer.changed();
    this.composer.focus();
    this.toEnd();
  }

  destroy() {
    this.dead = true;
    clearInterval(this.clock);
    this.unsubs.forEach((u) => u());
    this.list.dispose();
    this.closePanel({ quiet: true });
    this.composer.destroy();
    this.ctx.socket.send({ type: 'unwatch' });
  }

  // --- data -----------------------------------------------------------------------------

  /** In a tab in the background you do not read along: then you are told what happens here. */
  tellHidden() {
    this.ctx.socket.send({ type: 'hidden', hidden: document.hidden });
  }

  watch() {
    this.tellHidden();
    this.ctx.socket.send({ type: 'watch', thread: this.id });
  }

  receive(msg) {
    if (msg.type === 'thread') {
      if (msg.error) return this.list.items.size || clear(this.list.el, h('div.empty', msg.error));
      this.older.hidden = !msg.more;
      this.first = msg.items[0]?.id;
      const wasEmpty = !this.list.items.size;
      this.list.reset(msg.items);
      if (wasEmpty) this.toEnd();
    } else {
      if (msg.items) {
        this.list.put(msg.items.filter((i) => !i.parent));
        this.panel?.list?.put(msg.items.filter((i) => i.parent === this.panel.item));
        if (msg.items.some((i) => i.type === 'todos')) this.renderSide();
        if (this.panel?.kind === 'agent' && msg.items.some((i) => i.id === this.panel.item)) this.renderPanelHead();
      }
      if (msg.delta) {
        this.list.delta(msg.delta);
        this.panel?.list?.delta(msg.delta);
      }
    }
    this.renderStatus();
  }

  async loadOlder() {
    this.older.disabled = true;
    try {
      const { items, more } = await get(url(this.id, `/items?before=${encodeURIComponent(this.first)}`));
      const height = this.scroller.scrollHeight;
      this.first = items[0]?.id ?? this.first;
      this.older.hidden = !more;
      this.list.prepend(items);
      this.scroller.scrollTop += this.scroller.scrollHeight - height;
    } catch (err) {
      toastError(err);
    } finally {
      this.older.disabled = false;
    }
  }

  async send(msg) {
    const [ask] = this.thread?.asks ?? [];
    const said = msg.text.trim();
    // An open question is answered by what you type; an approval is turned down with it.
    if (ask && said && !msg.attachments.length) {
      const only = ask.questions?.length === 1 ? ask.questions[0] : null;
      if (ask.kind === 'approval') return post(url(this.id, '/answer'), { ask: ask.id, reply: { decision: 'deny', message: said } });
      if (only) return post(url(this.id, '/answer'), { ask: ask.id, reply: { answers: { [only.question]: only.multi ? [said] : said } } });
    }
    this.stuck = true;
    await post(url(this.id, '/send'), msg);
    this.toEnd();
  }

  // --- scrolling ---------------------------------------------------------------------------

  atEnd() {
    const s = this.scroller;
    return s.scrollHeight - s.scrollTop - s.clientHeight < 80;
  }

  toEnd(smooth = false) {
    requestAnimationFrame(() => this.scroller.scrollTo({ top: this.scroller.scrollHeight, behavior: smooth ? 'smooth' : 'instant' }));
  }

  scrolled() {
    this.jump.hidden = this.atEnd();
  }

  // --- drawing ----------------------------------------------------------------------------------

  render() {
    const t = this.thread;
    if (!t) {
      clear(this.bar, h('button.icon-btn.menu-btn', { type: 'button', onclick: this.ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')), h('h1.bar-title', tr('This thread is gone.')));
      this.composer.el.hidden = true;
      return;
    }
    this.composer.el.hidden = false;
    this.list.cwd = t.cwd;
    if (!document.hidden && t.unread) this.ctx.socket.send({ type: 'seen', id: this.id });
    this.renderBar(t);
    this.renderQueue(t);
    this.renderResult();
    this.renderSide();
    this.renderStatus();
    this.model.update();
    this.mode.update();
    this.plan.update();
    this.plan.hidden = this.agent?.plan === false;
    const [ask] = t.asks;
    this.composer.input.placeholder = ask ? (ask.kind === 'approval' ? tr('Deny and say why, or answer above') : tr('Your answer')) : t.status === 'working' ? tr('Add something; it waits until the agent is done') : t.asks.length ? '' : tr('Ask {agent} for changes', { agent: agentName(t.agent) });
    this.composer.setWorking(t.status !== 'idle');
  }

  /** What became of its work, below the last answer: only once its agent is through. */
  renderResult() {
    const [r] = resultsOf(state.tasks.filter((x) => x.sessionId === this.id), findThread);
    const shown = r && r.thread.status === 'idle' && (r.task.gate || r.task.land) && (r.task.gate?.step || r.task.gate?.files !== 0) ? r : null;
    const sig = JSON.stringify(shown && [shown.state, shown.task]);
    if (sig === this.resultSig) return;
    this.resultSig = sig;
    const near = this.atEnd();
    clear(this.result, shown ? resultCard(shown) : null);
    if (near) this.toEnd();
  }

  renderBar(t) {
    const st = threadState(t);
    const sig = JSON.stringify([t.title, st, t.machine.label, t.cwd, t.project, t.branch, t.settled, this.panel?.kind]);
    if (sig === this.barSig) return;
    this.barSig = sig;
    const more = h('button.icon-btn', { type: 'button', title: tr('More'), 'aria-label': tr('More'), 'aria-haspopup': 'menu', onclick: (ev) => this.menu(ev.currentTarget) }, icon('more'));
    clear(
      this.bar,
      h('button.icon-btn.menu-btn', { type: 'button', onclick: this.ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
      h('div.bar-what', h('button.bar-title', { type: 'button', title: tr('Rename'), onclick: () => askRenameThread(this.id) }, threadTitle(t)), h('span.bar-sub', [projectName(t), t.branch, state.fleet.tree.length > 1 ? t.machine.label : null].filter(Boolean).join(' · '))),
      STATE_LABEL[st] ? h(`span.state.${st}`, tr(STATE_LABEL[st])) : null,
      h('span.grow'),
      h(`button.btn.small.ghost${this.panel?.kind === 'changes' ? '.on' : ''}`, { type: 'button', onclick: () => (this.panel?.kind === 'changes' ? this.closePanel() : this.openPanel({ kind: 'changes' })) }, icon('branch'), h('span.hide-narrow', tr('Changes'))),
      h('button.icon-btn.details-btn', { type: 'button', title: tr('Details'), 'aria-label': tr('Details'), onclick: (ev) => popover(ev.currentTarget, () => this.details(this.thread), { cls: 'details-pop', align: 'end' }) }, icon('info')),
      more,
    );
  }

  menu(anchor) {
    const t = this.thread;
    const call = (path) => post(url(this.id, path)).catch(toastError);
    popover(
      anchor,
      (close) =>
        [
          menuItem({ label: tr('Rename'), icon: 'edit', run: () => (close(), askRenameThread(this.id)) }),
          menuItem({ label: t.settled ? tr('Make it active') : tr('Move to earlier sessions'), icon: 'archive', disabled: t.status !== 'idle', run: () => (close(), put(url(this.id), { settled: !t.settled }).catch(toastError)) }),
          menuItem({ label: tr('New thread in this folder'), icon: 'plus', run: () => (close(), this.ctx.navigate(`#/new?${new URLSearchParams({ machine: t.machine.id, cwd: t.cwd, agent: t.agent })}`)) }),
          menuItem({ label: tr('When it is done…'), icon: 'branch', run: () => (close(), import('./automations.js').then((m) => m.askChain({ thread: this.id }))) }),
          menuItem({ label: tr('Project commands'), icon: 'terminal', run: () => (close(), askActions(this.id)) }),
          menuItem({ label: tr('Compact the context'), icon: 'archive', disabled: t.status !== 'idle' || !t.session, run: () => (close(), call('/compact')) }),
          menuItem({ label: tr('Look at it now'), note: tr('Runs the checks, and a small model looks at the changes'), icon: 'search', disabled: t.status !== 'idle', run: () => (close(), call('/check')) }),
          menuLine(),
          menuItem({ label: tr('Delete thread'), icon: 'trash', danger: true, run: () => (close(), askDeleteThread(this.id)) }),
        ],
      { align: 'end' },
    );
  }

  /** What it is doing right now and for how long. */
  renderStatus() {
    const t = this.thread;
    const show = t && t.status === 'working' && t.turnAt;
    this.status.hidden = !show && !t?.limitedUntil;
    if (show) {
      const s = Math.max(0, Math.floor((Date.now() - t.turnAt) / 1000));
      const time = s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      const text = tr('Working for {time}', { time });
      if (this.statusText !== text) clear(this.status, h('span.spin'), h('span', (this.statusText = text)));
    } else if (t?.limitedUntil > Date.now()) {
      const text = tr('The usage limit is reached. It resets {time}.', { time: new Date(t.limitedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) });
      if (this.statusText === text) return;
      this.statusText = text;
      const auto = h('input', { type: 'checkbox', checked: t.autoContinue === true, onchange: () => put(url(this.id), { autoContinue: auto.checked }).catch(toastError) });
      clear(this.status, icon('clock'), h('span', text), h('label.switch', auto, tr('Then go on by itself')));
    } else if (this.status.hidden === false) this.status.hidden = true;
    else this.statusText = null;
  }

  /** What waits for the agent, oldest first. */
  renderQueue(t) {
    const sig = JSON.stringify([t.queue, t.status, this.agent?.steer]);
    if (sig === this.queueSig) return;
    this.queueSig = sig;
    this.queue.hidden = !t.queue.length;
    clear(
      this.queue,
      t.queue.map((m) =>
        h(
          'div.queue-row',
          icon('clock'),
          h('span.queue-text', { title: m.show ?? m.text }, m.show || m.text),
          t.status === 'idle' || this.agent?.steer ? h('button.btn.small.ghost', { type: 'button', onclick: () => post(url(this.id, `/queue/${m.id}`)).catch(toastError) }, t.status === 'idle' ? tr('Send') : tr('Send now')) : null,
          h('button.icon-btn', { type: 'button', title: tr('Take back into the box'), 'aria-label': tr('Take back into the box'), onclick: () => this.takeBack(m.id) }, icon('undo')),
        ),
      ),
    );
  }

  async takeBack(message) {
    try {
      const { text } = await del(url(this.id, `/queue/${message}`));
      this.composer.set([text, this.composer.text].filter((x) => x.trim()).join('\n'), { end: true });
      this.composer.input.focus();
    } catch (err) {
      toastError(err);
    }
  }

  // --- next to the conversation -------------------------------------------------------------------

  renderSide() {
    const t = this.thread;
    if (!t || this.panel) return;
    const wide = this.el.clientWidth >= 1080 || (!this.el.isConnected && innerWidth >= 1340);
    this.side.className = `thread-side${wide ? ' details' : ' off'}`;
    clear(this.side, wide ? this.details(t) : null);
  }

  details(t) {
    const line = (label, ...value) => h('div.det-line', h('span', label), h('span.det-value', value));
    const kids = allThreads().filter((x) => x.parent === t.threadId && x.machine.id === t.machine.id);
    const todos = t.status === 'idle' && t.todos?.done === t.todos?.total ? null : latestTodos([...this.list.items.values()]);
    const { used, max } = t.context ?? {};
    const cache = cacheText(t);
    return h(
      'div.det',
      line(tr('Agent'), agentBadge(t.agent), agentName(t.agent)),
      line(tr('Machine'), t.machine.label),
      line(tr('Folder'), h('code', { title: t.cwd }, tildify(t.cwd))),
      t.branch ? line(tr('Branch'), h('code', t.branch)) : null,
      t.copy ? line(tr('Copy'), tr('its own')) : null,
      used
        ? h('div.det-block', h('div.det-line', h('span', tr('Context')), h('span.det-value', max ? `${Math.round((used / max) * 100)} % ${tr('of')} ${tokensText(max)}` : tokensText(used))), max ? meter(used / max, tr('Context')) : null, cache ? h('div.det-note', cache) : null)
        : null,
      t.usage?.tokens ? line(tr('Used so far'), h('span', { title: tr('What it would cost at API prices. A subscription is not charged this.') }, `${tokensText(t.usage.tokens)}${t.usage.cost ? ` · ≈ ${money(t.usage.cost)}` : ''}`)) : null,
      threadLimits(t.machine.id, t.agent),
      todos?.length ? h('div.det-block', h('div.det-title', tr('Tasks')), todoList(todos)) : null,
      t.agents.length ? h('div.det-block', h('div.det-title', tr('Subagents')), t.agents.map((a) => h('button.det-row', { type: 'button', onclick: () => this.openPanel({ kind: 'agent', item: a.id }) }, h('span.spin'), h('span', a.title || a.kind)))) : null,
      t.runs?.length ? h('div.det-block', h('div.det-title', tr('Running')), t.runs.map((r) => h('div.det-row.det-run', h('span.spin'), h('span.grow', r.title), r.url ? h('a.link', { href: r.url, target: '_blank', rel: 'noopener' }, tr('Open')) : null, h('button.btn.small.ghost', { type: 'button', onclick: () => post(url(this.id, '/stop-run'), { item: r.id }).catch(toastError) }, tr('Stop'))))) : null,
      kids.length ? h('div.det-block', h('div.det-title', tr('Threads from here')), kids.map((k) => h('button.det-row', { type: 'button', onclick: () => this.ctx.navigate(`#/t/${encodeURIComponent(k.id)}`) }, h(`span.dot.${threadState(k)}`), h('span', threadTitle(k))))) : null,
    );
  }

  openPanel(panel) {
    this.closePanel({ quiet: true });
    this.panel = panel;
    this.side.className = 'thread-side panel';
    this.panelHead = h('div.panel-head');
    if (panel.kind === 'agent') this.openAgent(panel);
    else {
      panel.view = panel.kind === 'changes' ? new ChangesPane(this.id) : new TurnChanges(this.id, panel.item, panel.file);
      this.renderPanelHead();
      clear(this.side, this.panelHead, h('div.panel-body', panel.view.el));
      panel.view.load();
    }
    this.el.classList.add('has-panel');
    const t = this.thread;
    if (t) this.renderBar(t);
  }

  closePanel({ quiet = false } = {}) {
    if (!this.panel) return;
    this.panel.list?.dispose();
    this.panel = null;
    this.el.classList.remove('has-panel');
    clear(this.side);
    if (quiet) return;
    this.renderSide();
    if (this.thread) this.renderBar(this.thread);
  }

  /** The whole story of a subagent, live. */
  async openAgent(panel) {
    const list = (panel.list = new ItemList({ cwd: this.thread?.cwd, act: actions(this.id, this) }));
    const box = h('div.panel-body', list.el);
    list.onBefore = () => (panel.stuck = box.scrollHeight - box.scrollTop - box.clientHeight < 80);
    list.onDrawn = () => panel.stuck && (box.scrollTop = box.scrollHeight);
    this.renderPanelHead();
    clear(this.side, this.panelHead, box);
    try {
      const { items } = await get(url(this.id, `/items?parent=${encodeURIComponent(panel.item)}`));
      if (this.panel !== panel) return;
      const it = this.list.items.get(panel.item);
      const early = [...list.items.values()];
      list.reset([...(it?.prompt ? [{ id: `${it.id}-prompt`, type: 'user', text: it.prompt, at: it.at }] : []), ...items]);
      list.put(early);
      if (!items.length && it?.result) list.put([{ id: `${it.id}-result`, type: 'text', text: it.result, at: it.at }]);
    } catch (err) {
      if (this.panel === panel) clear(box, h('p.faint', err.message));
    }
  }

  renderPanelHead() {
    const { panel } = this;
    const it = panel.kind === 'agent' ? this.list.items.get(panel.item) : null;
    const stop = it?.status === 'running' ? h('button.btn.small', { type: 'button', onclick: () => post(url(this.id, '/stop-agent'), { item: it.id }).then(() => toast(tr('Stopping it…'), { timeout: 2000 }), toastError) }, icon('stop'), tr('Stop')) : null;
    clear(
      this.panelHead,
      it?.status === 'running' ? h('span.spin') : icon(it ? 'conductor' : 'branch'),
      h('div.grow.panel-name', h('strong', it ? it.title || tr('Subagent') : panel.kind === 'changes' ? tr('Changes in the folder') : tr('Changes of this turn')), it ? h('span.faint', [it.kind, it.model, it.tokens ? tokensText(it.tokens) : null].filter(Boolean).join(' · ')) : null),
      stop,
      h('button.icon-btn', { type: 'button', title: tr('Close'), 'aria-label': tr('Close'), onclick: () => this.closePanel() }, icon('close')),
    );
  }
}

export const money = (usd) => `${usd < 10 ? usd.toFixed(2) : Math.round(usd)} $`;
