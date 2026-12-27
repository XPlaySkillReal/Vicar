// What an agent asks you, as a card in the chat: its OK for a step, or
// questions with options. What you picked or typed is kept while the page
// around it is drawn again.

import { h, clear, icon } from '../dom.js';
import { inline } from '../markdown.js';
import { patchEl } from './items.js';
import { tr } from '../i18n.js';

const WHAT = { command: 'Run a command', edit: 'Change a file', read: 'Read a file', web: 'Open a web page', mcp: 'Use a tool', tool: 'Use a tool', search: 'Search', skill: 'Use a skill' };
const kept = new Map(); // ask id -> { at, picks: Map(question -> Set), own: Map(question -> text) }

/** Send a reply once; the buttons wait meanwhile. */
function sender(card, id, answer) {
  return async (reply) => {
    const buttons = card.querySelectorAll('button, input, textarea');
    for (const b of buttons) b.disabled = true;
    if (await answer(reply)) kept.delete(id);
    else for (const b of buttons) b.disabled = false;
  };
}

/** `answer(reply)` resolves true once it is taken. */
export function askCard(item, answer, opts = {}) {
  return item.kind === 'approval' ? approval(item, answer, opts) : questions(item, answer);
}

function approval(i, answer, { short = (p) => p, who = null } = {}) {
  const card = h('section.card.ask-card', { 'aria-label': tr('Needs your OK') });
  const send = sender(card, i.id, answer);
  const command = i.what === 'command' ? (i.detail ?? i.title) : null;
  card.append(
    ...[
      h('div.card-head', h('span.tag.amber', tr('Needs your OK')), h('strong.grow', tr(WHAT[i.what] ?? 'Use a tool')), who ? h('span.faint', who) : null),
      i.title && i.title !== command ? h('div.ask-title', i.path && i.title === i.path ? h('code', short(i.path)) : i.title) : null,
      command ? h('pre.out.cmd', `$ ${command}`) : i.detail && i.detail !== i.title ? h('pre.out', i.detail) : null,
      i.patch ? patchEl(i.patch) : null,
      i.reason ? h('p.faint', i.reason) : null,
      h(
        'div.card-acts',
        h('button.btn.primary', { type: 'button', onclick: () => send({ decision: 'allow' }) }, tr('Allow')),
        i.always ? h('button.btn', { type: 'button', title: typeof i.always === 'string' ? i.always : null, onclick: () => send({ decision: 'always' }) }, tr('Always allow')) : null,
        h('button.btn.danger', { type: 'button', onclick: () => send({ decision: 'deny' }) }, tr('Deny')),
        h('span.faint.card-hint', tr('Typing a reply below denies it and says why.')),
      ),
    ].filter(Boolean),
  );
  return card;
}

function questions(i, answer) {
  const memo = kept.get(i.id) ?? { at: 0, picks: new Map(), own: new Map() };
  kept.set(i.id, memo);
  const list = i.questions ?? [];
  const card = h('section.card.ask-card', { 'aria-label': tr('Has a question') });
  const send = sender(card, i.id, answer);
  const answerTo = (q) => {
    const own = memo.own.get(q.question)?.trim();
    const picks = [...(memo.picks.get(q.question) ?? [])];
    return q.multi ? [...picks, ...(own ? [own] : [])] : own || picks[0];
  };
  const given = (q) => [answerTo(q)].flat().filter(Boolean).length > 0;
  const next = () => {
    const open = list.findIndex((q) => !given(q));
    if (open < 0) return send({ answers: Object.fromEntries(list.map((q) => [q.question, answerTo(q)])) });
    memo.at = open;
    draw();
  };

  function draw() {
    const q = list[memo.at];
    const picks = memo.picks.get(q.question) ?? new Set();
    const last = list.every((x) => x === q || given(x));
    const go = h('button.btn.primary', { type: 'button', disabled: !given(q), onclick: next }, last ? tr('Send answer') : tr('Next'));
    const pick = (label) => {
      memo.own.delete(q.question);
      if (q.multi) picks.has(label) ? picks.delete(label) : picks.add(label);
      else {
        picks.clear();
        picks.add(label);
      }
      memo.picks.set(q.question, picks);
      draw();
      card.querySelector('.option.on')?.focus();
    };
    const own = h('input.input', {
      type: 'text',
      value: memo.own.get(q.question) ?? '',
      placeholder: tr('Something else…'),
      'aria-label': tr('Something else…'),
      oninput: () => {
        memo.own.set(q.question, own.value);
        if (!q.multi && own.value.trim() && picks.size) {
          picks.clear();
          for (const el of card.querySelectorAll('.option.on')) el.classList.remove('on');
        }
        go.disabled = !given(q);
      },
      onkeydown: (ev) => ev.key === 'Enter' && !ev.isComposing && (ev.preventDefault(), given(q) && next()),
    });
    const preview = q.options?.find((o) => picks.has(o.label))?.preview;
    clear(
      card,
      h('div.card-head', h('span.tag.blue', q.header || tr('Question')), h('span.grow'), list.length > 1 ? list.map((x, n) => h(`button.q-dot${n === memo.at ? '.on' : ''}${given(x) ? '.given' : ''}`, { type: 'button', 'aria-label': tr('Question {n} of {all}', { n: n + 1, all: list.length }), onclick: () => ((memo.at = n), draw()) }, String(n + 1))) : null),
      h('div.ask-title', inline(q.question)),
      h(
        'div.options',
        { role: q.multi ? 'group' : 'radiogroup' },
        (q.options ?? []).map((o) =>
          h(`button.option${picks.has(o.label) ? '.on' : ''}`, { type: 'button', role: q.multi ? 'checkbox' : 'radio', 'aria-checked': String(picks.has(o.label)), onclick: () => pick(o.label) }, h('span.option-mark', picks.has(o.label) ? icon('check') : null), h('span', h('span.option-label', o.label), o.description ? h('span.option-note', o.description) : null)),
        ),
      ),
      preview ? h('pre.out', preview) : null,
      h('div.card-acts', own, go),
      q.multi ? h('p.faint.card-hint', tr('You can choose several.')) : null,
    );
  }
  draw();
  return card;
}

/** An ask that is over: what it was and what you said. */
export function answeredAsk(i) {
  if (i.kind === 'approval') {
    const said = i.state === 'withdrawn' ? tr('No longer needed') : { allow: tr('Allowed'), always: tr('Always allowed'), deny: tr('Denied') }[i.reply?.decision];
    return h('div.asked', icon(i.reply?.decision === 'deny' || i.state === 'withdrawn' ? 'close' : 'check'), h('span', said), h('span.asked-what', i.detail ?? i.title ?? ''), i.reply?.message ? h('span.faint', `“${i.reply.message}”`) : null);
  }
  return h(
    'div.asked.asked-list',
    (i.questions ?? []).map((q) => h('div', h('span.faint', q.question), h('strong', i.state === 'withdrawn' ? tr('not answered') : [i.reply?.answers?.[q.question]].flat().filter(Boolean).join(', ')))),
  );
}
