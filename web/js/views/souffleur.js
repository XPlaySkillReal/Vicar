// The Souffleur: write and improve prompts, keep them, keep notes on your
// projects, review what it learned from you, and see what the orchestrator's
// tasks were turned into.

import { h, clear, icon, timeAgo, debounce } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { state, on, tildify } from '../store.js';
import { saveSettings } from '../main.js';
import { toast, toastError } from '../toast.js';
import { copy } from '../clipboard.js';
import { dialog } from '../dialog.js';
import { diffText } from '../diff.js';
import { byDay, OUTCOME, taskSums, words } from '../overview-sums.js';
import { dayLabel, legend, pips, rankBars, splitBar } from '../viz.js';
import { locale, tr } from '../i18n.js';

const API = '/api/souffleur';
const TABS = [
  ['', 'Workshop'],
  ['library', 'Library'],
  ['notes', 'Notes'],
  ['learned', 'Learned'],
  ['log', 'Sent tasks'],
];
const TARGET = { auto: 'Automatic', coding: 'Coding', planning: 'Planning', writing: 'Writing', analysis: 'Analysis', system: 'System prompt' };
const STATUS = { draft: 'Draft', ready: 'Ready', archived: 'Archived' };
const SCOPE = { all: 'everywhere', manual: 'workshop only', task: 'orchestrator tasks only' };
const KIND = { enhance: 'improved', edit: 'edited by you', restore: 'restored', branch: 'branched', dispatch: 'from a sent task' };
const KIND_ICON = { enhance: 'quill', edit: 'edit', restore: 'undo', branch: 'branch', dispatch: 'send' };
// What became of the sent tasks, in the order of the bar.
const OUTCOMES = [
  ['improved', 'Improved', 'c-1'],
  ['fine', 'Fine as it was', 'c-3'],
  ['asis', 'Sent as is (short, long, command)', 'c-0'],
  ['asked', 'Asked you first', 'c-4'],
  ['failed', 'Improving failed', 'c-warn'],
];
const MODE = { enhanced: 'Improved', kept: 'Fine as it was', quick: 'Short nudge, sent as is', command: 'Command, sent as is', long: 'Long, sent as is', fallback: 'Sent as written', question: 'Asked you first' };

// Survives switching views: a prompt takes a while to come back.
const draft = { text: '', target: 'auto', off: new Set(), extra: new Set(), busy: false };

// --- the switch outside this view ------------------------------------------------------

/** What Claude threads get right now: { on, warn, text }. */
export function souffleurStatus() {
  const enabled = state.settings?.souffleur?.orchestrator === true;
  const fallback = enabled ? state.souffleur?.fallback : null;
  return {
    on: enabled,
    warn: Boolean(fallback),
    text: fallback ? tr('On, but the last task was sent as written') : enabled ? tr('Claude gets improved prompts') : tr('Claude gets standard prompts'),
    title: fallback ? tr('Why: {reason}', { reason: fallback.reason }) : tr('Whether tasks from the orchestrator to Claude threads go through your prompt rules first'),
  };
}

export async function toggleSouffleur() {
  try {
    await saveSettings({ souffleur: { orchestrator: !souffleurStatus().on } });
  } catch (err) {
    toastError(err);
  }
}

// --- small parts ----------------------------------------------------------------------------

const act = (title, name, onclick) => h('button.icon-btn', { type: 'button', title, 'aria-label': title, onclick }, icon(name));
const options = (map, value) => Object.entries(map).map(([k, label]) => h('option', { value: k, selected: k === value }, tr(label)));
const select = (label, map, value, onchange) => h('select.input.auto', { 'aria-label': label, onchange: (ev) => onchange(ev.target.value) }, options(map, value));

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const confirmDelete = (what, run) => dialog(tr('Delete “{name}”?', { name: what }), h('p', tr('This cannot be undone.')), { submit: tr('Delete'), danger: true, onSubmit: run });

function diffEl(before, after) {
  const parts = diffText(before, after);
  if (parts.every((p) => p.op === 'same')) return h('p.faint', tr('No differences.'));
  return h('div.sf-text.sf-diff', parts.map((p) => (p.op === 'same' ? p.text : h(p.op === 'add' ? 'ins' : 'del', p.text))));
}

const sideBySide = (a, b, labelA, labelB) =>
  h('div.sf-sides', h('div', h('div.label', labelA), h('div.sf-text', a)), h('div', h('div.label', labelB), h('div.sf-text', b)));

function rulesEl(rules, { learned = [], notes = [] } = {}) {
  if (!rules?.length) return null;
  const used = rules.filter((r) => r.applied);
  const not = rules.filter((r) => !r.applied);
  const row = (r) => h('li', icon(r.applied ? 'check' : 'close'), h('div', h('strong', r.title), h('span', ` ${r.why}`)));
  return h(
    'div.sf-rules',
    h('div.v-rules-head', h('h3', tr('Applied rules ({n})', { n: used.length })), pips(rules.map((r) => ({ on: r.applied, title: r.title })), tr('{n} of {all} rules applied', { n: used.length, all: rules.length }))),
    used.length ? h('ul.v-checks', used.map(row)) : h('p.faint', tr('None: the text was fine as it was.')),
    not.length ? h('details.more', h('summary', tr('Left out on purpose ({n})', { n: not.length })), h('ul.v-checks.off', not.map(row))) : null,
    learned.length ? [h('h3', tr('Learned from you')), h('ul.v-checks', learned.map((l) => h('li', icon('check'), h('div', l.text))))] : null,
    notes.length ? h('p.faint', tr('With notes: {names}', { names: notes.map((n) => n.title).join(', ') })) : null,
  );
}

