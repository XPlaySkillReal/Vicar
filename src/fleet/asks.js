// What an agent asks you, in words: an approval or a question (a host's "ask"
// item, host/src/thread.js), and an answer in words back into a reply.

import { askBrief, askText } from '../../web/js/ask-words.js';
import { tr } from '../../web/js/i18n.js';
import { spokenQuestion } from '../voice/speech.js';

/** The ask as text for the orchestrator, options numbered. */
export function describeAsk(item) {
  if (item.kind === 'approval') {
    const what = [item.title, item.detail && item.detail !== item.title ? item.detail : null, item.patch ? item.patch.slice(0, 1500) : null].filter(Boolean).join('\n');
    return `Wants your OK for: ${what}${item.reason ? `\nReason: ${item.reason}` : ''}\nDecision: allow${item.always ? ', always (also for the same in future)' : ''} or deny (with a message, what to do instead).`;
  }
  return (item.questions ?? [])
    .map((q, i) => {
      const head = `${item.questions.length > 1 ? `Question ${i + 1}: ` : ''}${q.question}${q.multi ? ' (several can be chosen)' : ''}`;
      return [head, ...(q.options ?? []).map((o, n) => `${n + 1}. ${o.label}${o.description ? ` - ${o.description}` : ''}`)].join('\n');
    })
    .join('\n');
}

/** One line for a notice or a notification. */
export function askTitle(item) {
  if (item.kind === 'approval') return tr('Approve: {what}', { what: oneLine(askText(item)) });
  return oneLine(item.questions?.[0]?.question ?? item.title);
}

/** What the conversation keeps of an ask: enough for one line once it is over. */
export function askNote(session, item) {
  const { id, kind, what, title, path, questions } = item;
  const short = (t) => (t === undefined ? undefined : oneLine(t));
  return {
    ...from(session, id),
    kind,
    ...(kind === 'approval' ? { what, title: short(title), path, ...(what === 'command' ? { detail: short(item.detail) } : { about: short(askBrief(item).replace(/\n/g, ', ')) }) } : { questions: (questions ?? []).map((q) => ({ question: q.question })) }),
  };
}

/** The same for a plan that waits for your OK. */
export const planNote = (session, plan) => ({ ...from(session, plan.id), kind: 'plan' });

const from = (session, id) => ({ id, session: session.id, agent: session.agent, name: session.name, state: 'open' });

/** The ask with its choices, for a notice on the screen. */
export function shownAsk(label, item) {
  return [tr('{label} asks: {title}', { label, title: askTitle(item) }), choicesInWords(item)].filter(Boolean).join(' ');
}

/** The ask aloud: of a permission only that it is needed, of a question the question. */
export function spokenAsk(label, item) {
  if (item.kind === 'approval') return tr('{label} needs your permission.', { label });
  if (item.questions?.length > 1) return tr('{label} has {n} questions for you.', { label, n: item.questions.length });
  return spokenQuestion(tr('{label} asks: {title}', { label, title: askTitle(item) }), choicesInWords(item));
}

function choicesInWords(item) {
  const labels = choicesOf(item).map((c) => c.label);
  if (labels.length < 2 || labels.length > 4 || labels.some((l) => l.length > 40)) return '';
  return tr('{first} or {last}?', { first: labels.slice(0, -1).join(', '), last: labels.at(-1) });
}

const oneLine = (t) => {
  const s = String(t ?? '').replace(/\s+/g, ' ').trim();
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
};

/**
 * The ask as a flat list of buttons, [{ label, reply }], as far as one tap can
 * answer it: for a phone's notification and for answers by voice.
 */
export function choicesOf(item) {
  if (item.kind === 'approval') {
    return ['allow', ...(item.always ? ['always'] : []), 'deny'].map((decision) => ({ label: replyText(item, { decision }), reply: { decision } }));
  }
  const [q, ...more] = item.questions ?? [];
  if (!q || more.length || q.multi) return [];
  return (q.options ?? []).map((o) => ({ label: o.label, reply: { answers: { [q.question]: o.label } } }));
}

/** What was answered, short: for confirmations and the log. */
export function replyText(item, reply) {
  if (item.kind === 'approval') return [{ allow: tr('Allow'), always: tr('Always allow'), deny: tr('Deny') }[reply.decision], reply.message].filter(Boolean).join(': ');
  return Object.values(reply.answers).flat().join(', ');
}

/**
 * A reply from what the orchestrator gave: `decision` and `message` for an
 * approval; `answers` for questions, one per question in their order, each an
 * option's number or text, several of them, or words of the user's own.
 */
export function replyFrom(item, { decision, message, answers } = {}) {
  if (item.kind === 'approval') {
    if (!['allow', 'always', 'deny'].includes(decision)) throw new Error('This is an approval: give decision allow, always or deny.');
    if (decision === 'always' && !item.always) throw new Error('Here only allow or deny is possible.');
    return { decision, ...(message ? { message } : {}) };
  }
  const list = Array.isArray(answers) ? answers : answers === undefined ? [] : [answers];
  const out = {};
  (item.questions ?? []).forEach((q, i) => {
    const given = item.questions.length === 1 && q.multi && list.length > 1 ? list : [list[i]].flat();
    const picked = given.filter((a) => a !== undefined && a !== null && String(a).trim()).map((a) => {
      const n = /^\s*\d+\s*$/.test(String(a)) ? Number(a) : null;
      if (n === null) return String(a).trim();
      const option = q.options?.[n - 1];
      if (!option) throw new Error(`"${q.question}" has no option ${n}.`);
      return option.label;
    });
    if (!picked.length) throw new Error(`An answer is missing for: ${q.question}`);
    if (picked.length > 1 && !q.multi) throw new Error(`Only one answer is possible for: ${q.question}`);
    out[q.question] = q.multi ? picked : picked[0];
  });
  return { answers: out };
}
