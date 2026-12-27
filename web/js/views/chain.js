// "When this agent is done, let that one go on": a plan of the kind the
// orchestrator makes with `vicar plan --done`, as a form. A step can follow
// another planned step, which makes a chain.

import { h } from '../dom.js';
import { post } from '../api.js';
import { dialog } from '../dialog.js';
import { state, allSessions, sessionTitle } from '../store.js';
import { toast, toastError } from '../toast.js';
import { sessionFields, worktreeField } from './new-session.js';
import { tr } from '../i18n.js';

/** `session`: the one to wait for, chosen already. */
export function askChain({ session = null } = {}) {
  const agents = allSessions().filter((s) => s.agent && !s.orchestrator);
  // One that rests has nothing to finish; the step would start at once.
  const busy = agents.filter((s) => s.status === 'working' || s.status === 'blocked');
  const steps = state.plans.filter((p) => (p.command === 'start' || p.command === 'send') && !p.every);
  if (!busy.length && !steps.length) return toastError(new Error(tr('No agent is working right now.')));
  const name = (s) => `${sessionTitle(s)} · ${s.machine.label}`;
  const wait = h(
    'select.input#ch-wait',
    busy.map((s) => h('option', { value: `done ${s.id}`, selected: s.id === session }, name(s))),
    steps.map((p) => h('option', { value: `after ${p.id}` }, tr('Planned: {what}', { what: p.what.slice(0, 60) }))),
  );
  const form = sessionFields({ cwd: agents.find((s) => s.id === (session ?? busy[0]?.id))?.cwd });
  const copy = worktreeField();
  const fresh = h('div', form.body, copy.body);
  const text = h('textarea.input#ch-text', { rows: 4 });
  const old = h('div.field', { hidden: true }, h('label', { for: 'ch-text' }, tr('Task')), text);
  const who = h('select.input#ch-who', { onchange: () => pick() }, h('option', { value: '' }, tr('A new session')), agents.map((s) => h('option', { value: s.id }, name(s))));
  const folder = fresh.querySelector('#ns-folder');
  const pick = () => {
    fresh.hidden = Boolean(who.value);
    folder.required = !who.value; // a hidden field must not hold up the form
    old.hidden = !who.value;
  };
  dialog(
    tr('When an agent is done'),
    [h('div.ns-grid', h('div.field', h('label', { for: 'ch-wait' }, tr('Wait for')), wait), h('div.field', h('label', { for: 'ch-who' }, tr('Then goes on')), who)), fresh, old, h('p.hint', tr('It starts when that agent’s turn ends, whatever came of it.'))],
    {
      submit: tr('Plan it'),
      onSubmit: async () => {
        const [key, id] = [wait.value.slice(0, wait.value.indexOf(' ')), wait.value.slice(wait.value.indexOf(' ') + 1)];
        await post('/api/plans', { [key]: id, ...(who.value ? { session: who.value, prompt: text.value } : { ...form.read(), worktree: copy.read() }) });
        toast(tr('Planned.'), { timeout: 3000 });
      },
    },
  );
}