/** How much a text changed: words added and taken out. */
function changeEl(before, after) {
  const n = { add: 0, del: 0, same: 0 };
  for (const p of diffText(before, after)) n[p.op] += words(p.text);
  return h('span.v-change', { title: tr('{a} words added, {d} taken out', { a: n.add, d: n.del }) }, h('ins', `+${n.add}`), h('del', `−${n.del}`), h('span.faint', tr('words')));
}

/** A few words with the bar of how many of the sent tasks used something. */
const usedEl = (n, of) => (of ? h('span.v-used', { title: tr('Went along with {n} of the last {of} improved tasks', { n, of }) }, h('span.v-mini', h('span', { style: { width: `${(n / of) * 100}%` } })), tr('in {n} of {of} tasks', { n, of })) : null);

function rateEl(current, send) {
  const btn = (value, name, label) =>
    h('button.icon-btn' + (current === value ? '.on' : ''), { type: 'button', title: label, 'aria-label': label, 'aria-pressed': String(current === value), onclick: () => rate(value) }, icon(name));
  const rate = (value) => {
    if (current === value) return send(0, '');
    if (value > 0) return send(1, '');
    const why = h('textarea.input', { rows: 3, placeholder: tr('e.g. too long, the role was not needed') });
    dialog(tr('What was wrong? (optional)'), h('div.field', why), { submit: tr('Send'), onSubmit: () => send(-1, why.value) });
  };
  return h('span.sf-rate', btn(1, 'thumbUp', tr('Good')), btn(-1, 'thumbDown', tr('Not good')));
}

/** Good and bad ratings as one bar, with both numbers. */
function ratingEl(up, down) {
  if (!up && !down) return null;
  return h('span.v-rated', { role: 'img', 'aria-label': `${tr('{n}× rated good', { n: up })}, ${tr('{n}× rated bad', { n: down })}`, title: `${tr('{n}× rated good', { n: up })}, ${tr('{n}× rated bad', { n: down })}` }, icon('thumbUp'), String(up), h('span.v-rated-bar', up ? h('i.up', { style: { flexGrow: up } }) : null, down ? h('i.down', { style: { flexGrow: down } }) : null), icon('thumbDown'), String(down));
}

// --- the view ----------------------------------------------------------------------------------

export class SouffleurView {
  /** @param {string} path  the part after #/souffleur/: a tab, or p/<prompt id> */
  constructor(ctx, path = '') {
    this.ctx = ctx;
    this.promptId = path.startsWith('p/') ? path.slice(2) : null;
    this.tab = this.promptId ? '' : TABS.some(([k]) => k === path) ? path : '';
    this.body = h('div.page-inner.sf');
    this.tabs = h('nav.sf-tabs', { 'aria-label': 'Souffleur' });
    this.el = h(
      'section.view',
      h(
        'header.bar',
        h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
        h('div.grow', h('h1.bar-title', 'Souffleur'), h('div.sub.hide-narrow', tr('Gives your agents the right words.'))),
        act(tr('Souffleur settings'), 'settings', () => this.settings()),
      ),
      this.tabs,
      h('div.page', this.body),
    );
    const what = { library: 'prompts', notes: 'notes', learned: 'learnings', log: 'dispatches' }[this.tab];
    this.unsubs = [
      on('souffleurChanged', debounce((_v, changed) => changed === what && !document.querySelector('.modal-backdrop') && this.load(), 150)),
      on('souffleur', () => this.renderTabs()),
      on('souffleurDraft', () => this.tab === '' && !this.promptId && this.load()),
    ];
    this.renderTabs();
    this.load();
  }

  destroy() {
    this.dead = true;
    this.unsubs.forEach((u) => u());
  }

