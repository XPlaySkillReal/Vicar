// A card for a question an agent waits on: what it asks, its options as a
// list to pick from (with their descriptions), a field for options that take
// your own words, and a way to its terminal when Vicar cannot read the choice.

import { h, icon } from '../dom.js';
import { post } from '../api.js';
import { toast, toastError } from '../toast.js';
import { tr } from '../i18n.js';

// Options that turn something down: set apart so they are not hit by mistake.
const DECLINE = /^(no\b|nope\b|reject|deny|decline|cancel|don['’]?t\b|do not\b|abort|stop\b|skip\b|nein\b|ablehnen|abbrechen)/i;

/** "Yes, and switch to auto mode · auto mode handles these prompts" → label and note. */
function splitLabel(o) {
  if (o.description || o.free) return { label: o.label, note: o.description ?? '' };
  const at = o.label.indexOf(' · ');
  return at > 0 ? { label: o.label.slice(0, at), note: o.label.slice(at + 3) } : { label: o.label, note: '' };
}

/**
 * @param {object} q        question from the server (questions.js)
 * @param {object} opts
 * @param {boolean} [opts.compact]   side panel: shorter detail
 * @param {boolean} [opts.showLabel] show which session asks
 * @param {boolean} [opts.keys]      the 1–9 keys pick options (the session view says so)
 * @param {() => void} [opts.open]   open the session (terminal)
 * @returns {HTMLElement & {choose?: (index: number) => void}}
 */
export function questionCard(q, { compact = false, showLabel = true, keys = false, open } = {}) {
  const rows = [];
  let busy = false;

  const answer = async (index, text) => {
    if (busy) return;
    const row = rows[index];
    busy = true;
    card.classList.add('sending');
    row.el.classList.add('chosen');
    for (const r of rows) r.setDisabled(true);
    try {
      const res = await post('/api/questions/answer', { session: q.sessionId, option: index, expect: q.options.map((o) => o.label), ...(text ? { text } : {}) });
      card.classList.replace('sending', 'answered');
      toast(tr('Answered “{choice}”.', { choice: res.answered }));
    } catch (err) {
      toastError(err);
      busy = false;
      card.classList.remove('sending');
      row.el.classList.remove('chosen');
      for (const r of rows) r.setDisabled(false);
    }
  };

  q.options.forEach((o, k) => {
    const n = q.options.length > 1 ? h('span.q-key', { 'aria-hidden': 'true' }, String(k + 1)) : null;
    if (o.free) {
      // Typed into the agent's own field, then sent with Enter.
      const field = h('input.input', {
        type: 'text',
        placeholder: tr('Your own answer…'),
        'aria-label': o.label,
        maxLength: 2000,
        onkeydown: (ev) => {
          if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault();
            send();
          }
        },
      });
      const sendBtn = h('button.btn.small.primary', { type: 'button', title: tr('Send'), 'aria-label': tr('Send'), onclick: () => send() }, icon('send'));
      const send = () => {
        const text = field.value.trim();
        if (!text) return field.focus();
        answer(k, text);
      };
      const el = h('div.q-opt.q-free', { role: 'listitem' }, n, field, sendBtn);
      rows.push({
        el,
        pick: () => field.focus(),
        setDisabled: (on) => {
          field.disabled = on;
          sendBtn.disabled = on;
        },
      });
      return;
    }
    const { label, note } = splitLabel(o);
    const el = h(
      `button.q-opt${DECLINE.test(label) ? '.q-decline' : ''}`,
      { type: 'button', role: 'listitem', onclick: () => answer(k) },
      n,
      h('span.q-text', h('span.q-label', label), note ? h('span.q-note', note) : null),
      h('span.q-state', { 'aria-hidden': 'true' }),
    );
    rows.push({ el, pick: () => answer(k), setDisabled: (on) => (el.disabled = on) });
  });

  const detail = compact ? q.detail.split('\n').slice(-3).join('\n') : q.detail;
  const hint = keys && rows.length > 1 ? h('span.q-keys-hint', tr('Keys 1–{n} pick an option', { n: Math.min(rows.length, 9) })) : null;
  const card = h(
    `div.question-card${compact ? '.compact' : ''}`,
    { role: 'group', 'aria-label': tr('{label} asks', { label: q.label }) },
    showLabel ? h('div.q-who', h('span.dot.blocked'), h('strong', q.label), h('span.faint', ` ${tr('on {machine}', { machine: q.machine })}`)) : null,
    h('div.q-title', q.title),
    detail ? h('pre.q-detail', detail) : null,
    q.screen ? h('pre.q-detail.q-screen', compact ? q.screen.split('\n').slice(-6).join('\n') : q.screen) : null,
    rows.length ? h('div.q-options', { role: 'list' }, rows.map((r) => r.el)) : h('p.faint.q-hint', tr('Vicar cannot read this as a list of choices. Answer it in the terminal.')),
    open || hint ? h('div.q-foot', open ? h('button.btn.small.ghost', { type: 'button', onclick: open }, icon('terminal'), q.orchestrator ? tr('Open its terminal') : tr('Open session')) : null, hint) : null,
  );
  /** Pick option `index` as if clicked (keyboard); a text option gets the focus. */
  card.choose = (index) => {
    if (!busy && rows[index]) rows[index].pick();
  };
  return card;
}
