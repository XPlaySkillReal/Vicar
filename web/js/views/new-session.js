// Start an agent yourself: machine, folder, agent and, if you like, a first
// task. The same start the orchestrator uses, without a turn of it.

import { h, clear } from '../dom.js';
import { get, post } from '../api.js';
import { dialog } from '../dialog.js';
import { state, allSessions } from '../store.js';
import { toastError } from '../toast.js';
import { tr } from '../i18n.js';

/** Folders to offer for a machine: open sessions first, then projects Vicar has seen, newest first. */
export function knownFolders(machineId, sessions, projects) {
  const open = sessions.filter((s) => s.machine.id === machineId && s.agent && !s.orchestrator).map((s) => s.cwd);
  const seen = projects.filter((p) => p.machineId === machineId).map((p) => p.cwd);
  return [...new Set([...open, ...seen])].filter(Boolean).slice(0, 50);
}

export function askNewSession({ navigate, machine: wanted, cwd = '' } = {}) {
  const machines = state.fleet.tree.filter((m) => m.status === 'online');
  if (!machines.length) return toastError(new Error(tr('No machine is connected.')));
  const cfg = state.settings.sessions ?? {};
  let projects = [];
  let kinds = [];
  const field = (label, el, hint) => h('div.field', h('label', { for: el.id }, label), el, hint ? h('span.hint', hint) : null);
  const machine = h('select.input#ns-machine', { onchange: () => load() }, machines.map((m) => h('option', { value: m.id, selected: m.id === wanted }, m.label)));
  const folders = h('datalist#ns-folders');
  const folder = h('input.input#ns-folder', { list: 'ns-folders', value: cwd, placeholder: '~/projects/shop', required: true, autocomplete: 'off', spellcheck: false });
  const kind = h('select.input#ns-kind', { onchange: () => models() });
  const model = h('input.input#ns-model', { list: 'ns-models', autocomplete: 'off' });
  const modelList = h('datalist#ns-models');
  const effort = h('select.input#ns-effort');
  const name = h('input.input#ns-name', { maxLength: 32, autocomplete: 'off', placeholder: tr('e.g. fix-login') });
  const prompt = h('textarea.input#ns-prompt', { rows: 4, placeholder: tr('What should it do? You can also tell it later.') });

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
    if (kinds.some((k) => k.kind === before)) kind.value = before;
    models();
  };
  get('/api/memory')
    .then((m) => {
      projects = m.projects ?? [];
      fill();
    })
    .catch(() => {});
  load();

  dialog(
    tr('New session'),
    [
      field(tr('Folder'), folder),
      h('div.ns-grid', field(tr('Machine'), machine), field(tr('Agent'), kind), field(tr('Model'), model), field(tr('Effort level'), effort)),
      field(tr('Task'), prompt),
      field(tr('Name'), name, tr('Optional. Without one the session is called by what it is about.')),
      folders,
      modelList,
    ],
    {
      submit: tr('Start'),
      onSubmit: async () => {
        const { session } = await post('/api/sessions', { machine: machine.value, cwd: folder.value.trim(), kind: kind.value, model: model.value.trim(), effort: effort.value, name: name.value.trim(), prompt: prompt.value });
        navigate(`#/s/${encodeURIComponent(session)}`);
      },
    },
  );
}