  renderTabs() {
    const waiting = state.souffleur?.proposed ?? 0;
    clear(
      this.tabs,
      TABS.map(([k, label]) =>
        h('a', { href: `#/souffleur${k ? `/${k}` : ''}`, class: this.tab === k ? 'on' : '', 'aria-current': this.tab === k ? 'page' : null }, tr(label), k === 'learned' && waiting ? h('span.badge.accent', String(waiting)) : null),
      ),
    );
    // On a phone the tabs scroll sideways.
    requestAnimationFrame(() => this.tabs.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'center' }));
  }

  async load() {
    try {
      const draw = this.promptId ? this.prompt : { '': this.workshop, library: this.library, notes: this.notes, learned: this.learned, log: this.log }[this.tab];
      await draw.call(this);
    } catch (err) {
      if (!this.dead) clear(this.body, h('p', err.message), h('a.btn', { href: '#/souffleur/library' }, tr('To the library')));
    }
  }

  show(...children) {
    if (!this.dead) clear(this.body, ...children);
  }

  /** Do something on the server, then show the result. */
  async run(fn, { reload = true } = {}) {
    try {
      const res = await fn();
      if (reload && !this.dead) await this.load();
      return res;
    } catch (err) {
      toastError(err);
      return null;
    }
  }

  settings() {
    const s = state.settings.souffleur;
    const known = ['haiku', 'sonnet', 'opus', 'fable'];
    const model = h('input.input', { value: s.model, list: 'sf-models', required: true });
    const learning = h('input', { type: 'checkbox', checked: s.learning !== false });
    dialog(
      tr('Souffleur settings'),
      [
        h('div.field', h('label', tr('Claude model')), model, h('datalist#sf-models', known.map((m) => h('option', { value: m }))), h('span.hint', tr('Runs with Claude Code and your own sign-in on the orchestrator’s machine, and counts towards your usage limits.'))),
        h('label.switch', learning, tr('Suggest rules from my edits and comments')),
      ],
      { onSubmit: () => saveSettings({ souffleur: { model: model.value.trim(), learning: learning.checked } }) },
    );
  }

  // --- workshop: a new prompt -----------------------------------------------------------------

  workshop() {
    const input = h(
      'textarea.input.sf-input',
      {
        rows: 9,
        disabled: draft.busy,
        'aria-label': tr('Your idea or draft'),
        placeholder: tr('An idea, notes, or a prompt you already have…'),
        oninput: () => {
          draft.text = input.value;
          suggest();
          this.renderFlow(flow);
          button.disabled = !input.value.trim();
        },
        onkeydown: (ev) => ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && !button.disabled && this.create(),
      },
      draft.text,
    );
    const picker = h('div.sf-notes');
    const flow = h('div.v-flow');
    const button = h('button.btn.primary', { type: 'button', disabled: draft.busy || !draft.text.trim(), onclick: () => this.create() }, icon('quill'), draft.busy ? tr('Working on it…') : tr('Improve'));
    this.onNotes = () => this.renderFlow(flow);
    const load = () => this.pickNotes(picker, draft.text, true).catch(() => null);
    const suggest = debounce(load, 400);
    this.show(
      input,
      h('div.sf-bar', h('span.label', tr('For')), select(tr('What the prompt is for'), TARGET, draft.target, (v) => (draft.target = v)), h('span.grow'), draft.busy ? h('span.faint', tr('You can leave this page, the prompt lands in the library.')) : null, button),
      flow,
      picker,
    );
    load();
    this.renderFlow(flow);
    this.loadCounts().then(() => this.renderFlow(flow), () => null);
    if (!draft.busy && matchMedia('(pointer: fine)').matches) input.focus();
  }

  /** How many rules come into question; asked for once. */
  async loadCounts() {
    const [{ rules }, { items }] = await Promise.all([get(`${API}/rules`), get(`${API}/learnings`)]);
    this.counts = { rules: rules.length, learned: items.filter((l) => l.status === 'active' && l.scope !== 'task').length };
  }

  /** What the prompt is made from, left to right, as it stands now. */
  renderFlow(el) {
    const n = words(draft.text);
    const part = (glyph, count, label, href, off) => h(href ? 'a.v-step' : 'div.v-step', { href, class: off ? 'off' : '' }, icon(glyph), h('b', count === undefined ? '…' : count.toLocaleString(locale())), h('span', label));
    clear(
      el,
      part('edit', n, tr(n === 1 ? 'word from you' : 'words from you'), null, !n),
      h('i.v-plus', '+'),
      part('file', draft.notes?.length ?? 0, tr(draft.notes?.length === 1 ? 'note' : 'notes'), '#/souffleur/notes', !draft.notes?.length),
      h('i.v-plus', '+'),
      part('brain', this.counts?.learned, tr(this.counts?.learned === 1 ? 'learned rule' : 'learned rules'), '#/souffleur/learned', !this.counts?.learned),
      h('i.v-plus', '+'),
      part('tasks', this.counts?.rules, tr('prompt rules, only those that fit')),
      h('i.v-plus', '→'),
      h('div.v-step.end', { class: n ? '' : 'off' }, icon('quill'), h('b', tr('Prompt')), h('span', draft.busy ? tr('Working on it…') : tr('lands in the library'))),
    );
  }

  /** Notes that fit, ticked; the others can be added. Fills `draft.notes`. */
  async pickNotes(el, text, ticked) {
    const [{ notes: fit }, { items }] = await Promise.all([post(`${API}/notes/suggest`, { text }), get(`${API}/notes`)]);
    if (this.dead) return;
    const all = [...fit, ...items.filter((n) => draft.extra.has(n.id) && !fit.some((f) => f.id === n.id)).map((n) => ({ ...n, reason: tr('added by you') }))];
    const isOn = (n) => draft.extra.has(n.id) || (ticked && !draft.off.has(n.id));
    const update = () => {
      draft.notes = all.filter(isOn).map((n) => n.id);
      this.onNotes?.();
    };
    update();
    const rest = items.filter((n) => !all.some((a) => a.id === n.id));
    clear(
      el,
      h('div.label', tr('Notes that go along')),
      all.length ? null : h('p.faint', items.length ? tr('None of your notes match this text.') : tr('Write down your projects and setup under Notes, and they come along by themselves.')),
      all.map((n) =>
        h(
          'details.sf-note',
          h(
            'summary',
            h('label', { onclick: (ev) => ev.stopPropagation() }, h('input', {
              type: 'checkbox',
              checked: isOn(n),
              onchange: (ev) => {
                draft.off[ev.target.checked ? 'delete' : 'add'](n.id);
                draft.extra[ev.target.checked ? 'add' : 'delete'](n.id);
                update();
              },
            }), n.title),
            h('span.faint', n.reason),
          ),
          h('div.sf-text', n.text),
        ),
      ),
      rest.length
        ? h('select.input.auto', { 'aria-label': tr('Add a note'), onchange: (ev) => (draft.extra.add(ev.target.value), this.pickNotes(el, text, ticked)) }, h('option', { value: '' }, tr('Add a note…')), rest.map((n) => h('option', { value: n.id }, n.title)))
        : null,
    );
  }

  async create() {
    if (draft.busy) return;
    draft.busy = true;
    this.load();
    try {
      const p = await post(`${API}/enhance`, { text: draft.text, target: draft.target, notes: draft.notes ?? [] });
      Object.assign(draft, { text: '', target: 'auto', off: new Set(), extra: new Set(), notes: [], busy: false });
      const open = () => this.ctx.navigate(`#/souffleur/p/${p.id}`);
      if (this.dead) toast(p.title, { kicker: tr('Your prompt is ready'), action: { label: tr('Open'), run: open }, timeout: 15000 });
      else open();
    } catch (err) {
      draft.busy = false;
      toastError(err);
      if (!this.dead) this.load();
    }
  }

  // --- a saved prompt ----------------------------------------------------------------------------

  async prompt() {
    const p = await get(`${API}/prompts/${this.promptId}`);
    if (this.dead) return;
    const newest = p.revisions.at(-1);
    const cur = p.revisions.find((r) => r.rev === this.rev) ?? newest;
    // What this revision is compared with: what you typed, or the one it came from.
    const base = cur.from ? p.revisions.find((r) => r.rev === cur.from) : null;
    const before = base?.text ?? cur.input ?? null;
    const beforeLabel = base ? tr('Version {n}', { n: base.rev }) : tr('Your text');
    if (before === null) this.mode = 'text';
    const pick = (rev) => {
      this.rev = rev;
      this.load();
    };
    const mode = (k, label) => h('button', { class: (this.mode ?? 'text') === k ? 'on' : '', 'aria-pressed': String((this.mode ?? 'text') === k), onclick: () => ((this.mode = k), this.load()) }, label);
    const save = (body) => this.run(() => put(`${API}/prompts/${p.id}`, body));
    const again = (fn) =>
      this.run(async () => {
        await fn();
        this.rev = undefined;
      });

    const text = { text: () => h('div.sf-text', cur.text), diff: () => diffEl(before, cur.text), sides: () => sideBySide(before, cur.text, beforeLabel, tr('Version {n}', { n: cur.rev })) }[this.mode ?? 'text']();
    // What the Souffleur wants to know. Typed answers survive switching the view.
    if (this.answersFor !== `${p.id} ${cur.rev}`) {
      this.answersFor = `${p.id} ${cur.rev}`;
      this.answers = new Map();
    }
    const questions = (cur.questions ?? []).map((q) => (typeof q === 'string' ? { question: q, options: [] } : q));
    const answerButton = h('button.btn.primary', { type: 'button', onclick: () => refine() }, icon('quill'), h('span', this.busy ? tr('Working on it…') : tr('Work the answers in')));
    const ready = () => (answerButton.disabled = this.busy || ![...this.answers.values()].some((v) => v.trim()));
    const questionEl = ({ question, options }) => {
      const input = h('input.input', {
        value: this.answers.get(question) ?? '',
        disabled: this.busy,
        'aria-label': question,
        placeholder: options.length ? tr('or in your own words') : tr('Your answer'),
        oninput: () => set(input.value),
        onkeydown: (ev) => ev.key === 'Enter' && !answerButton.disabled && refine(),
      });
      const chips = options.map((o) => h('button.sf-option', { type: 'button', disabled: this.busy, onclick: () => ((input.value = input.value === o ? '' : o), set(input.value)) }, o));
      const set = (v) => {
        this.answers.set(question, v);
        chips.forEach((c) => c.setAttribute('aria-pressed', String(c.textContent === v)));
        ready();
      };
      set(input.value);
      return h('li', h('div.sf-q', question), chips.length ? h('div.sf-options', chips) : null, input);
    };
    const asks = questions.length
      ? h('section.sf-asks', h('h3', tr(questions.length === 1 ? 'The Souffleur has a question' : 'The Souffleur has {n} questions', { n: questions.length })), h('p.faint', tr('Your answers make the prompt better. It also works without them.')), h('ol', questions.map(questionEl)), h('div.sf-bar', h('span.grow'), answerButton))
      : null;
    ready();
    const ask = h('textarea.input', { rows: 3, disabled: this.busy, 'aria-label': tr('What should change?'), placeholder: tr('e.g. shorter, and with an example of the JSON I want'), oninput: () => (this.ask = ask.value) }, this.ask ?? '');
    const refine = async () => {
      const answers = [...this.answers].filter(([, v]) => v.trim()).map(([question, answer]) => ({ question, answer: answer.trim() }));
      const instruction = ask.value.trim();
      if ((!instruction && !answers.length) || this.busy) return;
      this.busy = true;
      ready();
      answerButton.lastChild.textContent = tr('Working on it…');
      go.disabled = true;
      ask.disabled = true;
      go.lastChild.textContent = tr('Working on it…');
      try {
        const { reply } = await post(`${API}/enhance`, { promptId: p.id, rev: cur.rev, instruction, answers });
        this.ask = '';
        this.reply = reply;
        if (reply) {
          // It was a question: no new version, the answer shows below the field.
          this.busy = false;
          if (this.dead) toast(reply, { kicker: p.title });
          else await this.load();
          return;
        }
        this.rev = undefined;
        this.mode = 'diff';
        this.busy = false;
        if (this.dead) toast(p.title, { kicker: tr('Your prompt is ready'), action: { label: tr('Open'), run: () => this.ctx.navigate(`#/souffleur/p/${p.id}`) } });
        else await this.load();
      } catch (err) {
        this.busy = false;
        go.disabled = false;
        ask.disabled = false;
        go.lastChild.textContent = tr('Change it');
        answerButton.lastChild.textContent = tr('Work the answers in');
        ready();
        toastError(err);
      }
    };
    const go = h('button.btn.primary', { type: 'button', disabled: this.busy, onclick: refine }, icon('quill'), h('span', this.busy ? tr('Working on it…') : tr('Change it')));

    this.show(
      h(
        'div.sf-head',
        h('input.sf-title', { value: p.title, 'aria-label': tr('Title'), maxLength: 120, onchange: (ev) => save({ title: ev.target.value }) }),
        h(
          'div.sf-bar',
          select(tr('What the prompt is for'), TARGET, p.target, (v) => save({ target: v })),
          select(tr('Status'), STATUS, p.status, (v) => save({ status: v })),
          h('input.input.sf-tags', { value: p.tags.join(', '), placeholder: tr('Tags, separated by commas'), 'aria-label': tr('Tags'), onchange: (ev) => save({ tags: ev.target.value }) }),
        ),
        p.parent ? h('p.faint', tr('Branched from'), ' ', h('a', { href: `#/souffleur/p/${p.parent.id}` }, `${p.parent.title}, ${tr('Version {n}', { n: p.parent.rev })}`)) : null,
      ),
      this.versionsEl(p, cur, pick),
      h(
        'div.sf-bar',
        before !== null ? h('div.segmented', mode('text', tr('Prompt')), mode('diff', tr('Changes')), mode('sides', tr('Side by side'))) : null,
        before !== null ? changeEl(before, cur.text) : null,
        h('span.grow'),
        rateEl(cur.rating, (rating, comment) => this.run(() => post(`${API}/rate`, { type: 'prompt', id: p.id, rev: cur.rev, rating, comment }))),
      ),
      cur.instruction ? h('p.sf-ask', `“${cur.instruction}”`) : null,
      cur.answers?.length ? h('dl.sf-answers', cur.answers.map((a) => h('div', h('dt', a.question), h('dd', a.answer)))) : null,
      asks,
      text,
      h(
        'div.sf-bar',
        h('button.btn.primary', { onclick: () => copy(cur.text) }, icon('copy'), tr('Copy')),
        h('button.btn', {
          onclick: () => {
            const t = h('textarea.input.sf-input', { rows: 16 }, cur.text);
            dialog(tr('Edit the prompt'), h('div.field', t), {
              onSubmit: async () => {
                await put(`${API}/prompts/${p.id}`, { text: t.value, rev: cur.rev });
                this.rev = undefined;
                await this.load();
              },
            });
          },
        }, icon('edit'), tr('Edit')),
        cur !== newest ? h('button.btn', { onclick: () => again(() => post(`${API}/prompts/${p.id}/restore`, { rev: cur.rev })) }, icon('undo'), tr('Restore this version')) : null,
        h('span.grow'),
        h(
          'span.sf-icons',
          act(tr('Branch into a new prompt'), 'branch', async () => {
            const b = await this.run(() => post(`${API}/prompts/${p.id}/branch`, { rev: cur.rev }), { reload: false });
            if (b) this.ctx.navigate(`#/souffleur/p/${b.id}`);
          }),
          act(tr('Export as Markdown'), 'download', () => download(`${p.title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'prompt'}.md`, cur.text + '\n')),
          act(tr('Delete'), 'trash', () => confirmDelete(p.title, async () => {
            await del(`${API}/prompts/${p.id}`);
            this.ctx.navigate('#/souffleur/library');
          })),
        ),
      ),
      h(
        'div.sf-change',
        h('h3', tr('What should change?')),
        cur.assumptions?.length ? [h('div.label', tr('Assumed')), h('ul', cur.assumptions.map((a) => h('li', a)))] : null,
        this.reply ? h('p.sf-ask', { role: 'status' }, this.reply) : null,
        ask,
        h('div.sf-bar', h('span.grow'), go),
      ),
      cur.stages?.length ? h('div.sf-rules', h('h3', tr('Could be split into stages')), h('ol', cur.stages.map((s) => h('li', s)))) : null,
      rulesEl(cur.rules, cur),
    );
  }

  /** Every version in a row, oldest first; the chosen one is what the page shows. */
  versionsEl(p, cur, pick) {
    const steps = p.revisions.map((r) =>
      h(
        'button.v-version',
        { type: 'button', 'aria-pressed': String(r.rev === cur.rev), title: r.instruction ? `“${r.instruction}”` : null, onclick: () => pick(r.rev) },
        h('span.v-version-dot', icon(KIND_ICON[r.kind] ?? 'edit')),
        h('strong', tr('Version {n}', { n: r.rev }), r.rating ? icon(r.rating > 0 ? 'thumbUp' : 'thumbDown') : null),
        h('span.faint', tr(KIND[r.kind] ?? r.kind)),
        h('span.faint', timeAgo(r.ts)),
      ),
    );
    const el = h('div.v-versions', { role: 'group', 'aria-label': tr('Version') }, steps);
    requestAnimationFrame(() => {
      const on = el.querySelector('[aria-pressed=true]');
      if (on) el.scrollLeft = on.offsetLeft - el.clientWidth / 2;
    });
    return el;
  }

  // --- library ----------------------------------------------------------------------------------------

  async library() {
    this.filter ??= { q: '', target: '', status: '', tag: '' };
    const f = this.filter;
    const list = h('div.v-cards');
    const tagBox = h('span');
    const fill = async () => {
      const wanted = JSON.stringify(f);
      const res = await get(`${API}/prompts?${new URLSearchParams(Object.entries(f).filter(([, v]) => v))}`);
      if (this.dead || wanted !== JSON.stringify(f)) return; // typed on meanwhile
      clear(tagBox, res.tags.length ? select(tr('Tag'), { '': 'All tags', ...Object.fromEntries(res.tags.map((t) => [t, t])) }, f.tag, set('tag')) : null);
      clear(
        list,
        res.items.map((p) =>
          h(
            'a.sf-card',
            { href: `#/souffleur/p/${p.id}` },
            h('strong', p.title),
            h('div.sf-preview', p.preview),
            h('div.meta', h('span', timeAgo(p.updatedAt)), h('span.v-revs', p.revs > 1 ? h('span', { 'aria-hidden': 'true' }, Array.from({ length: Math.min(p.revs, 8) }, () => h('i'))) : null, tr(p.revs === 1 ? '1 version' : '{n} versions', { n: p.revs })), p.target !== 'auto' ? h('span', tr(TARGET[p.target])) : null, p.status !== 'draft' ? h('span.badge' + (p.status === 'ready' ? '.ok' : ''), tr(STATUS[p.status])) : null, p.tags.map((t) => h('span.badge', t))),
          ),
        ),
        res.items.length ? null : h('p.faint', res.total ? tr('Nothing found.') : tr('No prompts yet. Write the first one in the workshop.')),
      );
    };
    const set = (key) => (value) => {
      f[key] = value;
      fill().catch(toastError);
    };
    this.show(
      h(
        'div.sf-bar',
        h('input.input.grow', { type: 'search', value: f.q, placeholder: tr('Search prompts'), 'aria-label': tr('Search prompts'), oninput: debounce((ev) => set('q')(ev.target.value), 200) }),
        select(tr('What the prompt is for'), { '': 'All purposes', ...TARGET }, f.target, set('target')),
        select(tr('Status'), { '': 'Not archived', ...STATUS }, f.status, set('status')),
        tagBox,
      ),
      list,
    );
    await fill();
  }

  // --- notes ---------------------------------------------------------------------------------------------

  async notes() {
    const [{ items }, sent] = await Promise.all([get(`${API}/notes`), this.sums()]);
    const file = h('input', {
      type: 'file',
      accept: '.md,.markdown,.txt,text/markdown,text/plain',
      hidden: true,
      onchange: async () => {
        const f = file.files[0];
        file.value = '';
        if (!f) return;
        const res = await this.run(async () => post(`${API}/notes/import`, { markdown: await f.text() }));
        if (res) toast(tr('{added} added, {updated} updated.', res));
      },
    });
    this.show(
      h('p.v-lead', tr('Your projects, machines and habits. A note comes along when a prompt is about it, for you and for the orchestrator’s tasks. No passwords or keys.')),
      h(
        'div.sf-bar',
        h('button.btn.primary', { onclick: () => this.editNote() }, icon('plus'), tr('New note')),
        h('span.grow'),
        h('button.btn.ghost', { onclick: () => file.click() }, tr('Import Markdown')),
        items.length ? h('button.btn.ghost', { onclick: () => this.run(async () => download('vicar-notes.md', (await get(`${API}/notes/export`)).markdown), { reload: false }) }, tr('Export')) : null,
        file,
      ),
      items.length ? null : h('p.faint', tr('No notes yet.')),
      items.length
        ? h(
            'div.v-list',
            items.map((n) =>
              h(
                'div.mem-item',
                h(
                  'div.body',
                  h('strong', n.title),
                  this.longText(n),
                  h('div.v-when', h('span.faint', tr('Goes along with')), n.always ? h('span.badge.accent', icon('pin'), tr('every prompt')) : [n.folder ? h('span.badge', icon('folder'), tildify(n.folder)) : null, [...new Set([n.title, ...n.tags].map((t) => t.toLowerCase()))].map((t) => h('span.badge', t))]),
                  h('div.meta', usedEl(sent.notes.get(n.id)?.n ?? 0, sent.outcomes.improved), h('span.faint', timeAgo(n.updatedAt))),
                ),
                h(
                  'div.actions',
                  n.revisions.length > 1 ? act(tr('Earlier versions'), 'clock', () => this.noteHistory(n)) : null,
                  act(tr('Edit'), 'edit', () => this.editNote(n)),
                  act(tr('Delete'), 'trash', () => confirmDelete(n.title, () => this.run(() => del(`${API}/notes/${n.id}`)))),
                ),
              ),
            ),
          )
        : null,
    );
  }

  /** The numbers of the sent tasks; without them the page still works. */
  async sums() {
    return taskSums(await get(`${API}/dispatches`).then((r) => r.items, () => []));
  }

  /** A note's text, a long one folded; what you opened stays open. */
  longText(n) {
    if (n.text.length < 420 && n.text.split('\n').length < 7) return h('div.v-steps', n.text);
    this.opened ??= new Set();
    const text = h('div.v-steps', n.text);
    const button = h('button.v-more', { type: 'button', onclick: () => (this.opened[this.opened.has(n.id) ? 'delete' : 'add'](n.id), show()) });
    const show = () => {
      const open = this.opened.has(n.id);
      text.classList.toggle('v-clamp', !open);
      button.setAttribute('aria-expanded', String(open));
      button.textContent = open ? tr('Show less') : tr('Show all');
    };
    show();
    return [text, button];
  }

  editNote(n = null) {
    const title = h('input.input', { value: n?.title ?? '', maxLength: 120, required: true });
    const text = h('textarea.input', { rows: 9, required: true, placeholder: tr('e.g. Runs in a container behind a reverse proxy. Plain Node, no framework.') }, n?.text ?? '');
    const folder = h('input.input', { value: n?.folder ?? '', placeholder: '/home/me/shop' });
    const tags = h('input.input', { value: n?.tags.join(', ') ?? '' });
    const always = h('input', { type: 'checkbox', checked: n?.always === true });
    const field = (label, el, hint) => h('div.field', h('label', label), el, hint ? h('span.hint', hint) : null);
    dialog(
      n ? tr('Edit note') : tr('New note'),
      [
        field(tr('Title'), title),
        field(tr('Text'), text),
        field(tr('Project folder'), folder, tr('Goes along with every task for an agent in this folder.')),
        field(tr('Tags'), tags, tr('Words that bring this note up, separated by commas.')),
        h('label.switch', always, tr('Always include, whatever the prompt is about')),
      ],
      {
        onSubmit: async () => {
          const body = { title: title.value, text: text.value, folder: folder.value, tags: tags.value, always: always.checked };
          await (n ? put(`${API}/notes/${n.id}`, body) : post(`${API}/notes`, body));
          await this.load();
        },
      },
    );
  }

  noteHistory(n) {
    const box = h('div');
    const pick = h('select.input.auto', { 'aria-label': tr('Version'), onchange: () => show() }, n.revisions.slice(0, -1).reverse().map((r) => h('option', { value: String(r.rev) }, `${tr('Version {n}', { n: r.rev })}, ${timeAgo(r.ts)}`)));
    const chosen = () => n.revisions.find((r) => r.rev === Number(pick.value));
    const show = () => clear(box, h('p.faint', tr('What changed since then:')), diffEl(chosen().text, n.text));
    show();
    dialog(n.title, h('div.field', pick, box), {
      submit: tr('Restore this version'),
      onSubmit: async () => {
        await post(`${API}/notes/${n.id}/restore`, { rev: Number(pick.value) });
        await this.load();
      },
    });
  }

  // --- learned rules -----------------------------------------------------------------------------------------

  async learned() {
    const [{ items, ledger }, sent] = await Promise.all([get(`${API}/learnings`), this.sums()]);
    const of = (...s) => items.filter((i) => s.includes(i.status)).sort((a, b) => b.updatedAt - a.updatedAt);
    const set = (id, body) => this.run(() => put(`${API}/learnings/${id}`, body));
    const item = (l, buttons) =>
      h(
        'div.mem-item',
        h(
          'div.body',
          h('div', l.text),
          l.replaces && l.status === 'proposed' ? h('div.faint', tr('Replaces: {text}', { text: items.find((x) => x.id === l.replaces)?.text ?? '' })) : null,
          h('div.meta', h('span.badge', tr(SCOPE[l.scope])), l.source !== 'user' ? h('span.badge', tr('learned')) : null, l.status === 'paused' ? h('span.badge.warn', tr('paused')) : null, l.scope !== 'manual' && l.status !== 'proposed' ? usedEl(sent.learned.get(l.id)?.n ?? 0, sent.outcomes.improved) : null, ratingEl(l.up, l.down), h('span.faint', timeAgo(l.updatedAt))),
          l.why || l.evidence.length
            ? h('details.more', h('summary', tr('Why')), l.why ? h('p', l.why) : null, h('ul', l.evidence.map((e) => h('li', e.ref.type === 'prompt' ? h('a', { href: `#/souffleur/p/${e.ref.id}` }, tr({ edit: 'Your edit of a prompt', instruction: 'Your instruction', rating: 'Your comment' }[e.kind] ?? 'Your correction')) : tr('Your correction of a sent task'), e.text ? `: “${e.text.slice(0, 160)}”` : '', ` (${timeAgo(e.ts)})`))))
            : null,
        ),
        h('div.actions', buttons),
      );
    const edit = (l) => act(tr('Edit'), 'edit', () => this.editRule(l));
    const text = h('input.input', { maxLength: 400, required: true, placeholder: tr('e.g. Leave out introductions and keep the role to one sentence.'), 'aria-label': tr('New rule') });
    const proposed = of('proposed');
    const live = of('active', 'paused');
    const gone = of('archived');
    this.show(
      h('p.v-lead', tr('Preferences that shape every prompt. The Souffleur suggests them from your edits, ratings and instructions; only what you approve is used.')),
      proposed.length
        ? h('div.section', h('h2', tr('Waiting for your approval')), h('div.v-list', proposed.map((l) => item(l, [edit(l), h('button.btn.small.primary', { onclick: () => set(l.id, { status: 'active' }) }, tr('Approve')), h('button.btn.small', { onclick: () => set(l.id, { status: 'archived' }) }, tr('Dismiss'))]))))
        : null,
      h(
        'div.section',
        h('div.sf-bar', h('h2.grow', tr('Rules')), h('button.btn.small', { onclick: (ev) => this.learnNow(ev.currentTarget) }, icon('refresh'), h('span', tr('Look for patterns now')))),
        live.length
          ? h('div.v-list', live.map((l) => item(l, [l.status === 'paused' ? h('button.btn.small', { onclick: () => set(l.id, { status: 'active' }) }, tr('Resume')) : h('button.btn.small', { onclick: () => set(l.id, { status: 'paused' }) }, tr('Pause')), edit(l), act(tr('Archive'), 'trash', () => set(l.id, { status: 'archived' }))])))
          : h('p.faint', tr('None yet.')),
        h('form.sf-bar', { onsubmit: (ev) => (ev.preventDefault(), this.run(() => post(`${API}/learnings`, { text: text.value }))) }, h('div.grow', text), h('button.btn', { type: 'submit' }, icon('plus'), tr('Add'))),
      ),
      gone.length ? h('details.more', h('summary', tr('Archived ({n})', { n: gone.length })), h('div.v-list', gone.map((l) => item(l, h('button.btn.small', { onclick: () => set(l.id, { status: 'active' }) }, tr('Restore')))))) : null,
      ledger.length
        ? h(
            'div.section',
            h('h2', tr('Recent changes')),
            h('p', tr('Undo puts a rule back to how it was before that change.')),
            h(
              'div.ledger',
              ledger.slice(0, 25).map((e) => {
                const it = e.after ?? e.before;
                const what = e.op === 'add' ? 'added' : e.op === 'undo' ? 'undid' : e.before.text !== e.after.text ? 'changed' : { active: 'switched on', paused: 'paused', archived: 'archived', proposed: 'changed' }[e.after.status];
                return h(
                  'div.l',
                  h('span.faint', timeAgo(e.ts)),
                  h('span', h('strong', e.actor === 'user' ? tr('You ') : 'Souffleur '), `${tr(what)}: ${it.text}`),
                  e.op === 'undo' ? h('span') : h('button.btn.small.ghost', { onclick: () => this.run(() => post(`${API}/learnings/undo`, { ledgerId: e.id })) }, icon('undo'), tr('Undo')),
                );
              }),
            ),
          )
        : null,
    );
  }

  editRule(l) {
    const text = h('textarea.input', { rows: 3, maxLength: 400, required: true }, l.text);
    const scope = select(tr('Applies'), SCOPE, l.scope, () => {});
    dialog(tr('Edit rule'), [h('div.field', h('label', tr('Rule')), text), h('div.field', h('label', tr('Applies')), scope)], {
      onSubmit: async () => {
        await put(`${API}/learnings/${l.id}`, { text: text.value, scope: scope.value });
        await this.load();
      },
    });
  }

  async learnNow(button) {
    button.disabled = true;
    button.lastChild.textContent = tr('Looking…');
    const res = await this.run(() => post(`${API}/learnings/learn`));
    if (res) toast(res.proposed ? tr(res.proposed === 1 ? '1 suggestion' : '{n} suggestions', { n: res.proposed }) : res.reason);
    else {
      button.disabled = false;
      button.lastChild.textContent = tr('Look for patterns now');
    }
  }

  // --- what the orchestrator sent ---------------------------------------------------------------------------------

  async log() {
    const { items } = await get(`${API}/dispatches`);
    this.open ??= new Set();
    const s = souffleurStatus();
    this.show(
      h('div.sf-state', h('span.grow', h('strong', s.text), h('div.faint', s.on ? tr('Short nudges and commands always go out as they are.') : tr('Switch it on to have tasks improved; they are listed here then.'))), h('button.btn', { onclick: () => toggleSouffleur().then(() => this.load()) }, s.on ? tr('Switch off') : tr('Switch on'))),
      items.length ? this.sumsEl(items) : h('p.faint', tr('Nothing sent yet.')),
      byDay(items.filter((d) => !this.only || OUTCOME[d.mode] === this.only)).map((day) => h('div.section', h('h2', dayLabel(day.ts)), h('div.v-list', day.items.map((d) => this.sentRow(d))))),
    );
  }

  /** What became of the tasks, and what the improving did. */
  sumsEl(items) {
    const s = taskSums(items);
    if (this.only && !s.outcomes[this.only]) this.only = null;
    const pick = (key) => {
      this.only = key;
      this.load();
    };
    const toggle = (key) => pick(this.only === key ? null : key);
    const entries = OUTCOMES.map(([key, label, color]) => ({ key, label: tr(label), color, n: s.outcomes[key] }));
    const figure = (value, label) => h('div', h('b', value), h('span', label));
    return h(
      'div.v-sums',
      h('h2', tr(items.length === 1 ? 'The last task' : 'The last {n} tasks', { n: items.length })),
      splitBar(entries.map((e) => ({ size: e.n, color: `${e.color}${this.only && this.only !== e.key ? ' dim' : ''}`, title: e.label, note: `${e.n} · ${Math.round((e.n / items.length) * 100)} %`, onclick: () => toggle(e.key) })), { label: tr('What became of the tasks') }),
      legend(entries, { pick, picked: this.only }),
      h(
        'div.v-two',
        h('section', h('h3', tr('Rules applied most often')), s.rules.length ? rankBars(s.rules.slice(0, 5).map((r) => ({ name: r.title, n: r.n }))) : h('p.faint', tr('None yet.'))),
        h(
          'div.figures',
          s.median === null ? null : figure(tr('{n} s', { n: (s.median / 1000).toLocaleString(locale(), { maximumFractionDigits: 1 }) }), tr('typical wait for a check')),
          figure(`${s.up} / ${s.down}`, tr('rated good / bad by you')),
        ),
      ),
    );
  }

  sentRow(d) {
    const el = h(
      'details.sf-sent',
      { open: this.open.has(d.id), ontoggle: () => (el.open ? (this.open.add(d.id), fill()) : this.open.delete(d.id)) },
      h(
        'summary',
        h(
          'div',
          h(`i.key.${OUTCOMES.find(([k]) => k === OUTCOME[d.mode])?.[2] ?? 'c-0'}`),
          h('strong', d.session.label),
          h('span', tr(MODE[d.mode])),
          d.mode === 'enhanced' && d.raw !== null ? h('span.faint', tr('{a} → {b} words', { a: words(d.raw), b: words(d.sentText) })) : null,
          d.sent || d.mode === 'question' ? null : h('span.badge.bad', tr('not delivered')),
          d.rating ? h('span.v-mark', { title: tr(d.rating > 0 ? 'Good' : 'Not good') }, icon(d.rating > 0 ? 'thumbUp' : 'thumbDown')) : null,
          h('span.faint', new Date(d.ts).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' })),
          icon('chevron'),
        ),
        h('div.sf-preview', d.raw ?? tr('Text not kept: it looked like it contained a password or key.')),
      ),
    );
    const body = h('div');
    const fill = () => !body.childElementCount && clear(body, this.sentEl(d));
    el.append(body);
    if (el.open) fill();
    return el;
  }

  sentEl(d) {
    return [
      d.error ? h('p', tr('Not delivered: {reason}', { reason: d.error })) : null,
      d.reason ? h('p', d.mode === 'question' ? tr('Held back until this is clear: {question}', { question: d.reason }) : tr('Why: {reason}', { reason: d.reason })) : null,
      d.raw === null ? null : d.mode === 'enhanced' ? [sideBySide(d.raw, d.sentText, tr('Orchestrator’s text'), tr('Sent')), h('details.more', h('summary', tr('Changes')), diffEl(d.raw, d.sentText))] : h('div.sf-text', d.raw),
      d.correction ? [h('div.label', tr('Your correction')), h('div.sf-text', d.correction)] : null,
      rulesEl(['enhanced', 'kept'].includes(d.mode) ? d.rules : null, d),
      d.raw === null || d.mode === 'question'
        ? null
        : h(
            'div.sf-bar',
            h('span.faint', tr('{n} s', { n: (d.ms / 1000).toFixed(1) })),
            h('span.grow'),
            rateEl(d.rating, (rating, comment) => this.run(() => post(`${API}/rate`, { type: 'dispatch', id: d.id, rating, comment }))),
            h('button.btn.small', {
              title: tr('Say how it should have read. Nothing is sent again; the Souffleur learns from it.'),
              onclick: () => {
                const t = h('textarea.input.sf-input', { rows: 12 }, d.correction ?? d.sentText);
                dialog(tr('How should it have read?'), h('div.field', t), {
                  onSubmit: async () => {
                    await post(`${API}/dispatches/${d.id}/correct`, { text: t.value });
                    await this.load();
                  },
                });
              },
            }, icon('edit'), tr('Correct')),
            h('button.btn.small', {
              onclick: async () => {
                const p = await this.run(() => post(`${API}/dispatches/${d.id}/save`), { reload: false });
                if (p) this.ctx.navigate(`#/souffleur/p/${p.id}`);
              },
            }, icon('plus'), tr('To the library')),
          ),
    ];
  }
}
