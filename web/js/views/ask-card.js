// What waits for you, as a card: an agent's request for your OK, its questions
// with options, its plan, and what Vicar itself asks. What you picked or typed
// is kept while the page around it is drawn again.

import { h, clear, icon } from '../dom.js';
import { get, post } from '../api.js';
import { askText, askWords } from '../ask-words.js';
import { inline, markdown } from '../markdown.js';
import { projectName, threadTitle } from '../store.js';
import { toastError } from '../toast.js';
import { patchEl } from './items.js';
import { agentBadge } from './parts.js';
import { tr } from '../i18n.js';

const ICON = { command: 'terminal', edit: 'edit', read: 'file', web: 'globe', search: 'search', mcp: 'plug', skill: 'quill' };
const SMALL_PATCH = 14; // lines of a change that are shown without unfolding
const LONG = { lines: 6, chars: 480 }; // a command longer than this is cut, and says so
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

/**
 * The frame all of them share. `who`: { thread, open } of the agent that asks,
 * a name, or null in the thread itself, where that is clear.
 */
export function askFrame({ mark, tone = 'amber', tag, who = null, title, label = tag, role = null }, ...body) {
  const from = who?.thread
    ? h('button.link.ask-who', { type: 'button', title: tr('Open'), onclick: who.open }, agentBadge(who.thread.agent), h('span.ask-name', threadTitle(who.thread)), h('span.faint.ask-place', projectName(who.thread)))
    : who
      ? h('span.ask-who', who)
      : null;
  const note = h(`span.tag.${tone}`, tag);
  return h(
    `section.card.ask-card.${tone}`,
    { 'aria-label': label, role },
    h('div.ask-head', h('span.ask-mark', icon(mark)), h('div.ask-heading', from ? h('div.ask-from', from, note) : null, h('div.ask-title', title)), from ? null : note),
    body,
  );
}

/** Part of a card that is only there when you want it. */
const fold = (label, open, ...body) => h('details.ask-more', { open }, h('summary', h('span', label), icon('chevron')), body);

/** Buttons, and one that makes room for words of yours: `say(text)` sends them. */
function acts(buttons, { label, placeholder, send, tone = '', say, empty = false }) {
  const row = h('div.card-acts', buttons, h('button.btn.ghost', { type: 'button', onclick: () => (row.replaceWith(form), field.focus()) }, label));
  const field = h('input.input', { type: 'text', placeholder, 'aria-label': placeholder });
  const form = h(
    'form.card-acts.ask-say',
    { onsubmit: (ev) => (ev.preventDefault(), (field.value.trim() || empty) && say(field.value.trim())), onkeydown: (ev) => ev.key === 'Escape' && (ev.stopPropagation(), form.replaceWith(row)) },
    field,
    h(`button.btn${tone}`, { type: 'submit' }, send),
    h('button.btn.ghost', { type: 'button', onclick: () => form.replaceWith(row) }, tr('Back')),
  );
  return row;
}

/** `answer(reply)` resolves true once it is taken. */
export function askCard(item, answer, opts = {}) {
  return item.kind === 'approval' ? approval(item, answer, opts) : questions(item, answer, opts);
}

function approval(i, answer, { short = (p) => p, who = null } = {}) {
  const { does, main, code, why, facts, rest } = askWords(i);
  const send = (reply) => sender(card, i.id, answer)(reply);
  const card = askFrame(
    { mark: ICON[i.what] ?? 'wrench', tag: tr('Needs your OK'), who, title: does },
    why ? h('p.ask-why', why) : null,
    !main ? null : i.what === 'command' ? commandEl(main) : code ? h('p.ask-main', h('code', short(main))) : h('p.ask-main.quote', main),
    i.reason ? h('p.ask-reason', icon('info'), h('span', i.reason)) : null,
    i.patch ? change(i.patch) : null,
    facts.length ? fold(tr('Details'), false, h('dl.ask-facts', facts.map(([k, v]) => [h('dt', k), h('dd', v)]))) : null,
    rest ? fold(tr('Details'), false, h('pre.out', rest)) : null,
    acts(
      [
        h('button.btn.primary', { type: 'button', onclick: () => send({ decision: 'allow' }) }, icon('check'), tr('Allow')),
        h('button.btn', { type: 'button', onclick: () => send({ decision: 'deny' }) }, icon('close'), tr('Deny')),
        i.always ? h('button.btn.ghost', { type: 'button', title: typeof i.always === 'string' ? i.always : null, onclick: () => send({ decision: 'always' }) }, tr('Always allow')) : null,
      ],
      { label: tr('Deny and say why…'), placeholder: tr('What should it do instead?'), send: tr('Deny'), tone: '.danger', empty: true, say: (message) => send({ decision: 'deny', ...(message ? { message } : {}) }) },
    ),
  );
  return card;
}

/** The command as it would run. A long one is cut, never without saying so. */
function commandEl(command) {
  const out = h('pre.out.cmd', `$ ${command}`);
  if (command.split('\n').length <= LONG.lines && command.length <= LONG.chars) return out;
  out.classList.add('cut');
  const more = h('button.link', { type: 'button', onclick: () => (out.classList.remove('cut'), more.remove()) }, tr('Show the whole command'));
  return [out, more];
}

