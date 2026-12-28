// A new thread: say what to do, in which folder, with which agent. The last
// choices are the first offer.

import { h, clear, icon } from '../dom.js';
import { post } from '../api.js';
import { agentsOf, allThreads, folderName, on, state, tildify } from '../store.js';
import { askSetup } from './actions.js';
import { Composer } from './composer.js';
import { folderPicker, projectAt, projects } from './folder-picker.js';
import { modelPicker, modePicker, planToggle } from './pickers.js';
import { topbar } from './parts.js';
import { tr } from '../i18n.js';

const KEY = 'vicar.new-thread';
const NOT_NOW = Object.assign(new Error('not now'), { quiet: true });

export class NewThreadView {
  constructor(ctx, query = '') {
    this.ctx = ctx;
    const q = Object.fromEntries(new URLSearchParams(query));
    let last = {};
    try {
      last = JSON.parse(localStorage.getItem(KEY)) ?? {};
    } catch {
      /* none */
    }
    const cfg = state.settings.sessions ?? {};
    const online = state.fleet.tree.filter((m) => m.status === 'online');
    const recent = projects().find((p) => p.machine.status === 'online' && (!q.machine || p.machine.id === q.machine));
    const lastFits = online.some((m) => m.id === last.machine) && (!q.machine || q.machine === last.machine);
    this.v = {
      machine: q.machine ?? (lastFits ? last.machine : (recent?.machine.id ?? online[0]?.id ?? 'local')),
      cwd: q.cwd ?? (lastFits ? last.cwd : recent?.cwd) ?? '',
      agent: q.agent ?? last.agent ?? cfg.agent ?? '',
      model: '',
      effort: '',
      mode: last.mode ?? cfg.mode ?? 'auto',
      plan: last.plan === true,
      worktree: false,
    };
    this.defaults(q.agent || !last.agent ? {} : last);
    this.agents = [];

    this.folder = folderPicker({ get: () => this.v, set: (p) => this.set(p) });
    this.copy = h('button.chip.toggle-chip', { type: 'button', title: tr('A git worktree with a branch of its own, so agents working at the same time do not get in each other’s way. Changes that are not committed are not in it, nor are ignored files.'), onclick: () => this.set({ worktree: !this.v.worktree }) }, icon('branch'), h('span.chip-text', tr('Own copy')));
    this.model = modelPicker({ get: () => ({ agents: this.agents, ...this.v }), set: (p) => this.set(p.agent && p.agent !== this.v.agent && p.model === '' ? { ...p, ...this.chosenFor(p.agent) } : p) });
    this.mode = modePicker({ get: () => ({ mode: this.v.mode, modes: this.agent?.modes ?? ['ask', 'edits', 'auto'] }), set: (mode) => this.set({ mode }) });
    this.plan = planToggle({ get: () => this.v.plan, set: (plan) => this.set({ plan }) });
    this.note = h('p.new-note', { 'aria-live': 'polite' });
    this.composer = new Composer({ id: 'new', voice: ctx.voice, placeholder: tr('Describe a task, or ask something about the project'), label: tr('Message'), mentions: () => ({ machine: this.v.machine, cwd: this.v.cwd }), commands: () => ({ machine: this.v.machine, agent: this.v.agent, cwd: this.v.cwd }), menus: { model: () => this.model.click(), effort: () => this.model.click(), plan: () => this.agent?.plan !== false && this.set({ plan: true }) }, tools: [this.model, this.mode, this.plan], onSend: (msg) => this.start(msg) });
    this.composer.onPlan = () => this.set({ plan: !this.v.plan });
    this.recent = h('div.recent');
    const past = h('button.link.past-link', { type: 'button', onclick: () => import('./past.js').then((m) => m.askPast({ machine: this.v.machine, navigate: ctx.navigate })) }, icon('history'), tr('Continue an earlier conversation'));
    this.box = h('div.new-inner', h('h1', tr('What should be done?')), h('div.new-where', this.folder, this.copy), this.composer.el, this.note, this.recent, past);
    this.el = h('section.view', topbar(ctx, tr('New thread')), h('div.new-thread', this.box));
    this.composer.tray.bindDrop(this.el);
    this.off = on('fleet', () => (this.folder.update(), this.loadAgents(), this.renderRecent()));
    this.set({});
    this.loadAgents();
    this.renderRecent();
  }

