// The result of a wish: how far it is, what the check found, and the buttons
// that bring it into the project. The same card with the orchestrator and in
// the thread, on wide and narrow screens.

import { h, icon } from '../dom.js';
import { post } from '../api.js';
import { headline } from '../headline.js';
import { menuItem, menuLine, popover } from '../menu.js';
import { canLand, gateFacts, landFacts, openPoints, pointWords } from '../results.js';
import { projectName, threadTitle } from '../store.js';
import { toastError } from '../toast.js';
import { tr } from '../i18n.js';

const STATES = { working: ['blue', 'at work'], needs_you: ['amber', 'needs you'], ready: ['blue', 'ready'], landed: ['', 'in the project'] };
const LANDS = { merge: 'Merge', push: 'Push', deploy: 'Deploy' };
const NOW = { commit: 'Notes what changed', checks: 'Runs the project’s checks', look: 'Looks at the changes', merge: 'Merges it', push: 'Pushes it', deploy: 'Deploys it' };

const opened = new Set(); // outputs you unfolded; survives redraws

const act = (task, route, body) => post(`/api/threads/${encodeURIComponent(task.sessionId)}/${route}`, body).catch(toastError);

/** What Vicar does with a result right now, in words; null when it is the agent's turn or yours. */
export const stepNow = ({ gate, land }) => (land?.step ? tr(NOW[land.step]) : gate?.step ? tr(NOW[gate.step]) : null);

/** Work → Checks → Look → Landed: [{ label, state: 'done' | 'now' | 'bad' | 'skipped' | 'next', title }]. */
export function stages(task, state) {
  const { gate, land } = task;
  const found = Boolean(gate?.at);
  const failed = gate?.checks?.some((c) => !c.ok) || gate?.problems?.length > 0;
  const now = gate?.step;
  const works = !found && !now;
  const plain = found && !gate.files && !gate.unchecked; // nothing changed: nothing to check or to land
  const check = now === 'checks' ? 'now' : now === 'look' ? 'done' : !found ? 'next' : failed ? 'bad' : gate.checks?.length ? 'done' : 'skipped';
  const look = now === 'look' ? 'now' : !found ? 'next' : Array.isArray(gate.look) ? 'bad' : gate.look === 'clean' ? 'done' : 'skipped';
  const into = land?.step ? 'now' : land?.error || land?.ask ? 'bad' : land?.merged ? 'done' : 'next';
  return [
    { label: tr('Work'), state: works || now === 'commit' ? (state === 'needs_you' ? 'bad' : 'now') : 'done' },
    ...(plain ? [] : [{ label: tr('Checks'), state: check }, { label: tr('Look'), state: look }, ...(found && !gate.own ? [] : [{ label: land?.deployed ? tr('Deployed') : land?.pushed ? tr('Pushed') : tr('Merged'), state: into }])]),
  ];
}

const SAID = { done: 'done', now: 'now', bad: 'open', skipped: 'left out', next: 'to come' };

export function stepper(task, state) {
  return h(
    'ol.stepper',
    { 'aria-label': tr('How far it is') },
    stages(task, state).map((s) =>
      h(`li.step-${s.state}`, { title: `${s.label}: ${tr(SAID[s.state])}`, ...(s.state === 'now' ? { 'aria-current': 'step' } : {}) }, h('span.step-mark', { 'aria-hidden': 'true' }, s.state === 'done' ? icon('check') : s.state === 'bad' ? '!' : s.state === 'skipped' ? '–' : ''), h('span.step-name', s.label)),
    ),
  );
}

/** `open(id)` goes to the thread; without it the card is in there already. */
export function resultCard({ task, thread, state }, { open = null } = {}) {
  const { gate, land } = task;
  const over = state === 'landed' && !land.step;
  const [tone, word] = STATES[state];
  const said = headline(task.result ?? '');
  const dismiss = tr('Take it off the list');
  return h(
    `section.card.result-card${over ? '.over' : ''}`,
    { 'aria-label': threadTitle(thread), dataset: { task: task.id } },
    h(
      'div.card-head',
      h(`span.tag${tone ? `.${tone}` : ''}`, tr(word)),
      open ? h('button.link.result-title', { type: 'button', onclick: () => open(task.sessionId) }, threadTitle(thread)) : h('strong.result-title', tr('Result')),
      open ? h('span.faint.result-place', projectName(thread)) : null,
      h('span.grow'),
      land?.step ? null : menuButton(task, gate),
      open && !land?.step ? h('button.icon-btn', { type: 'button', title: dismiss, 'aria-label': dismiss, onclick: () => post(`/api/tasks/${task.id}/dismiss`).catch(toastError) }, icon('close')) : null,
    ),
    over ? null : stepper(task, state),
    said && open ? h('p.result-said', said) : null,
    stepNow(task) ? h('p.result-now', h('span.spin'), stepNow(task)) : null,
    facts(gate, land),
    openPoints(gate).map((p) => point(task, p)),
    land?.step ? null : [allowBox(task), landBox(task), buttons(task, state)],
  );
}

function facts(gate, land) {
  const list = [gate?.files ? h('span', tr('files changed: {n}', { n: gate.files }), ' ', h('span.add', `+${gate.add ?? 0}`), ' ', h('span.del', `−${gate.del ?? 0}`)) : null, ...(land?.merged ? landFacts(land) : gateFacts(gate)).map((t) => h('span', t))].filter(Boolean);
  return list.length ? h('p.result-facts', list) : null;
}

