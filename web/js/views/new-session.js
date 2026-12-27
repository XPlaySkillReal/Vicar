// Start an agent yourself, now or at a set time: machine, folder, agent and a
// task. The same start the orchestrator uses, without a turn of it.

import { h, clear } from '../dom.js';
import { get, post, put } from '../api.js';
import { ownZone } from '../clock.js';
import { dialog } from '../dialog.js';
import { state, allSessions } from '../store.js';
import { toastError } from '../toast.js';
import { locale, tr } from '../i18n.js';

/** Folders to offer for a machine: open sessions first, then projects Vicar has seen, newest first. */
export function knownFolders(machineId, sessions, projects) {
  const open = sessions.filter((s) => s.machine.id === machineId && s.agent && !s.orchestrator).map((s) => s.cwd);
  const seen = projects.filter((p) => p.machineId === machineId).map((p) => p.cwd);
  return [...new Set([...open, ...seen])].filter(Boolean).slice(0, 50);
}

/** The fields to start a session with, filled from `v`; `read()` gives what they say. */
export function sessionFields(v = {}) {
  const machines = state.fleet.tree.filter((m) => m.status === 'online');
  const cfg = state.settings.sessions ?? {};
  let projects = [];
  let kinds = [];
  let first = true; // the values given still have to be put in
  const field = (label, el, hint) => h('div.field', h('label', { for: el.id }, label), el, hint ? h('span.hint', hint) : null);
  const machine = h('select.input#ns-machine', { onchange: () => load() }, machines.map((m) => h('option', { value: m.id, selected: m.id === v.machine }, m.label)));
  const folders = h('datalist#ns-folders');
  const folder = h('input.input#ns-folder', { list: 'ns-folders', value: v.cwd ?? '', placeholder: '~/projects/shop', required: true, autocomplete: 'off', spellcheck: false });
  const kind = h('select.input#ns-kind', { onchange: () => models() });
  const model = h('input.input#ns-model', { list: 'ns-models', autocomplete: 'off' });
  const modelList = h('datalist#ns-models');
  const effort = h('select.input#ns-effort');
  const name = h('input.input#ns-name', { maxLength: 32, autocomplete: 'off', placeholder: tr('e.g. fix-login'), value: v.name ?? '' });
  const prompt = h('textarea.input#ns-prompt', { rows: 4, placeholder: v.time ? '' : tr('What should it do? You can also tell it later.') });

  prompt.value = v.prompt ?? '';

  const fill = () => clear(folders, knownFolders(machine.value, allSessions(), projects).map((f) => h('option', { value: f })));
  const models = () => {
    const k = kinds.find((x) => x.kind === kind.value);
    clear(modelList, (k?.suggest ?? []).map((m) => h('option', { value: m.id })));
    model.disabled = !k?.model;
    model.value = '';
    model.placeholder = cfg.models?.[kind.value] || tr('The agent’s default');
    const levels = k?.efforts ?? [];
    effort.disabled = !levels.length;
    clear(effort, [['', cfg.efforts?.[kind.value] || tr('Default level')], ...levels.map((e) => [e, e])].map(([v, text]) => h('option', { value: v }, text)));
  };
  const load = async () => {
    fill();
    const id = machine.value;
    const before = kind.value;
    clear(kind, h('option', { value: '' }, tr('Your default agent')));
    kinds = [];
    models();
    const info = await get(`/api/orchestrator/options?machine=${encodeURIComponent(id)}`).catch(() => null);
    if (id !== machine.value) return;
    kinds = info?.kinds ?? [];
    // A machine that cannot be asked (system ssh) shows them all.
    const known = kinds.filter((k) => k.installed || k.used);
    kind.append(...(known.length ? known : kinds).map((k) => h('option', { value: k.kind }, k.label)));
    const wanted = first ? v.kind : before;
    if (kinds.some((k) => k.kind === wanted)) kind.value = wanted;
    models();
    if (first) {
      model.value = v.model ?? '';
      effort.value = [...effort.options].some((o) => o.value === v.effort) ? v.effort : '';
    }
    first = false;
  };
  get('/api/memory')
    .then((m) => {
      projects = m.projects ?? [];
      fill();
    })
    .catch(() => {});
  load();

  return {
    body: [
      field(tr('Folder'), folder),
      h('div.ns-grid', field(tr('Machine'), machine), field(tr('Agent'), kind), field(tr('Model'), model), field(tr('Effort level'), effort)),
      field(tr('Task'), prompt),
      field(tr('Name'), name, tr('Optional. Without one the session is called by what it is about.')),
      folders,
      modelList,
    ],
    read: () => ({ machine: machine.value, cwd: folder.value.trim(), kind: kind.value, model: model.value.trim(), effort: effort.value, name: name.value.trim(), prompt: prompt.value }),
  };
}

const connected = () => state.fleet.tree.some((m) => m.status === 'online') || toastError(new Error(tr('No machine is connected.')));

/** The choice to give it a copy of the project (worktrees.js on the server). */
export function worktreeField() {
  const box = h('input', { type: 'checkbox' });
  return {
    body: h('div.field', h('label.switch', box, tr('Work in its own copy of the project')), h('span.hint', tr('A git worktree with a branch of its own, next to the project. Agents working at the same time do not get in each other’s way. Changes that are not committed are not in it, nor are ignored files like node_modules or .env.'))),
    read: () => box.checked,
  };
}

export function askNewSession({ navigate, machine, cwd } = {}) {
  if (connected() !== true) return;
  const form = sessionFields({ machine, cwd });
  const copy = worktreeField();
  dialog(tr('New session'), [form.body, copy.body], {
    submit: tr('Start'),
    onSubmit: async () => {
      const { session } = await post('/api/sessions', { ...form.read(), worktree: copy.read() });
      navigate(`#/s/${encodeURIComponent(session)}`);
    },
  });
}

/** Monday first; the numbers are those of Date.getDay(). */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
export const dayName = (d, weekday = 'short') => new Date(Date.UTC(2026, 1, 1 + d)).toLocaleDateString(locale(), { weekday, timeZone: 'UTC' });

/** A new scheduled task, or one to change. */
export function askSchedule(old = null) {
  if (connected() !== true) return;
  const v = old ?? { time: '08:00', days: [1, 2, 3, 4, 5], closeLast: true };
  const form = sessionFields(v);
  const time = h('input.input#ns-time', { type: 'time', required: true, value: v.time });
  const days = WEEK.map((d) => [d, h('input', { type: 'checkbox', checked: v.days.includes(d) })]);
  const closeLast = h('input', { type: 'checkbox', checked: v.closeLast });
  dialog(
    old ? tr('Change scheduled task') : tr('New scheduled task'),
    [
      h('div.ns-when', h('div.field', h('label', { for: 'ns-time' }, tr('Time')), time), h('fieldset.ns-days', h('legend', tr('Days')), days.map(([d, box]) => h('label', box, dayName(d))))),
      form.body,
      h('label.switch', closeLast, tr('Close the session of the last run when a new one starts')),
      h('p.hint', tr('Every run starts an agent and uses up your plan.')),
    ],
    {
      submit: tr('Save'),
      onSubmit: async () => {
        const body = { ...form.read(), time: time.value, days: days.filter(([, box]) => box.checked).map(([d]) => d), closeLast: closeLast.checked, zone: ownZone() };
        await (old ? put(`/api/schedules/${old.id}`, body) : post('/api/schedules', body));
      },
    },
  );
}