  mounted() {
    this.composer.changed();
    this.composer.focus();
  }

  destroy() {
    this.dead = true;
    this.off();
    this.composer.destroy();
  }

  get agent() {
    return this.agents.find((a) => a.id === this.v.agent) ?? null;
  }

  chosenFor(agent) {
    const cfg = state.settings.sessions ?? {};
    return { model: cfg.models?.[agent] ?? '', effort: cfg.efforts?.[agent] ?? '' };
  }

  defaults(last) {
    Object.assign(this.v, this.chosenFor(this.v.agent), last.agent === this.v.agent && last.agent ? { model: last.model ?? '', effort: last.effort ?? '' } : {});
  }

  async loadAgents() {
    const { machine } = this.v;
    if (this.loadedFor === machine) return;
    const m = state.fleet.tree.find((x) => x.id === machine);
    if (m?.status !== 'online') return;
    this.loadedFor = machine;
    try {
      const agents = await agentsOf(machine);
      if (this.dead || machine !== this.v.machine) return;
      this.agents = agents;
      const ready = agents.filter((a) => a.installed && a.signedIn !== false);
      if (!ready.some((a) => a.id === this.v.agent)) {
        const used = allThreads().find((t) => t.machine.id === machine && ready.some((a) => a.id === t.agent))?.agent;
        this.v.agent = used ?? ready[0]?.id ?? agents[0]?.id ?? '';
        this.defaults({});
      }
      this.note.textContent = ready.length ? '' : tr('No agent is ready on this machine. Install one there and sign in, see Settings → Machines.');
      this.set({});
    } catch (err) {
      this.loadedFor = null;
      this.note.textContent = err.message;
    }
  }

  set(patch) {
    const moved = patch.machine && patch.machine !== this.v.machine;
    Object.assign(this.v, patch);
    if (this.agent && !this.agent.modes.includes(this.v.mode)) this.v.mode = this.agent.modes.includes('auto') ? 'auto' : this.agent.modes[0];
    if (this.agent?.plan === false) this.v.plan = false;
    this.plan.hidden = this.agent?.plan === false;
    this.copy.classList.toggle('on', this.v.worktree);
    this.copy.setAttribute('aria-pressed', String(this.v.worktree));
    for (const el of [this.folder, this.model, this.mode, this.plan]) el.update();
    if (moved) this.loadAgents();
    this.renderRecent();
  }

  async start({ text, attachments }) {
    if (!this.v.cwd) throw new Error(tr('Choose a folder first.'));
    if (this.v.worktree && !(await askSetup({ machine: this.v.machine, cwd: this.v.cwd }))) throw NOT_NOW;
    const { thread } = await post('/api/threads', { ...this.v, text, attachments });
    const { machine, cwd, agent, model, effort, mode, plan } = this.v;
    localStorage.setItem(KEY, JSON.stringify({ machine, cwd: projectAt(machine, cwd), agent, model, effort, mode, plan }));
    this.composer.set('');
    this.composer.tray.clear();
    if (!this.dead) this.ctx.navigate(`#/t/${encodeURIComponent(thread)}`);
  }

  /** The projects used last, to switch with one tap. */
  renderRecent() {
    const others = projects().filter((p) => p.machine.status === 'online' && !(p.machine.id === this.v.machine && p.cwd === this.v.cwd)).slice(0, 5);
    clear(this.recent, others.length ? [h('span.faint', tr('Or in')), others.map((p) => h('button.chip.outline', { type: 'button', title: `${p.machine.label} · ${tildify(p.cwd)}`, onclick: () => this.set({ machine: p.machine.id, cwd: p.cwd }) }, folderName(p.cwd)))] : null);
  }
}
