// What happens without you: tasks at a set time (schedules.js on the server),
// and what waits for something, a moment or an agent to be done (plans.js).

import { h, clear, icon, clockTime, duration } from '../dom.js';
import { agenda, chains, scheduleTimes, steady } from '../agenda.js';
import { del, post, put } from '../api.js';
import { ownZone } from '../clock.js';
import { dialog } from '../dialog.js';
import { planWhen } from '../plans.js';
import { STATE_LABEL, agentName, agentsOf, allThreads, findThread, folderName, on, state, threadState, threadTitle, tildify } from '../store.js';
import { toast, toastError } from '../toast.js';
import { projects } from './folder-picker.js';
import { effortLabel } from './pickers.js';
import { agentBadge, page, topbar } from './parts.js';
import { getLanguage, locale, tr } from '../i18n.js';

const WHAT = { start_thread: 'Start an agent', send_message: 'Send a task', say: 'Reminder', wake: 'Vicar takes a look', run_command: 'Run a command', delete_thread: 'Delete a thread', interrupt_thread: 'Stop an agent' };
const WHAT_ICON = { start_thread: 'plus', send_message: 'send', say: 'info', wake: 'overview', run_command: 'terminal', delete_thread: 'trash', interrupt_thread: 'stop' };
const STATES = { started: 'Started', skipped: 'Skipped', failed: 'Failed' };
/** Monday first; the numbers are those of Date.getDay(). */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
export const dayName = (d, weekday = 'short') => new Date(Date.UTC(2026, 1, 1 + d)).toLocaleDateString(locale(), { weekday, timeZone: 'UTC' });
const time = (ms) => new Date(ms).toLocaleString(getLanguage(), { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });

const RUN_ICON = { started: 'check', skipped: 'more', failed: 'close' };
const MAX_CHIPS = 5; // on one day of the week strip
const DAY = 86_400_000;

const planEvery = (p) => p.every && planWhen({ every: p.every }, { time, day: dayName });
const scheduleTitle = (s) => s.name || s.prompt.trim().split('\n')[0];
/** "in 3 h", from a day on "Tue 08:00". */
const nextText = (at) => (at - Date.now() < 60_000 ? tr('now') : at - Date.now() < DAY ? tr('in {time}', { time: duration(at - Date.now()) }) : time(at));

/** Go to the card of a run in the week; a later step of a chain is on the card of the first. */
function showCard(id) {
  const chain = chains(state.plans).find((c) => c.some((p) => p.id === id));
  const card = document.getElementById(`auto-${chain?.[0].id ?? id}`);
  card?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  card?.focus({ preventScroll: true });
}

/** To begin with, when there is none yet. */
const examples = () => [
  { icon: 'check', name: tr('Nightly tests'), time: '03:00', days: [1, 2, 3, 4, 5], prompt: tr('Run all tests. If one fails, find the cause and tell me what you would change. Do not change anything yet.') },
  { icon: 'shield', name: tr('Check dependencies'), time: '08:00', days: [1], prompt: tr('Look for outdated and vulnerable dependencies. List what is safe to update and what needs changes. Do not update anything yet.') },
  { icon: 'file', name: tr('Weekly summary'), time: '16:00', days: [5], prompt: tr('Summarize what changed in this project in the last seven days, and what is still unfinished.') },
];

export class AutomationsView {
  constructor(ctx) {
    this.ctx = ctx;
    this.body = h('div');
    this.el = page(topbar(ctx, tr('Automations')), this.body);
    this.off = on(['schedules', 'plans', 'fleet'], () => this.render());
    this.timer = setInterval(() => this.render(), 30_000); // "in 3 min"
    this.render();
  }

  destroy() {
    this.off();
    clearInterval(this.timer);
  }

