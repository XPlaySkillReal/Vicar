import { h, clear, icon, timeAgo, debounce } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { agentName, state, on } from '../store.js';
import { saveSettings } from '../main.js';
import { toast, toastError } from '../toast.js';
import { dialog } from '../dialog.js';
import { byDay, linkMap } from '../overview-sums.js';
import { dayChart, dayLabel, legend, linkMapEl, rankBars, splitBar } from '../viz.js';
import { locale, tr } from '../i18n.js';

const KIND_LABEL = { preference: 'Preference', rule: 'Rule', fact: 'Fact', note: 'Note', playbook: 'Playbook' };
const CORE = [
  ['preference', 'Preferences', 'c-1'],
  ['rule', 'Rules', 'c-2'],
  ['fact', 'Facts', 'c-3'],
];
const TABS = [
  ['', 'Overview'],
  ['core', 'Always in mind'],
  ['more', 'Playbooks and notes'],
  ['brain', 'Second brain'],
  ['projects', 'Projects'],
  ['changes', 'Changes'],
];
const AGENTS = ['claude', 'codex', 'agy', 'opencode']; // colored as on the usage page
const DAYS = 35;
const OP_ICON = { add: 'plus', update: 'edit', delete: 'trash', undo: 'undo' };
const isLive = (i) => i.status === 'active' || i.status === 'candidate';
const isCore = (i) => CORE.some(([k]) => k === i.kind);
const timeOf = (ts) => new Date(ts).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });
const saying = (i) => (i.kind === 'playbook' ? i.title : i.text);
const OP_LABEL = { add: 'added', update: 'changed', delete: 'deleted', undo: 'undid' };

export class MemoryView {
  /** @param {string} path  the part after #/memory/: a tab */
  constructor(ctx, path = '') {
    this.ctx = ctx;
    this.tab = TABS.some(([k]) => k === path) ? path : '';
    this.tabs = h('nav.sf-tabs', { 'aria-label': tr('Memory') });
    this.data = null;
    this.body = h('div.page-inner.mem');
    this.mode = h('div.segmented');
    const topbar = h(
      'header.bar.mem-top',
      h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
      h('div.grow', h('h1.bar-title', tr('Memory')), h('div.sub', tr('What Vicar knows about you, your projects and how you like things done.'))),
      h(
        'div.mem-tools',
        h('span.faint', { style: { fontSize: '13px' } }, tr('Self-improvement')),
        this.mode,
        h('button.btn.small', { onclick: () => this.reflect() }, icon('refresh'), tr('Reflect now')),
      ),
    );
    this.el = h('section.view', topbar, this.tabs, h('div.page', this.body));
    this.unsubs = [on('memory', debounce(() => this.load(), 100)), on('settings', () => this.renderMode())];
    this.renderMode();
    this.renderTabs();
    this.load();
  }

  destroy() {
    this.unsubs.forEach((u) => u());
  }

