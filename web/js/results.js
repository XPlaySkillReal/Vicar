// What became of a wish you gave to an agent, read from its thread and its
// entry in the task list. Nothing of it is stored as a state of its own, so it
// cannot disagree with what is really there. Also used by the server.
//
//   task  { gate, sent, land }: `gate` is there only on tasks Vicar looks
//         after; null until the turn that is over was checked
//   gate  { step } while it is checked, then { at, turn, own, into, to, always, head, tree, files, add, del, checks: [{ name, ok, flaky, tail }],
//         look: 'clean' | 'skipped' | [text], why, problems: [text], ask: { project, commands, suggested } }
//   land  { to, step } on its way, then { merged: { into, commit }, pushed, deploys, deployed, error, conflict, ask }

import { tr } from './i18n.js';

/** One open point as a sentence. */
export const pointWords = ({ kind, text }) => (kind === 'check' ? tr('failed: {name}', { name: text }) : text);

/** What is still open after the check: [{ kind: 'check' | 'look' | 'problem', text, tail? }]. */
export const openPoints = (gate) => [
  ...(gate?.problems ?? []).map((text) => ({ kind: 'problem', text })),
  ...(gate?.checks ?? []).filter((c) => !c.ok).map((c) => ({ kind: 'check', text: c.name, tail: c.tail })),
  ...(Array.isArray(gate?.look) ? gate.look : []).map((text) => ({ kind: 'look', text })),
];

/** Whether something is there that can go into the project. */
export const canLand = (task) => Boolean(task?.gate?.at && task.gate.own && task.gate.files);

/** 'working' | 'needs_you' | 'ready' | 'landed', or null when Vicar does not look after it. */
export function resultState(task, thread, now = Date.now()) {
  const { gate, land } = task;
  if (gate === undefined || !thread) return null;
  if (thread.asks?.length || thread.proposed || thread.status === 'waiting') return 'needs_you';
  if (thread.status !== 'idle' || thread.agents?.length || land?.step) return 'working';
  if (thread.limitedUntil > now) return thread.autoContinue ? 'working' : 'needs_you';
  if (land?.error || land?.ask) return 'needs_you';
  if (land?.merged) return 'landed';
  if (['error', 'interrupted'].includes(thread.lastState) && !gate?.at) return 'needs_you';
  if (!gate?.at) return 'working';
  return openPoints(gate).length ? 'needs_you' : 'ready';
}

/** The newest task of every thread that Vicar looks after: [{ task, thread, state }], in the order of the tasks. `find` gives a thread by its id. */
export function resultsOf(tasks, find) {
  const seen = new Set();
  const out = [];
  for (const task of [...tasks].sort((a, b) => b.createdAt - a.createdAt)) {
    if (seen.has(task.sessionId)) continue;
    seen.add(task.sessionId);
    if (task.state === 'dismissed') continue;
    const thread = find(task.sessionId);
    const state = resultState(task, thread);
    if (state) out.push({ task, thread, state });
  }
  return out;
}

const skipped = {
  off: () => tr('the look at the changes is switched off'),
  texts: () => tr('only texts changed, so nobody looked at them'),
  size: () => tr('too much changed for one look'),
  secret: (g) => tr('not looked at: {file} seems to hold credentials', { file: g.file }),
  login: () => tr('not looked at: Claude Code is not signed in'),
  missing: () => tr('not looked at: Claude Code is not installed'),
  limit: () => tr('not looked at: the usage limit is reached'),
};

/** What the checks and the look are worth, each as one short sentence. What is still open says openPoints(). */
export function gateFacts(gate) {
  if (gate?.unchecked === 'unknown') return [tr('Vicar could not find out whether files changed in the project folder itself, and checked nothing there')];
  if (gate?.unchecked) return [tr('files changed in the project folder itself, where Vicar checks nothing')];
  if (!gate?.at || !gate.files) return [];
  const { checks = [], look } = gate;
  const passed = checks.filter((c) => c.ok);
  const flaky = checks.filter((c) => c.flaky);
  return [
    passed.length ? tr('passed: {names}', { names: passed.map((c) => c.name).join(', ') }) : checks.length || gate.ask ? null : tr('no checks ran'),
    gate.ask ? tr('the project’s checks wait for your OK') : null,
    flaky.length ? tr('unreliable, passed only the second time: {names}', { names: flaky.map((c) => c.name).join(', ') }) : null,
    look === 'clean' ? tr('the look at the changes found nothing') : look === 'skipped' && gate.why ? (skipped[gate.why]?.(gate) ?? tr('the look at the changes did not work out')) : null, // without a why it was not its turn: something else is open
  ].filter(Boolean);
}

/** How far it got into the project, in words. */
export function landFacts(land) {
  if (!land?.merged) return [];
  const { merged, pushed, deploys, deployed } = land;
  return [
    tr('merged into {branch}', { branch: merged.into }),
    pushed ? tr('pushed to {where}', { where: pushed }) : null,
    deploys?.length && deployed !== true ? tr('the push set off {files}', { files: deploys.join(', ') }) : null,
    deployed === true ? tr('deployed') : deployed === 'unknown' ? tr('deployed, but how it ended is not known') : null,
    land.note ?? null,
  ].filter(Boolean);
}