  render() {
    const { schedules, plans } = state;
    // Drawn anew while you may be on one of its buttons: that one keeps the focus.
    const focus = this.body.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    clear(
      this.body,
      this.week(),
      h(
        'section',
        h('div.section-head', h('h2.grow', tr('Scheduled tasks')), h('button.btn.small', { type: 'button', dataset: { key: 'new' }, onclick: () => askSchedule() }, icon('plus'), tr('New'))),
        schedules.length ? h('div.auto-cards', schedules.map((s) => this.schedule(s))) : [h('p.empty-note', tr('An agent gets a task at a set time, for example every morning: run the tests and report.')), this.examples()],
        h('details.auto-rules', h('summary', tr('When a run is skipped')), h('p', tr('A scheduled task runs at most once a day. It is skipped while its last run still works or waits for you, when the usage limit is nearly used up, or when Vicar was off at the time. Three failures in a row pause it.'))),
      ),
      h(
        'section',
        h('div.section-head', h('h2.grow', tr('Planned')), h('button.btn.small', { type: 'button', dataset: { key: 'chain' }, onclick: () => askChain() }, icon('plus'), tr('When an agent is done…'))),
        plans.length ? h('div.auto-cards', chains(plans).map((c) => this.chain(c))) : h('p.empty-note', tr('Tell Vicar what should happen later: at a time, again and again, when a server is reachable again, or when an agent is done.')),
      ),
    );
    if (focus) this.body.querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }

  examples() {
    return h('div.auto-examples', examples().map(({ icon: name, ...x }, i) => h('button.auto-example', { type: 'button', dataset: { key: `example ${i}` }, onclick: () => askSchedule(null, x) }, icon(name), h('strong', x.name), h('span.faint', `${daysText(x.days)}, ${x.time}`))));
  }

  /** The coming seven days, with what runs on each. */
  week() {
    const days = agenda(state.schedules, state.plans);
    const often = state.plans.filter(steady);
    if (!often.length && !days.some((d) => d.items.length)) return null;
    const label = (d, i) => (i === 0 ? tr('Today') : i === 1 ? tr('Tomorrow') : new Date(d.start).toLocaleDateString(locale(), { weekday: 'long' }));
    return h(
      'section',
      h('h2', tr('The next 7 days')),
      h(
        'ol.week',
        days.map((d, i) =>
          h(
            `li.week-day${i ? '' : '.today'}${d.items.length ? '' : '.none'}`,
            h('div.week-head', h('strong', label(d, i)), h('span', new Date(d.start).toLocaleDateString(locale(), { day: 'numeric', month: 'short' }))),
            h('div.week-items', d.items.slice(0, MAX_CHIPS).map((x) => this.chip(x, i)), d.items.length > MAX_CHIPS ? h('span.week-more', tr('{n} more', { n: d.items.length - MAX_CHIPS })) : null, d.items.length ? null : h('span.week-more', tr('Nothing planned'))),
          ),
        ),
      ),
      often.length ? h('div.week-often', often.map((p) => h('button.week-chip.plan', { type: 'button', dataset: { key: `often ${p.id}` }, onclick: () => showCard(p.id) }, icon('refresh'), h('b', planEvery(p)), h('span', p.what)))) : null,
    );
  }

