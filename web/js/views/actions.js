// Commands a project offers in its .vicar.json (fleet/actions.js on the
// server): run one in a thread, and what a new copy needs before its agent
// starts. They come from the repository, so you see and allow each one first.

import { h, clear, icon } from '../dom.js';
import { get, post } from '../api.js';
import { dialog } from '../dialog.js';
import { findThread } from '../store.js';
import { toastError } from '../toast.js';
import { tr } from '../i18n.js';

const known = new Map(); // "machine cwd" -> actions, for the quick switcher
const key = (p) => `${p.machine} ${p.cwd}`;
const placeOf = (t) => ({ machine: t.machine.id, cwd: t.cwd });

export async function loadActions(place) {
  const { actions } = await get(`/api/actions?${new URLSearchParams(place)}`);
  known.set(key(place), actions);
  return actions;
}

/** What is known of a thread's project without asking. */
export const knownActions = (t) => known.get(key(placeOf(t))) ?? [];

const commandEl = (a) => h('pre.out.cmd', a.command);

async function allow(place, list) {
  const { actions } = await post('/api/actions/allow', { ...place, commands: list.map((a) => a.command) });
  known.set(key(place), actions);
}

/** Run one in a thread; the first time you are shown what it is. */
export function runAction(id, action) {
  const t = findThread(id);
  if (!t) return;
  const start = () => post(`/api/threads/${encodeURIComponent(id)}/run`, { name: action.name, command: action.command });
  if (action.allowed) return void start().catch(toastError);
  dialog(tr('Allow this command of the project?'), [h('p', tr('It comes from the project’s file .vicar.json and runs with your rights on {machine}. You are asked again when it changes.', { machine: t.machine.label })), commandEl(action)], {
    submit: tr('Allow and run'),
    onSubmit: async () => {
      await allow(placeOf(t), [action]);
      await start();
    },
  });
}

/** All commands of a thread's project. */
export function askActions(id) {
  const t = findThread(id);
  if (!t) return;
  const list = h('div.act-list', h('p.faint', tr('Loading…')));
  const said = h('div');
  showLanding(said, placeOf(t));
  const close = dialog(tr('Project commands'), [list, said], { submit: null, cancel: tr('Close'), onSubmit: () => {} });
  loadActions(placeOf(t)).then(
    (actions) =>
      clear(
        list,
        actions.length
          ? actions.map((a) =>
              h(
                'div.act-row',
                h('div.grow', h('strong', a.name), a.onCopy ? h('span.faint', ` · ${tr('runs in every new copy')}`) : null, commandEl(a)),
                h('button.btn.small', { type: 'button', onclick: () => (close(), runAction(id, a)) }, icon('terminal'), tr('Run')),
              ),
            )
          : h('div', h('p', tr('This project has none yet. Put a file .vicar.json at its top, for example:')), h('pre.out', EXAMPLE)),
      ),
    (err) => clear(list, h('p.close-warn', err.message)),
  );
}

/** What you decided about bringing in work of this project, and a way to take it back. */
async function showLanding(el, place) {
  const { said } = await get(`/api/actions/landing?${new URLSearchParams(place)}`).catch(() => ({}));
  if (!said) return clear(el);
  const forget = h('button.btn.small', { type: 'button', onclick: () => ((forget.disabled = true), post('/api/actions/landing/forget', place).catch(toastError).then(() => showLanding(el, place))) }, tr('Forget these answers'));
  const always = { merge: tr('Merge by itself'), push: tr('Merge and push by itself'), deploy: tr('Merge, push and deploy by itself') }[said.always];
  clear(
    el,
    h('p', h('strong', tr('What you decided for this project'))),
    always ? h('p', `${tr('Checked work:')} ${always}`) : null,
    said.never ? h('p', tr('This project is not deployed')) : null,
    said.deploy ? h('p', tr('Deploy with: {command}', { command: said.deploy })) : null,
    said.health ? h('p', tr('Check with: {check}', { check: said.health })) : null,
    forget,
  );
}

const EXAMPLE = `{ "actions": [
  { "name": "Setup", "command": "npm ci", "onCopy": true },
  { "name": "Tests", "command": "npm test", "check": true },
  { "name": "Dev", "command": "npm run dev", "url": "http://localhost:5173" }
] }`;

/**
 * Before a thread in a copy of its own starts: the setup you have not allowed
 * yet. Resolves false when you would rather not start at all.
 */
export async function askSetup(place) {
  const wanted = await loadActions(place).then(
    (l) => l.filter((a) => a.onCopy),
    () => [], // it starts without; the project's own commands are no reason to fail
  );
  if (wanted.every((a) => a.allowed)) return true;
  return new Promise((resolve) => {
    let go = false;
    const close = dialog(
      tr('Set up the copy first?'),
      [
        h('p', tr('The project wants to run this in every new copy, before the agent starts. It comes from its file .vicar.json and runs with your rights. You are asked again when it changes.')),
        wanted.map(commandEl),
        h('p', h('button.link', { type: 'button', onclick: () => ((go = true), close()) }, tr('Start without it'))),
      ],
      {
        submit: tr('Allow and start'),
        onSubmit: async () => {
          await allow(place, wanted);
          go = true;
        },
        onClose: () => resolve(go),
      },
    );
  });
}