function point(task, p) {
  return p.kind === 'check' ? output(`${task.id} ${p.text}`, pointWords(p), p.tail) : h('p.result-point', icon('alert'), h('span', p.text));
}

const output = (key, title, text) =>
  h('details.result-out', { open: opened.has(key), ontoggle: (ev) => (ev.target.open ? opened.add(key) : opened.delete(key)) }, h('summary', icon('alert'), h('span.grow', title), icon('chevron')), h('pre.out', text));

/** Commands of the project, run only once you saw and allowed them. */
function allowBox(task) {
  const { ask } = task.gate ?? {};
  if (!ask) return null;
  return h(
    'div.result-ask',
    h('div.ask-title', ask.suggested ? tr('May Vicar check work in this project with these commands?') : tr('The project wants its work checked with these commands. Allow them?')),
    h('pre.out.cmd', ask.commands.join('\n')),
    h('div.card-acts', h('button.btn', { type: 'button', onclick: () => act(task, 'checks', { commands: ask.commands }) }, tr('Allow and run')), h('button.btn.ghost', { type: 'button', onclick: () => act(task, 'checks', { commands: null }) }, tr('Never for this project'))),
  );
}

/** Where the landing stopped, and what you can say yes to. */
function landBox(task) {
  const { land } = task;
  if (land?.error) return land.error.includes('\n') ? output(`${task.id} land`, headline(land.error), land.error) : h('p.result-point', icon('alert'), h('span', land.error));
  if (!land?.ask) return null;
  const { ask, to } = land;
  if (ask.kind === 'push') {
    return h(
      'div.result-ask',
      h('div.ask-title', ask.commits.length ? tr('These commits are not from this work, and would go out with it:') : tr('The push would set off a deployment:')),
      h('pre.out', [...ask.commits, ...(ask.deploys.length ? [tr('Sets off: {files}', { files: ask.deploys.join(', ') })] : [])].join('\n')),
      h('div.card-acts', h('button.btn.primary', { type: 'button', onclick: () => act(task, 'land', { to, commits: ask.head }) }, tr('Push all of it'))),
    );
  }
  const field = h('input.input.cmd', { type: 'text', value: ask.suggested ?? '', placeholder: 'npm run deploy', 'aria-label': tr('Command'), spellcheck: false });
  const yes = (command) => command.trim() && act(task, 'land', { to, command });
  return h(
    'div.result-ask',
    h('div.ask-title', ask.commands.length ? tr('Deploy it with this command of the project?') : tr('With which command is this project deployed?')),
    ask.commands.length ? h('div.card-acts', ask.commands.map((c) => h('button.btn', { type: 'button', onclick: () => yes(c) }, h('code', c)))) : h('form.result-way', { onsubmit: (ev) => (ev.preventDefault(), yes(field.value)) }, field, h('button.btn.primary', { type: 'submit' }, tr('Deploy'))),
    h('p.faint', tr('It runs on the machine of the project, with your rights. Vicar remembers it for this project.')),
  );
}

function buttons(task, state) {
  const { gate, land } = task;
  if (!gate?.at || land?.ask) return null; // the question has its own
  const open = openPoints(gate).length > 0;
  const done = [land?.merged && 'merge', land?.pushed && 'push', land?.deployed === true && 'deploy'];
  // With something open, one step at a time.
  const ways = canLand(task) ? (open && !land?.merged ? ['merge'] : (gate.to ?? ['merge']).filter((to) => !done.includes(to))) : [];
  const fix = open || land?.conflict;
  const first = !fix && state === 'ready';
  return h(
    'div.card-acts',
    fix ? h('button.btn.primary', { type: 'button', onclick: () => act(task, 'fix') }, land?.conflict ? tr('Let the agent solve it') : tr('Let the agent fix it')) : null,
    ways.map((to, i) => h(`button.btn${first && i === 0 ? '.primary' : ''}`, { type: 'button', onclick: () => act(task, 'land', { to }) }, open && to === 'merge' ? tr('Merge anyway') : tr(LANDS[to]))),
  );
}

/** Less often: look again, and how far results of this project go without you. */
function menuButton(task, gate) {
  if (!gate?.at) return null;
  const label = tr('More');
  return h(
    'button.icon-btn',
    {
      type: 'button',
      title: label,
      'aria-label': label,
      'aria-haspopup': 'menu',
      onclick: (ev) =>
        popover(
          ev.currentTarget,
          (close) => [
            menuItem({ label: tr('Look again'), note: tr('Runs the checks, and a small model looks at the changes'), icon: 'refresh', run: () => (close(), act(task, 'check')) }),
            ...(gate.own && gate.to
              ? [
                  menuLine(),
                  h('div.menu-title', tr('Always for this project')),
                  [null, ...gate.to].map((to) => menuItem({ label: to ? tr(ALWAYS[to]) : tr('Ask me'), on: (gate.always ?? null) === to, run: () => (close(), act(task, 'always', { to })) })),
                  h('p.menu-note', tr('Only when the checks passed, the look found nothing, and nothing else would go out with it.')),
                ]
              : []),
          ],
          { align: 'end' },
        ),
    },
    icon('more'),
  );
}

const ALWAYS = { merge: 'Merge by itself', push: 'Merge and push by itself', deploy: 'Merge, push and deploy by itself' };