  chip({ at, id, schedule, plan }, day) {
    const title = schedule ? scheduleTitle(schedule) : plan.what;
    const clock = new Date(at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
    return h(`button.week-chip${schedule ? '' : '.plan'}`, { type: 'button', title, dataset: { key: `chip ${day} ${id}` }, onclick: () => showCard(id) }, h('b', clock), h('span', title));
  }

  schedule(s) {
    const act = (fn) => async (ev) => {
      const el = ev.currentTarget;
      el.disabled = true;
      await fn().catch(toastError);
      el.disabled = false;
    };
    const key = (name) => ({ key: `${name} ${s.id}` });
    const next = scheduleTimes(s)[0];
    const last = s.last?.session && findThread(s.last.session);
    const now = last && s.last.state === 'started' && ['working', 'waiting', 'blocked'].includes(threadState(last)) ? threadState(last) : null;
    const [tone, status] = s.running
      ? ['working', tr('Starting…')]
      : now
        ? [now === 'working' ? 'working' : 'blocked', tr(now === 'working' ? STATE_LABEL.working : STATE_LABEL.waiting)]
        : !s.enabled
          ? s.fails >= 3
            ? ['failed', tr('Paused after three failures')]
            : ['', tr('paused')]
          : ['', next ? tr('Next run {time}', { time: nextText(next) }) : ''];
    const title = scheduleTitle(s);
    return h(
      `article.card.auto-card${s.enabled ? '' : '.paused'}`,
      { id: `auto-${s.id}`, tabIndex: -1, 'aria-label': title },
      h(
        'div.auto-top',
        h('input.toggle', { type: 'checkbox', role: 'switch', checked: s.enabled, 'aria-label': `${tr('On')}: ${title}`, dataset: key('on'), onchange: act(() => put(`/api/schedules/${s.id}`, { enabled: !s.enabled })) }),
        h('strong.auto-title', { title }, title),
        status ? h('span.auto-status', { class: tone }, tone ? h('i.dot') : null, status) : null,
      ),
      h('div.auto-when', h('b', s.time), h('span.week-dots', { role: 'img', 'aria-label': daysText(s.days) }, WEEK.map((d) => h('span', { class: s.days.includes(d) ? 'on' : '' }, dayName(d, 'narrow'))))),
      s.name ? h('p.auto-what', s.prompt) : null,
      h(
        'div.auto-meta',
        h('span', s.kind ? [agentBadge(s.kind), agentName(s.kind)] : tr('Your default agent')),
        h('span', { title: tildify(s.cwd) }, icon('folder'), folderName(s.cwd)),
        h('span', icon('server'), state.fleet.tree.find((m) => m.id === s.machine)?.label ?? s.machine),
      ),
      this.runs(s),
      h(
        'div.auto-acts',
        h('button.btn.small', { type: 'button', disabled: s.running, dataset: key('run'), onclick: act(() => post(`/api/schedules/${s.id}/run`)) }, tr('Run now')),
        last ? h('button.btn.small.ghost', { type: 'button', dataset: key('last'), onclick: () => this.ctx.navigate(`#/t/${encodeURIComponent(last.id)}`) }, tr('Open last run')) : null,
        h('span.grow'),
        h('button.icon-btn', { type: 'button', title: tr('Edit'), 'aria-label': tr('Edit'), dataset: key('edit'), onclick: () => askSchedule(s) }, icon('edit')),
        h('button.icon-btn', { type: 'button', title: tr('Delete'), 'aria-label': tr('Delete'), dataset: key('delete'), onclick: () => dialog(tr('Delete this scheduled task?'), h('p', s.prompt.slice(0, 200)), { submit: tr('Delete'), danger: true, onSubmit: () => del(`/api/schedules/${s.id}`) }) }, icon('trash')),
      ),
    );
  }

  /** How the last runs went, the newest on the right, and the last one in words. */
  runs(s) {
    if (!s.last) return h('div.auto-runs', h('span.faint', tr('Has not run yet')));
    const say = (r) => [tr(STATES[r.state]), clockTime(r.at), r.text].filter(Boolean).join(' · ');
    const list = s.runs?.length ? s.runs : [s.last];
    return h(
      'div.auto-runs',
      h('ol.run-track', { 'aria-label': tr('Last runs') }, list.map((r) => h('li', { class: r.state, title: say(r) }, icon(RUN_ICON[r.state]), h('span.sr-only', say(r))))),
      h('div.auto-last', { class: s.last.state }, tr('Last: {state}, {when}', { state: tr(STATES[s.last.state]), when: clockTime(s.last.at) }), s.last.text ? h('div', s.last.text) : null),
    );
  }

  /** What a plan waits for, and then what happens, one step after the other. */
  chain(plans) {
    const [first] = plans;
    const when = planWhen(first, { time, day: dayName });
    const start = first.done && findThread(first.done.id);
    return h(
      'article.card.auto-card',
      { id: `auto-${first.id}`, tabIndex: -1, 'aria-label': first.what },
      h(
        'ol.flow',
        h('li.flow-when', h('span.flow-icon', icon(first.done ? 'branch' : first.online || first.offline || first.reach ? 'server' : first.every ? 'refresh' : 'clock')), h('div.grow', h('strong', when)), start ? h('button.btn.small.ghost', { type: 'button', dataset: { key: `wait ${first.id}` }, onclick: () => this.ctx.navigate(`#/t/${encodeURIComponent(start.id)}`) }, tr('Open thread')) : null),
        plans.map((p) => {
          const who = p.who && (findThread(p.who) ? threadTitle(findThread(p.who)) : p.who);
          const before = p.after && plans.length > 2 ? tr('after “{name}”', { name: p.after.label }) : null;
          return h(
            'li',
            h('span.flow-icon', icon(WHAT_ICON[p.command] ?? 'send')),
            h('div.grow', h('div.faint', [tr(WHAT[p.command] ?? p.command), who, before].filter(Boolean).join(' · ')), h('div.auto-what', { title: p.what }, p.what), p.last?.text ? h('div.faint', p.last.text) : null),
            h('button.icon-btn', { type: 'button', title: tr('Cancel this plan'), 'aria-label': `${tr('Cancel this plan')}: ${p.what}`, dataset: { key: `cancel ${p.id}` }, onclick: () => del(`/api/plans/${p.id}`).catch(toastError) }, icon('close')),
          );
        }),
      ),
    );
  }
}

const daysText = (days) => (days.length === 7 ? tr('every day') : WEEK.filter((d) => days.includes(d)).map((d) => dayName(d)).join(', '));

/** What is planned, each with a way to take it off. */
export function planRows() {
  return state.plans.map((p) => {
    const who = p.who && (findThread(p.who) ? threadTitle(findThread(p.who)) : p.who);
    return h(
      'div.auto-row',
      h('div.grow', h('div', h('strong', planWhen(p, { time, day: dayName }))), h('div.auto-what', { title: p.what }, p.what), h('div.faint', [tr(WHAT[p.command] ?? p.command), who, p.last?.text].filter(Boolean).join(' · '))),
      h('button.icon-btn', { type: 'button', title: tr('Cancel this plan'), 'aria-label': tr('Cancel this plan'), onclick: () => del(`/api/plans/${p.id}`).catch(toastError) }, icon('close')),
    );
  });
}

// --- the forms ----------------------------------------------------------------------

const field = (label, el, hint) => h('div.field', h('label', { for: el.id }, label), el, hint ? h('span.hint', hint) : null);
const connected = () => state.fleet.tree.some((m) => m.status === 'online') || toastError(new Error(tr('No machine is connected.')));

/** The fields to start an agent with, filled from `v`; `read()` gives what they say. */
function startFields(v = {}) {
  let agents = [];
  let first = true; // the values given still have to be put in
  const machines = state.fleet.tree.filter((m) => m.status === 'online');
  const machine = h('select.input#st-machine', { onchange: () => load() }, machines.map((m) => h('option', { value: m.id, selected: m.id === v.machine }, m.label)));
  const folders = h('datalist#st-folders');
  const folder = h('input.input#st-folder', { list: 'st-folders', value: v.cwd ?? '', placeholder: '~/projects/shop', required: true, autocomplete: 'off', spellcheck: false });
  const agent = h('select.input#st-agent', { onchange: () => models() });
  const model = h('select.input#st-model', { onchange: () => efforts() });
  const effort = h('select.input#st-effort');
  const name = h('input.input#st-name', { maxLength: 80, autocomplete: 'off', placeholder: tr('e.g. Nightly tests'), value: v.name ?? '' });
  const prompt = h('textarea.input#st-prompt', { rows: 4, required: true });
  prompt.value = v.prompt ?? '';
  const options = (el, list, value) => {
    clear(el, list.map(([id, text]) => h('option', { value: id }, text)));
    el.value = list.some(([id]) => id === value) ? value : list[0]?.[0] ?? '';
  };
  const efforts = (value = '') => {
    const m = agents.find((a) => a.id === agent.value)?.models.find((x) => x.id === model.value);
    options(effort, [['', tr('Default')], ...(m?.efforts ?? []).map((e) => [e, effortLabel(e)])], value);
    effort.disabled = !m?.efforts?.length;
  };
  const models = (value = '', level = '') => {
    const list = agents.find((a) => a.id === agent.value)?.models ?? [];
    options(model, [...(list.some((m) => m.id === '') ? [] : [['', tr('The agent’s default')]]), ...list.map((m) => [m.id, m.label]), ...(value && !list.some((m) => m.id === value) ? [[value, value]] : [])], value);
    efforts(level);
  };
  const load = async () => {
    const id = machine.value;
    clear(folders, projects().filter((p) => p.machine.id === id).map((p) => h('option', { value: p.cwd })));
    options(agent, [['', tr('Your default agent')]], '');
    models();
    agents = await agentsOf(id).catch(() => []);
    if (id !== machine.value) return;
    options(agent, [['', tr('Your default agent')], ...agents.filter((a) => a.installed).map((a) => [a.id, a.label])], first ? (v.kind ?? '') : '');
    models(first ? v.model : '', first ? v.effort : '');
    first = false;
  };
  load();
  return {
    folder,
    prompt,
    body: [field(tr('Task'), prompt), field(tr('Folder'), folder), h('div.grid2', field(tr('Machine'), machine), field(tr('Agent'), agent), field(tr('Model'), model), field(tr('Effort'), effort)), field(tr('Title'), name, tr('Optional. Without one the thread is called by what it is about.')), folders],
    read: () => ({ machine: machine.value, cwd: folder.value.trim(), kind: agent.value, model: model.value, effort: effort.value, name: name.value.trim(), prompt: prompt.value }),
  };
}

/** A new scheduled task, filled with what `draft` has, or one to change. */
export function askSchedule(old = null, draft = {}) {
  if (connected() !== true) return;
  const v = old ?? { time: '08:00', days: [1, 2, 3, 4, 5], closeLast: true, cwd: projects()[0]?.cwd, ...draft };
  const form = startFields(v);
  const at = h('input.input#st-time', { type: 'time', required: true, value: v.time });
  const days = WEEK.map((d) => [d, h('input', { type: 'checkbox', checked: v.days.includes(d) })]);
  const closeLast = h('input', { type: 'checkbox', checked: v.closeLast });
  dialog(
    old ? tr('Change scheduled task') : tr('New scheduled task'),
    [h('div.st-when', field(tr('Time'), at), h('fieldset.st-days', h('legend', tr('Days')), days.map(([d, box]) => h('label', box, h('span', dayName(d)))))), form.body, h('label.switch', closeLast, tr('Delete the thread of the last run when a new one starts')), h('p.hint', tr('Every run starts an agent and uses up your plan.'))],
    {
      onSubmit: async () => {
        const body = { ...form.read(), time: at.value, days: days.filter(([, box]) => box.checked).map(([d]) => d), closeLast: closeLast.checked, zone: ownZone() };
        await (old ? put(`/api/schedules/${old.id}`, body) : post('/api/schedules', body));
      },
    },
  );
}

/** "When this agent is done, let that one go on." `thread`: the one to wait for, chosen already. */
export function askChain({ thread = null } = {}) {
  const threads = allThreads();
  // One that rests has nothing to finish; the step would start at once.
  const busy = threads.filter((t) => t.status !== 'idle');
  const steps = state.plans.filter((p) => ['start_thread', 'send_message'].includes(p.command) && !p.every);
  if (!busy.length && !steps.length) return toastError(new Error(tr('No agent is working right now.')));
  const name = (t) => `${threadTitle(t)} · ${t.machine.label}`;
  const wait = h('select.input#ch-wait', busy.map((t) => h('option', { value: `done ${t.id}`, selected: t.id === thread }, name(t))), steps.map((p) => h('option', { value: `after ${p.id}` }, tr('Planned: {what}', { what: p.what.slice(0, 60) }))));
  const from = threads.find((t) => t.id === (thread ?? busy[0]?.id));
  const form = startFields({ cwd: from?.cwd, machine: from?.machine.id });
  const copy = h('input', { type: 'checkbox' });
  const fresh = h('div', form.body, h('label.switch', copy, tr('Work in its own copy of the project')));
  const text = h('textarea.input#ch-text', { rows: 4 });
  const old = h('div', { hidden: true }, field(tr('Task'), text));
  const who = h('select.input#ch-who', { onchange: () => pick() }, h('option', { value: '' }, tr('A new thread')), threads.map((t) => h('option', { value: t.id }, name(t))));
  const pick = () => {
    fresh.hidden = Boolean(who.value);
    form.folder.required = form.prompt.required = !who.value; // a hidden field must not hold up the form
    text.required = Boolean(who.value);
    old.hidden = !who.value;
  };
  dialog(tr('When an agent is done'), [h('div.grid2', field(tr('Wait for'), wait), field(tr('Then goes on'), who)), fresh, old, h('p.hint', tr('It starts when that agent’s turn ends, whatever came of it.'))], {
    submit: tr('Plan it'),
    onSubmit: async () => {
      const cut = wait.value.indexOf(' ');
      const { kind, name: title, ...rest } = form.read();
      await post('/api/plans', { [wait.value.slice(0, cut)]: wait.value.slice(cut + 1), ...(who.value ? { thread: who.value, prompt: text.value } : { ...rest, agent: kind, title, worktree: copy.checked }) });
      toast(tr('Planned.'), { timeout: 3000 });
    },
  });
}