  renderTabs() {
    const d = this.data;
    const live = d?.items.filter(isLive) ?? [];
    const count = d ? { core: live.filter(isCore).length, more: live.filter((i) => !isCore(i)).length, brain: d.pages?.length ?? 0, projects: d.projects.length } : {};
    const waiting = d?.items.filter((i) => i.status === 'proposed').length;
    clear(
      this.tabs,
      TABS.map(([k, label]) =>
        h('a', { href: `#/memory${k ? `/${k}` : ''}`, class: this.tab === k ? 'on' : '', 'aria-current': this.tab === k ? 'page' : null }, tr(label), k === '' && waiting ? h('span.badge.accent', String(waiting)) : null, count[k] ? h('span.v-count', String(count[k])) : null),
      ),
    );
    requestAnimationFrame(() => this.tabs.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'center' }));
  }

  renderMode() {
    const cur = state.settings.memory.enabled === false ? 'off' : state.settings.memory.reflection;
    const pick = (v) => saveSettings({ memory: { enabled: true, reflection: v } });
    const opt = (v, label, title) => h('button', { class: cur === v ? 'on' : '', onclick: () => pick(v), title }, label);
    clear(
      this.mode,
      opt('auto', tr('Automatic'), tr('Vicar looks back at your conversations and remembers what helps next time; everything is listed here and can be undone.')),
      opt('propose', tr('Ask first'), tr('Vicar proposes what to remember; you approve it here.')),
      opt('off', tr('Off'), tr('Vicar only remembers what you tell it to.')),
    );
  }

  async load() {
    try {
      this.data = await get('/api/memory');
      this.render();
    } catch (err) {
      clear(this.body, h('p', err.message));
    }
  }

  async reflect() {
    try {
      toast(tr('Vicar looks back at your last conversations…'), { timeout: 3000 });
      const res = await post('/api/memory/reflect');
      toast(res?.applied?.length ? tr('Reflection made {n} change(s).', { n: res.applied.length }) : res?.skipped ? tr('Nothing to do: {reason}.', { reason: tr(res.skipped) }) : tr('Nothing new to learn right now.'));
      this.load();
    } catch (err) {
      toastError(err);
    }
  }

  render() {
    // What you are typing survives an update from the server.
    const focus = document.activeElement?.closest?.('.mem') === this.body ? document.activeElement.dataset.key : null;
    this.renderTabs();
    clear(this.body, { '': this.overview, core: this.coreEl, more: this.moreEl, brain: this.pagesEl, projects: this.projectsEl, changes: this.changesEl }[this.tab].call(this));
    if (focus) {
      const el = this.body.querySelector(`[data-key="${focus}"]`);
      el?.focus();
      if (el?.setSelectionRange) el.setSelectionRange(el.value.length, el.value.length);
    }
    if (this.tab === 'core' && MemoryView.goTo) {
      const row = this.body.querySelector(`[data-id="${MemoryView.goTo}"]`);
      MemoryView.goTo = null;
      row?.classList.add('found');
      requestAnimationFrame(() => row?.scrollIntoView({ block: 'center' }));
    }
  }

  // --- overview ---------------------------------------------------------------

  overview() {
    const { items, pages = [], projects, activity = [] } = this.data;
    const proposed = items.filter((i) => i.status === 'proposed');
    const live = items.filter(isLive);
    const of = (kind) => live.filter((i) => i.kind === kind).length;
    const tried = live.filter((i) => i.helped || i.hurt).sort((a, b) => b.helped - a.helped || a.hurt - b.hurt).slice(0, 6);
    const tier = (tab, glyph, n, name, when) => h('a.v-tier', { href: `#/memory/${tab}` }, icon(glyph), h('b', n.toLocaleString(locale())), h('span.v-tier-name', name), h('span.faint', when));
    return [
      this.reviewEl(),
      proposed.length
        ? h('div.section', h('h2', tr('Waiting for your approval')), h('p', tr('Vicar noticed these and would like to remember them.')), h('div.v-list', proposed.map((i) => this.itemEl(i, { proposed: true }))))
        : null,
      h('div.section', h('h2', tr('Always in mind')), h('p', tr('Part of every conversation, so the space is small on purpose.')), this.budgetEl()),
      h(
        'div.section',
        h('h2', tr('When Vicar sees what')),
        h(
          'div.v-tiers',
          tier('core', 'pin', live.filter(isCore).length, tr('Preferences, rules and facts'), tr('titles in every conversation, what protects something in full')),
          tier('more', 'tasks', of('playbook'), tr('Playbooks'), tr('the title always, the steps when one fits')),
          tier('more', 'file', of('note'), tr('Notes'), tr('the title when your words touch them')),
          tier('brain', 'brain', pages.length, tr('Second brain'), tr('only when Vicar opens one')),
          tier('projects', 'folder', projects.length, tr('Projects'), tr('the most used ones, and any you name')),
        ),
      ),
      h(
        'div.v-two',
        !activity.length ? h('section', h('h2', tr('Changes per day')), h('p.faint', tr('No changes yet.'))) : dayChart(tr('Changes per day'), activity.map((e) => ({ ts: e.ts, key: e.actor === 'user' ? 'you' : 'vicar' })), [{ key: 'vicar', label: 'Vicar', color: 'c-1' }, { key: 'you', label: tr('You'), color: 'c-2' }], DAYS),
        h(
          'section',
          h('h2', tr('What helped most')),
          tried.length
            ? rankBars(tried.map((i) => ({ name: saying(i), n: i.helped, after: i.hurt ? h('span.badge.bad', tr('hurt {n}×', { n: i.hurt })) : null })))
            : h('p.faint', tr('Nothing yet. After a conversation Vicar notes which memories helped.')),
        ),
      ),
    ];
  }

  /** How full the part is that every conversation starts with, and with what. */
  budgetEl() {
    const { items, core } = this.data;
    const live = items.filter((i) => isLive(i) && isCore(i));
    const n = (x) => x.toLocaleString(locale());
    const go = (i) => {
      MemoryView.goTo = i.id;
      if (this.tab === 'core') this.render();
      else this.ctx.navigate('#/memory/core');
    };
    return h(
      'div.v-budget',
      h('div.v-budget-head', h('b', tr('{p}% full', { p: Math.round((core.used / core.max) * 100) })), h('span.faint', tr('{used} of {max} characters', { used: n(core.used), max: n(core.max) }))),
      splitBar(CORE.flatMap(([kind, , color]) => live.filter((i) => i.kind === kind).map((i) => ({ size: i.text.length + 3, color, title: i.text, note: `${tr(KIND_LABEL[kind])}, ${tr('{n} characters', { n: n(i.text.length) })}`, onclick: () => go(i) }))), { max: core.max, label: tr('Always in mind') }),
      legend(CORE.map(([kind, label, color]) => ({ key: kind, label: tr(label), color, n: live.filter((i) => i.kind === kind).length }))),
    );
  }

  // --- what is remembered -------------------------------------------------------

  coreEl() {
    const live = this.data.items.filter((i) => isLive(i) && isCore(i));
    return [
      h('p.v-lead', tr('Always in mind, as titles: Vicar opens the text when it needs it. What protects something, such as private data, it always sees in full.')),
      this.budgetEl(),
      this.addForm(['preference', 'rule', 'fact']),
      live.length ? null : h('p.faint', tr('Nothing yet. Say “remember that I…” or correct Vicar, and it learns.')),
      CORE.map(([kind, label, color]) => {
        const list = live.filter((i) => i.kind === kind);
        return list.length ? h('div.section', h('h2.v-kind', h(`i.key.${color}`), tr(label), h('span.v-count', String(list.length))), h('div.v-list', this.sorted(list).map((i) => this.itemEl(i)))) : null;
      }),
      this.archivedEl(isCore),
    ];
  }

  moreEl() {
    const live = this.sorted(this.data.items.filter(isLive));
    const playbooks = live.filter((i) => i.kind === 'playbook');
    const notes = live.filter((i) => i.kind === 'note');
    const list = (items) => (items.length ? h('div.v-list', items.map((i) => this.itemEl(i))) : h('p.faint', tr('None yet.')));
    return [
      h('div.section', h('h2', tr('Playbooks')), h('p', tr('Step-by-step workflows Vicar picked up. It knows their titles and looks up the steps when one fits.')), list(playbooks)),
      h('div.section', h('h2', tr('Notes')), h('p', tr('Vicar sees the title when your words touch them, and opens the text when it needs it.')), list(notes), this.addForm(['note'])),
      this.archivedEl((i) => !isCore(i)),
    ];
  }

  /** Pinned first, then what helped most. */
  sorted(items) {
    return [...items].sort((a, b) => b.pinned - a.pinned || b.helped - b.hurt - (a.helped - a.hurt) || b.updatedAt - a.updatedAt);
  }

  archivedEl(which) {
    const archived = this.data.items.filter((i) => i.status === 'archived' && which(i)).slice(-20).reverse();
    if (!archived.length) return null;
    const box = h('details.more', { open: this.openArchive, ontoggle: () => (this.openArchive = box.open) }, h('summary', tr('Archived ({n})', { n: archived.length })), h('p.faint', tr('Unused or unhelpful items fade out here. Restore any of them.')), h('div.v-list', archived.map((i) => this.itemEl(i, { archived: true }))));
    return box;
  }

  // --- the second brain -----------------------------------------------------------

  /** Markdown notes Vicar opens only when it needs one. */
  pagesEl() {
    const pages = this.data.pages ?? [];
    const map = linkMap(pages);
    const row = (p) =>
      h(
        'div.mem-item',
        h('div.body', h('button.v-open', { type: 'button', onclick: () => this.editPage(p.title) }, p.title), h('div.meta', h('span.faint', timeAgo(p.at)), p.links.length ? h('span.faint', `→ ${p.links.join(', ')}`) : null)),
        h(
          'div.actions',
          h('button.icon-btn', { title: tr('Edit'), 'aria-label': tr('Edit'), onclick: () => this.editPage(p.title) }, icon('edit')),
          h('button.icon-btn', { title: tr('Delete'), 'aria-label': tr('Delete'), onclick: () => dialog(tr('Delete this note?'), h('p', p.title), { submit: tr('Delete'), danger: true, onSubmit: () => del(`/api/notes/${encodeURIComponent(p.title)}`) }) }, icon('trash')),
        ),
      );
    const list = h('div.v-list');
    const fill = () => {
      const q = (this.find ?? '').trim().toLowerCase();
      const hits = pages.filter((p) => [p.title, ...p.links].some((t) => t.toLowerCase().includes(q)));
      clear(list, hits.length ? hits.map(row) : h('p.faint.v-none', tr('Nothing found.')));
    };
    if (pages.length) fill();
    return [
      h('p.v-lead', tr('Longer notes that cost nothing until Vicar opens one. They are Markdown files with [[links]], so Obsidian can open the folder too (data/notes).')),
      map.nodes.length
        ? h(
            'div.section',
            linkMapEl(map, (n) => (n.missing ? this.editPage(null, n.title) : this.editPage(n.title))),
            h(
              'div.v-legend',
              h('span', h('i.v-ring.full'), tr('Note, larger with more links')),
              map.nodes.some((n) => n.missing) ? h('span', h('i.v-ring'), tr('Linked, but not written yet')) : null,
              map.alone ? h('span', tr(map.alone === 1 ? '1 note without links is only in the list' : '{n} notes without links are only in the list', { n: map.alone })) : null,
              map.more ? h('span', tr('{n} with few links are left out', { n: map.more })) : null,
            ),
          )
        : null,
      h(
        'div.sf-bar',
        pages.length > 6 ? h('input.input.grow', { type: 'search', value: this.find ?? '', dataset: { key: 'find' }, placeholder: tr('Search titles and links'), 'aria-label': tr('Search titles and links'), oninput: (ev) => ((this.find = ev.target.value), fill()) }) : h('span.grow'),
        h('button.btn', { type: 'button', onclick: () => this.editPage() }, icon('plus'), tr('New note')),
      ),
      pages.length ? list : h('p.faint', tr('None yet.')),
    ];
  }

  async editPage(name = null, wanted = '') {
    try {
      const note = name ? await get(`/api/notes/${encodeURIComponent(name)}`) : { title: wanted, text: '' };
      const title = h('input.input', { value: note.title, maxLength: 80, required: true, disabled: Boolean(name) });
      const text = h('textarea.input', { rows: 16, required: true }, note.text);
      dialog(name ?? tr('New note'), h('div', name ? null : h('div.field', h('label', tr('Title')), title), h('div.field', h('label', tr('Text')), text)), {
        onSubmit: () => {
          if (!name && this.data.pages.some((p) => p.title.toLowerCase() === title.value.trim().toLowerCase())) throw new Error(tr('There is already a note with this title.'));
          return put(`/api/notes/${encodeURIComponent(title.value.trim())}`, { text: text.value, ...(name ? {} : { fresh: true }) });
        },
      });
    } catch (err) {
      toastError(err);
    }
  }

  /** Whether it learns at all: when it last looked back, and what came of it. */
  reviewEl() {
    const { last, waiting, error } = this.data.review;
    return h(
      'div.v-review' + (error ? '.bad' : ''),
      icon(error ? 'alert' : 'history'),
      h(
        'div',
        h('div', last ? tr('Last look back {when}: {n} messages, {c} changes.', { when: timeAgo(last.ts), n: last.turns, c: last.changes }) : tr('Vicar has not looked back at your conversations yet.')),
        waiting ? h('div.faint', tr('{n} messages not looked at yet.', { n: waiting })) : null,
        error ? h('div.err', tr('The last try failed: {error}', { error: error.text })) : null,
      ),
    );
  }

  itemEl(i, { proposed = false, archived = false } = {}) {
    // Where the heading does not say it already.
    const meta = [
      proposed || archived ? h('span.badge', tr(KIND_LABEL[i.kind] ?? i.kind)) : null,
      i.source && i.source !== 'user' ? h('span.badge', i.source === 'reflection' ? tr('learned') : i.source) : null,
      i.status === 'candidate' ? h('span.badge.warn', { title: tr('Promoted once it proves helpful') }, tr('on trial')) : null,
      i.pinned ? h('span.badge.accent', tr('pinned')) : null,
      i.helped ? h('span.badge.ok', tr('helped {n}×', { n: i.helped })) : null,
      i.hurt ? h('span.badge.bad', tr('hurt {n}×', { n: i.hurt })) : null,
      h('span.faint', timeAgo(i.updatedAt)),
    ];
    const act = (title, name, fn) => h('button.icon-btn', { title, 'aria-label': title, onclick: fn }, icon(name));
    const actions = proposed
      ? [h('button.btn.small.primary', { onclick: () => this.patch(i.id, { status: 'active' }) }, tr('Keep')), h('button.btn.small', { onclick: () => this.remove(i.id) }, tr('Dismiss'))]
      : archived
        ? [h('button.btn.small', { onclick: () => this.patch(i.id, { status: 'active' }) }, tr('Restore')), act(tr('Delete'), 'trash', () => this.remove(i.id))]
        : [
            act(i.pinned ? tr('Unpin') : tr('Pin (never fades)'), 'pin', () => this.patch(i.id, { pinned: !i.pinned })),
            act(tr('Edit'), 'edit', () => this.edit(i)),
            act(tr('Delete'), 'trash', () => this.remove(i.id)),
          ];
    return h(
      'div.mem-item',
      { dataset: { id: i.id } },
      h(
        'div.body',
        h('div', saying(i)),
        i.kind === 'playbook' && i.when ? h('div.faint', { style: { fontSize: '13px' } }, tr('When: {when}', { when: i.when })) : null,
        isLive(i) && i.inFull === false ? h('div.faint', { style: { fontSize: '13px' } }, tr('Title: {title}', { title: i.shownAs })) : null,
        i.kind === 'playbook' && i.steps ? h('div.v-steps', i.steps) : null,
        h('div.meta', meta),
      ),
      h('div.actions', actions),
    );
  }

  addForm(kinds) {
    const draft = (this.draft ??= { kind: kinds[0], text: '' });
    const kind = kinds.length > 1 ? h('select.input.auto', { 'aria-label': tr('Kind'), dataset: { key: 'kind' }, onchange: () => (draft.kind = kind.value) }, kinds.map((k) => h('option', { value: k, selected: k === draft.kind }, tr(KIND_LABEL[k])))) : null;
    const hint = tr(kind ? 'e.g. Use pnpm, not npm, in all my JavaScript projects.' : 'e.g. The staging server is called stage-2.');
    const text = h('input.input', { value: draft.text, dataset: { key: 'text' }, placeholder: hint, 'aria-label': tr('Something to remember'), maxLength: 300, oninput: () => (draft.text = text.value) });
    return h(
      'form.row.mem-add',
      {
        onsubmit: async (ev) => {
          ev.preventDefault();
          if (!text.value.trim()) return;
          try {
            await post('/api/memory', { kind: kind?.value ?? kinds[0], text: text.value.trim() });
            draft.text = text.value = '';
            this.load();
          } catch (err) {
            toastError(err);
          }
        },
      },
      kind,
      h('div.grow', text),
      h('button.btn', { type: 'submit' }, icon('plus'), tr('Add')),
    );
  }

  projectsEl() {
    const ps = this.data.projects;
    const lead = h('p.v-lead', tr('Learned from your threads, so you can say “the shop project” instead of a path.'));
    if (!ps.length) return [lead, h('p.faint', tr('None yet. They appear as soon as agents run in project folders.'))];
    const sum = (p) => Object.values(p.agents ?? {}).reduce((a, b) => a + b, 0);
    const most = Math.max(1, ...ps.map(sum));
    const parts = (p) => AGENTS.filter((a) => p.agents?.[a]).map((a) => ({ size: p.agents[a], color: `s-${a}`, title: agentName(a), note: tr('{n} threads', { n: p.agents[a] }) }));
    const used = AGENTS.filter((a) => ps.some((p) => p.agents?.[a]));
    return [
      lead,
      legend(used.map((a) => ({ key: a, label: agentName(a), color: `s-${a}`, n: ps.reduce((n, p) => n + (p.agents?.[a] ?? 0), 0) }))),
      h(
        'div.v-list.v-projects',
        ps.slice(0, 40).map((p) =>
          h(
            'div.mem-item',
            h(
              'div.body',
              h('div.v-project', h('strong', p.name), h('span.faint', p.lastSeen ? timeAgo(p.lastSeen) : '')),
              h('div.v-path', `${p.machine ?? ''}:${p.cwd}`),
              h('div.v-project-bar', h('div', { style: { width: `${(sum(p) / most) * 100}%` } }, splitBar(parts(p), { label: tr('Threads by agent') })), h('span.faint', parts(p).map((x) => `${x.title} ${x.size}`).join(', '))),
            ),
            h(
              'div.actions',
              h('button.icon-btn', {
                title: tr('Forget project'),
                'aria-label': tr('Forget project'),
                onclick: async () => {
                  try {
                    await del(`/api/memory/projects/${encodeURIComponent(p.key)}`);
                    this.load();
                  } catch (err) {
                    toastError(err);
                  }
                },
              }, icon('trash')),
            ),
          ),
        ),
      ),
    ];
  }

  changesEl() {
    const undo = async (e) => {
      try {
        await post('/api/memory/undo', { ledgerId: e.id });
        this.load();
      } catch (err) {
        toastError(err);
      }
    };
    const row = (e) => {
      const it = e.after ?? e.before ?? {};
      return h(
        'li',
        h('span.v-op', { class: e.actor === 'user' ? 'c-2' : 'c-1' }, icon(OP_ICON[e.op] ?? 'edit')),
        h('div', h('div', it.text ?? it.title ?? e.itemId ?? ''), h('div.faint', `${timeOf(e.ts)} · ${e.actor === 'user' ? tr('You ') : e.actor === 'reflection' ? tr('Vicar (reflection) ') : 'Vicar '}${tr(OP_LABEL[e.op] ?? e.op)}`, e.reason ? `, ${e.reason}` : null)),
        e.op !== 'undo' && e.actor !== 'user' ? h('button.btn.small.ghost', { onclick: () => undo(e) }, icon('undo'), tr('Undo')) : null,
      );
    };
    return [
      h('p.v-lead', tr('Every change to memory, by you or by Vicar. Undo anything Vicar did.')),
      this.data.ledger.length ? byDay(this.data.ledger).map((d) => h('div.section', h('h2', dayLabel(d.ts)), h('ol.v-log', d.items.map(row)))) : h('p.faint', tr('No changes yet.')),
    ];
  }

  async patch(id, body) {
    try {
      await put(`/api/memory/${id}`, body);
      this.load();
    } catch (err) {
      toastError(err);
    }
  }

  async remove(id) {
    try {
      await del(`/api/memory/${id}`);
      this.load();
    } catch (err) {
      toastError(err);
    }
  }

  edit(i) {
    const isPb = i.kind === 'playbook';
    const fields = isPb
      ? {
          title: h('input.input', { value: i.title ?? '' }),
          when: h('input.input', { value: i.when ?? '' }),
          steps: h('textarea.input', { rows: 6 }, i.steps ?? ''),
        }
      : { text: h('textarea.input', { rows: 3 }, i.text ?? ''), title: h('input.input', { value: i.title ?? '', maxLength: 80, placeholder: i.shownAs ?? '' }) };
    const full = isPb ? null : h('input', { type: 'checkbox', checked: i.guards || i.full !== false, disabled: i.guards });
    const wasFull = full?.checked;
    const close = () => backdrop.remove();
    const backdrop = h(
      'div.modal-backdrop',
      { onclick: (ev) => ev.target === backdrop && close() },
      h(
        'form.dialog',
        {
          onsubmit: async (ev) => {
            ev.preventDefault();
            const body = Object.fromEntries(Object.entries(fields).map(([k, el]) => [k, el.value]));
            if (full && full.checked !== wasFull) body.full = full.checked; // untouched: not judged
            try {
              await put(`/api/memory/${i.id}`, body);
            } catch (err) {
              return toastError(err); // what you wrote stays open
            }
            close();
            this.load();
          },
        },
        h('h4', tr('Edit: {kind}', { kind: tr(KIND_LABEL[i.kind] ?? 'item') })),
        Object.entries(fields).map(([k, el]) => h('div.field', h('label', tr({ title: 'Title', when: 'When it applies', steps: 'Steps', text: 'Text' }[k])), el)),
        full ? h('label.switch', full, tr('Always show Vicar the whole text')) : null,
        h('div.row', h('span.grow'), h('button.btn', { type: 'button', onclick: close }, tr('Cancel')), h('button.btn.primary', { type: 'submit' }, tr('Save'))),
      ),
    );
    document.body.append(backdrop);
    Object.values(fields)[0].focus();
  }
}
