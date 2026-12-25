// A card for a question an agent waits on: what it asks, the dialog's name and
// which of several questions this is, what it is about (a command, a diff, a
// plan) and its options to pick, or to tick where several go together. A
// field for options that take your own words, and a way to its terminal when
// Vicar cannot read the choice.

import { h, icon } from '../dom.js';
import { post } from '../api.js';
import { markdown } from '../chat-view.js';
import { toast, toastError } from '../toast.js';
import { tr } from '../i18n.js';

// Options that turn something down: set apart so they are not hit by mistake.
const KNOWN = new Set(['Submit', 'Submit answers', 'Cancel']); // Claude Code's review of the answers
const DECLINE = /^(no\b|nope\b|reject|deny|decline|cancel|don['’]?t\b|do not\b|abort|stop\b|skip\b|nein\b|ablehnen|abbrechen)/i;
// About how many lines the content may take before it folds (card, side panel).
const FOLD_LINES = { full: 14, compact: 5 };

/**
 * "Yes, and switch to auto mode · auto mode handles these prompts" and
 * "Yes, always (Persist to settings.json)" → the label and a quieter note.
 */
function splitLabel(o) {
  // Claude marks the option it would take: "Blue (Recommended)".
  const rec = /^(.+?)\s*\((?:recommended|empfohlen)\)$/i.exec(o.label);
  if (rec) return { label: rec[1], note: o.description ?? '', recommended: true };
  if (o.description || o.free) return { label: o.label, note: o.description ?? '' };
  const dot = o.label.indexOf(' · ');
  if (dot > 0) return { label: o.label.slice(0, dot), note: o.label.slice(dot + 3) };
  const paren = /^(.+?)\s+\(([^()]{12,})\)(.*)$/.exec(o.label);
  if (paren) return { label: `${paren[1]}${paren[3]}`.trim(), note: paren[2] };
  return { label: o.label, note: '' };
}

/**
 * Question cards that stand until their question changes: drawing the page
 * around them anew must not take away what you are typing into one.
 */
export class QuestionCards {
  constructor() {
    this.kept = new Map(); // session id -> { key, el }
  }

  card(q, opts = {}) {
    // `auto` counts down; everything else makes it another card.
    const key = JSON.stringify({ ...q, auto: undefined });
    const kept = this.kept.get(q.sessionId);
    if (kept?.key === key) {
      kept.el.countdown(q.auto ?? null);
      return kept.el;
    }
    const el = questionCard(q, opts);
    this.kept.set(q.sessionId, { key, el });
    return el;
  }

  /** Draw with `draw`, keeping only the cards of `questions` and the focus. */
  redraw(questions, draw) {
    const open = new Set(questions.map((q) => q.sessionId));
    for (const id of this.kept.keys()) if (!open.has(id)) this.kept.delete(id);
    const focused = document.activeElement;
    draw();
    // Moving an element takes the focus out of it.
    if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
  }
}

/** A diff with its added and removed lines marked. */
function diffEl(text) {
  return h(
    'pre.q-code.q-diff',
    text.split('\n').map((line) => {
      const sign = /^\s*(?:\d+\s+)?([+-])/.exec(line)?.[1];
      return h(`span.q-line${sign === '+' ? '.add' : sign === '-' ? '.del' : ''}`, `${line}\n`);
    }),
  );
}

function blockEl(b) {
  switch (b.kind) {
    case 'code':
      return h('pre.q-code', b.text);
    case 'diff':
      return diffEl(b.text);
    case 'answers':
      return h(
        'dl.q-answers',
        b.pairs.map(([k, v]) => [h('dt', k), h('dd', v)]),
      );
    default:
      return h('div.q-prose.cv-text', markdown(b.text));
  }
}

/** Roughly how many lines the blocks take on screen. */
function lineCount(blocks) {
  return blocks.reduce((n, b) => {
    if (b.kind === 'answers') return n + b.pairs.length;
    const lines = b.text.split('\n');
    return n + lines.reduce((m, l) => m + Math.max(1, Math.ceil(l.length / (b.kind === 'text' ? 80 : 110))), 0) + 1;
  }, 0);
}

/** What the dialog is about; folded to a few lines with a way to see all. */
function bodyEl(q, compact) {
  const blocks = q.blocks?.length ? q.blocks : q.detail ? [{ kind: 'code', text: q.detail }] : [];
  if (!blocks.length) return null;
  const body = h('div.q-body', blocks.map(blockEl));
  if (lineCount(blocks) <= FOLD_LINES[compact ? 'compact' : 'full']) return body;
  body.classList.add('folded');
  const more = h(
    'button.q-more',
    {
      type: 'button',
      'aria-expanded': 'false',
      onclick: () => {
        const open = body.classList.toggle('folded') === false;
        more.setAttribute('aria-expanded', String(open));
        more.textContent = open ? tr('Show less') : tr('Show all');
      },
    },
    tr('Show all'),
  );
  return h('div.q-body-wrap', body, more);
}

/** "Question 1 of 2" with the questions' names, the current one marked. */
function stepEl(q, compact) {
  const s = q.step;
  if (!s || !(s.of > 1)) return null;
  const count = s.at ? tr('Question {at} of {of}', { at: s.at, of: s.of }) : tr('{of} questions', { of: s.of });
  return h(
    'div.q-step',
    h('span.q-step-count', count),
    !compact && s.tabs?.length
      ? h(
          'ol.q-tabs',
          s.tabs.map((t, k) =>
            h(
              `li${k + 1 === s.at ? '.now' : ''}${t.done ? '.done' : ''}`,
              k + 1 === s.at ? { 'aria-current': 'step' } : {},
              t.done ? h('span.q-tab-done', { 'aria-label': tr('answered') }, '✓') : null,
              t.label,
            ),
          ),
        )
      : null,
  );
}

/**
 * @param {object} q        question from the server (questions.js)
 * @param {object} opts
 * @param {boolean} [opts.compact]   side panel: shorter content
 * @param {boolean} [opts.showLabel] show which session asks
 * @param {boolean} [opts.keys]      the 1–9 keys pick options (the session view says so)
 * @param {() => void} [opts.open]   open the session (terminal)
 * @returns {HTMLElement & {choose: (index: number) => void, countdown: (seconds: number|null) => void}}
 */
export function questionCard(q, { compact = false, showLabel = true, keys = false, open } = {}) {
  const rows = []; // { el, pick(), setDisabled(on), index }
  const multi = Boolean(q.multi);
  const ticked = new Set(q.options.map((o, k) => (o.checked ? k : -1)).filter((k) => k >= 0));
  let busy = false;
  let sendBtn = null;
  let ownField = null; // your own words next to the ticks
  const ownText = () => ownField?.value.trim() ?? '';
  const refreshSend = () => sendBtn && (sendBtn.disabled = busy || !(ticked.size || ownText()));

  const setBusy = (on, chosen = []) => {
    busy = on;
    card.classList.toggle('sending', on);
    for (const r of rows) {
      r.setDisabled(on);
      r.el.classList.toggle('chosen', on && chosen.includes(r.index));
    }
    refreshSend();
  };

  const send = async (body, chosen) => {
    if (busy) return;
    setBusy(true, chosen);
    try {
      const res = await post('/api/questions/answer', { session: q.sessionId, id: q.id, ...body });
      card.classList.replace('sending', 'answered');
      toast(tr('Answered “{choice}”.', { choice: res.answered }));
    } catch (err) {
      toastError(err);
      setBusy(false);
    }
  };
  const answer = (index, text) => send({ option: index, ...(text ? { text } : {}) }, [index]);

  const sendTicks = () => {
    if (ticked.size || ownText()) send({ pick: [...ticked].sort((a, b) => a - b), ...(ownText() ? { text: ownText() } : {}) }, [...ticked]);
  };

  q.options.forEach((o, k) => {
    // Where several are ticked, "Next" is the send button below. Your own words
    // go along where the agent has a field among the options (Claude Code).
    if (multi && (o.action || (o.free && !q.multi.own))) return;
    const n = q.options.length > 1 ? h('span.q-key', { 'aria-hidden': 'true' }, String(k + 1)) : null;
    if (o.free) {
      // Typed into the agent's own field, then sent with Enter.
      // "Type something else" says what any field does; "Tell Claude what to change" says more.
      const generic = /^(?:type something|type your own answer|write-in)\b/i.test(o.label);
      const field = h('input.input', {
        type: 'text',
        placeholder: generic ? tr('Your own answer…') : `${o.label}…`,
        'aria-label': o.label,
        maxLength: 2000,
        value: o.typed ?? '',
        oninput: refreshSend,
        onkeydown: (ev) => {
          if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault();
            submit();
          }
        },
      });
      if (multi) ownField = field;
      const go = multi ? null : h('button.btn.small.primary', { type: 'button', title: tr('Send'), 'aria-label': tr('Send'), onclick: () => submit() }, icon('send'));
      const submit = () => {
        if (multi) return sendTicks();
        const text = field.value.trim();
        if (!text) return field.focus();
        answer(k, text);
      };
      const el = h('div.q-opt.q-free', { role: 'listitem' }, n, field, go);
      rows.push({
        el,
        index: k,
        pick: () => field.focus(),
        setDisabled: (on) => {
          field.disabled = on;
          if (go) go.disabled = on;
        },
      });
      return;
    }
    const { label, note, recommended } = splitLabel(o);
    const text = h('span.q-text', h('span.q-label', (o.action || q.review) && KNOWN.has(o.label) ? tr(o.label) : label, recommended ? h('span.q-rec', tr('Recommended')) : null), note ? h('span.q-note', note) : null);
    if (multi) {
      const el = h(
        'button.q-opt.q-check',
        { type: 'button', role: 'checkbox', 'aria-checked': String(ticked.has(k)), onclick: () => toggle() },
        n,
        text,
        h('span.q-box', { 'aria-hidden': 'true' }),
      );
      const toggle = () => {
        if (busy) return;
        if (ticked.has(k)) ticked.delete(k);
        else ticked.add(k);
        el.setAttribute('aria-checked', String(ticked.has(k)));
        refreshSend();
      };
      rows.push({ el, index: k, pick: toggle, setDisabled: (on) => (el.disabled = on) });
      return;
    }
    const el = h(
      `button.q-opt${DECLINE.test(label) ? '.q-decline' : ''}`,
      { type: 'button', role: 'listitem', onclick: () => answer(k) },
      n,
      text,
      h('span.q-state', { 'aria-hidden': 'true' }),
    );
    rows.push({ el, index: k, pick: () => answer(k), setDisabled: (on) => (el.disabled = on) });
  });

  let multiFoot = null;
  if (multi && rows.length) {
    if (q.multi.submit) {
      sendBtn = h(
        'button.btn.small.primary',
        { type: 'button', onclick: sendTicks },
        icon('check'),
        tr('Send selection'),
      );
      refreshSend();
      multiFoot = h('div.q-multi-foot', sendBtn, h('span.faint', tr('Tick one or more.')));
    } else {
      multiFoot = h('p.faint.q-hint', tr('Tick the options in its terminal: Vicar cannot tell how this agent sends them.'));
    }
  }

  const hint = keys && rows.length > 1 ? h('span.q-keys-hint', multi ? tr('Keys 1–{n} tick an option', { n: Math.min(rows.length, 9) }) : tr('Keys 1–{n} pick an option', { n: Math.min(rows.length, 9) })) : null;
  const auto = h('p.q-auto', { hidden: true, role: 'status' });
  const card = h(
    `div.question-card${compact ? '.compact' : ''}`,
    { role: 'group', 'aria-label': tr('{label} asks', { label: q.label }) },
    showLabel ? h('div.q-who', h('span.dot.blocked'), h('strong', q.label), h('span.faint', ` ${tr('on {machine}', { machine: q.machine })}`)) : null,
    q.heading || q.step?.of > 1 ? h('div.q-meta', q.heading ? h('span.q-heading', q.heading) : null, stepEl(q, compact)) : null,
    h('div.q-title', q.title),
    bodyEl(q, compact),
    q.screen ? h('pre.q-code.q-screen', compact ? q.screen.split('\n').slice(-6).join('\n') : q.screen) : null,
    rows.length
      ? h('div.q-options', { role: multi ? 'group' : 'list', 'aria-label': multi ? tr('Tick one or more.') : null }, rows.map((r) => r.el))
      : h('p.faint.q-hint', tr('Vicar cannot read this as a list of choices. Answer it in the terminal.')),
    multiFoot,
    auto,
    open || hint ? h('div.q-foot', open ? h('button.btn.small.ghost', { type: 'button', onclick: open }, icon('terminal'), q.orchestrator ? tr('Open its terminal') : tr('Open session')) : null, hint) : null,
  );
  /** Pick option `index` as if clicked (keyboard); a text option gets the focus. */
  card.choose = (index) => {
    if (!busy && rows[index]) rows[index].pick();
  };
  /** The agent goes on without an answer in `seconds` (null: it waits). */
  card.countdown = (seconds) => {
    auto.hidden = !(seconds > 0);
    if (seconds > 0) auto.textContent = tr('Goes on without an answer in {n} s', { n: seconds });
  };
  card.countdown(q.auto ?? null);
  return card;
}