function change(patch) {
  const lines = patch.split('\n');
  const n = (sign) => lines.filter((l) => l[0] === sign && !l.startsWith(sign.repeat(3))).length;
  return fold([tr('The change'), ' ', h('span.plus', `+${n('+')}`), ' ', h('span.minus', `−${n('-')}`)], lines.length <= SMALL_PATCH, patchEl(patch));
}

/** A plan that waits for your OK, on the orchestrator's page. Its text comes from the thread. */
export function planCard(t, open) {
  const url = (route) => `/api/threads/${encodeURIComponent(t.id)}/${route}`;
  const { id } = t.proposed;
  const send = (route, body) => sender(card, id, () => post(url(route), body).then((res) => (res.thread && open(res.thread), true), (err) => (toastError(err), false)))();
  const text = h('div.ask-plan', h('span.spin'));
  const card = askFrame(
    { mark: 'tasks', tone: 'blue', tag: tr('Plan'), who: { thread: t, open: () => open(t.id) }, title: tr('Has a plan and waits for your OK') },
    text,
    acts(
      [
        h('button.btn.primary', { type: 'button', onclick: () => send('implement', { item: id }) }, tr('Implement')),
        h('button.btn', { type: 'button', onclick: () => send('implement', { item: id, fresh: true }) }, tr('Implement in a new thread')),
      ],
      { label: tr('Change something…'), placeholder: tr('What should be different?'), send: tr('Send'), tone: '.primary', say: (words) => send('send', { text: words }) },
    ),
  );
  get(url('items')).then(
    ({ items }) => {
      const plan = items.find((x) => x.id === id)?.text ?? '';
      const body = h('div.md.plan-body', markdown(plan));
      if (plan.length <= 500 && plan.split('\n').length <= 10) return void clear(text, body);
      body.classList.add('cut');
      const more = h('button.link', { type: 'button', onclick: () => (body.classList.remove('cut'), more.remove()) }, tr('Show the whole plan'));
      clear(text, body, more);
    },
    (err) => clear(text, h('span.faint', err.message)),
  );
  return card;
}

function questions(i, answer, { who = null } = {}) {
  const memo = kept.get(i.id) ?? { at: 0, picks: new Map(), own: new Map() };
  kept.set(i.id, memo);
  const list = i.questions ?? [];
  const card = h('div.ask-box');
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
      askFrame(
        { mark: 'help', tone: 'blue', tag: q.header || tr('Question'), label: tr('Has a question'), who, title: inline(q.question) },
        list.length > 1 ? h('div.q-dots', list.map((x, n) => h(`button.q-dot${n === memo.at ? '.on' : ''}${given(x) ? '.given' : ''}`, { type: 'button', 'aria-label': tr('Question {n} of {all}', { n: n + 1, all: list.length }), onclick: () => ((memo.at = n), draw()) }, String(n + 1)))) : null,
      h(
        'div.options',
        { role: q.multi ? 'group' : 'radiogroup' },
        (q.options ?? []).map((o) =>
          h(`button.option${picks.has(o.label) ? '.on' : ''}`, { type: 'button', role: q.multi ? 'checkbox' : 'radio', 'aria-checked': String(picks.has(o.label)), onclick: () => pick(o.label) }, h('span.option-mark', picks.has(o.label) ? icon('check') : null), h('span', h('span.option-label', o.label), o.description ? h('span.option-note', o.description) : null)),
        ),
      ),
      preview ? h('pre.out', preview) : null,
        q.multi ? h('p.faint.card-hint', tr('You can choose several.')) : null,
        h('div.card-acts', own, go),
      ),
    );
  }
  draw();
  return card;
}

/** An ask that is over: what it was and what you said. `from`: the thread, where that is not clear. */
export function answeredAsk(i, from = null) {
  const gone = i.state === 'withdrawn';
  const no = gone || i.reply?.decision === 'deny';
  if (i.kind === 'approval' || i.kind === 'plan') {
    const said = i.state === 'open' ? tr('Needs your OK') : gone ? tr('No longer needed') : { allow: tr('Allowed'), always: tr('Always allowed'), deny: tr('Denied'), implement: tr('Being implemented') }[i.reply?.decision];
    const command = i.what === 'command';
    return h('div.asked', icon(no ? 'close' : 'check'), h('span', said), from, h(`span.asked-what${command ? '.mono' : ''}`, i.kind === 'plan' ? tr('Plan') : command ? (i.detail ?? i.title ?? '') : askText(i)), i.reply?.message ? h('span.asked-why', `“${i.reply.message}”`) : null);
  }
  return h(
    'div.asked.asked-list',
    from,
    (i.questions ?? []).map((q) => h('div', h('span.faint', q.question), h('strong', i.reply ? [i.reply.answers?.[q.question]].flat().filter(Boolean).join(', ') : gone ? tr('not answered') : tr('Has a question')))),
  );
}
