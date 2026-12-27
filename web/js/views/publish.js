// The branch a thread works on, above its changes: how far it is from its
// base, pushing it, and the pull request (fleet/publish.js on the server).

import { h, clear, icon } from '../dom.js';
import { get, post } from '../api.js';
import { dialog } from '../dialog.js';
import { findThread } from '../store.js';
import { toast } from '../toast.js';
import { tr } from '../i18n.js';

export class BranchBar {
  /** @param {object} pane  the ChangesPane it belongs to */
  constructor(pane) {
    this.pane = pane;
    this.url = `/api/threads/${encodeURIComponent(pane.id)}`;
    this.el = h('div.br-bar', { hidden: true });
  }

  async load() {
    const turn = (this.turn = (this.turn ?? 0) + 1);
    const b = await get(`${this.url}/branch`).catch(() => null); // no repository: the changes say so
    if (turn === this.turn) this.render(b);
  }

  render(b) {
    this.b = b;
    const own = b?.branch && b.baseName && b.branch !== b.baseName;
    const push = b?.branch && b.remote && !b.pushed && (own ? b.count > 0 : true) && b.head;
    this.el.hidden = !push && !(own && b.count);
    if (this.el.hidden) return;
    const { whole } = this.pane;
    clear(
      this.el,
      h('span.grow', own ? tr(b.count === 1 ? '1 commit for {base}' : '{n} commits for {base}', { n: b.count, base: b.baseName }) : b.branch, b.remote ? h('span.faint', ` · ${b.pushed ? tr('pushed') : tr('not pushed')}`) : null),
      own && b.count ? h(`button.btn.small.ghost${whole ? '.on' : ''}`, { type: 'button', 'aria-pressed': String(Boolean(whole)), onclick: () => this.pane.showWhole(!whole) }, icon('branch'), tr('Whole branch')) : null,
      push ? h('button.btn.small', { type: 'button', onclick: () => this.push(b) }, icon('up'), tr('Push')) : null,
      own && b.remote && b.count ? h('button.btn.small.primary', { type: 'button', onclick: () => this.pull(b) }, tr('Pull request')) : null,
    );
  }

  /** What is not in it, however you go on. */
  left() {
    return this.pane.shown?.files?.length ? h('p.close-warn', tr('Changes that are not committed stay here.')) : null;
  }

  push(b) {
    dialog(tr('Push {branch}?', { branch: b.branch }), [this.left(), h('p', tr('It goes to {remote}, as shown here. Nothing on the server is overwritten.', { remote: b.remote }))], {
      submit: tr('Push'),
      onSubmit: async () => {
        try {
          await post(`${this.url}/push`, { head: b.head });
        } finally {
          this.pane.load();
        }
        toast(tr('Pushed.'), { timeout: 3000 });
      },
    });
  }

  async pull(b) {
    const title = h('input.input#pr-title', { required: true, maxLength: 200, autocomplete: 'off', value: b.count === 1 ? (b.commits[0]?.subject ?? '') : (findThread(this.pane.id)?.title ?? '') });
    const body = h('textarea.input#pr-body', { rows: 7 });
    const base = h('input.input#pr-base', { required: true, autocomplete: 'off', value: b.baseName });
    const how = h('p.faint', tr('Loading…'));
    let mine = false; // what you typed is not written over
    for (const el of [title, body]) el.addEventListener('input', () => (mine = true));
    let open = true;
    const close = dialog(
      tr('Open a pull request'),
      [
        this.left(),
        h('div.field', h('label', { for: 'pr-title' }, tr('Title')), title),
        h('div.field', h('label', { for: 'pr-body' }, tr('Description')), body),
        h('div.field', h('label', { for: 'pr-base' }, tr('Into the branch')), base),
        how,
      ],
      {
        submit: b.pushed ? tr('Open pull request') : tr('Push and open pull request'),
        onSubmit: async () => {
          try {
            const done = await post(`${this.url}/pull`, { head: b.head, title: title.value, body: body.value, base: base.value });
            showPage(done);
          } finally {
            this.pane.load();
          }
        },
        onClose: () => (open = false),
      },
    );
    const { host, gh, pr } = await get(`${this.url}/pull`).catch(() => ({}));
    if (!open) return;
    if (pr) {
      close();
      return showPage({ url: pr, created: true, before: true });
    }
    how.textContent = !host ? tr('Vicar does not know the web page of this remote.') : gh ? tr('gh opens it on {host}, with the account that is signed in there.', { host }) : tr('Vicar pushes the branch; then you open the pull request on {host}, with these texts filled in.', { host });
    if (!host) return;
    const note = h('p.faint', tr('Claude is writing a title and a description…'));
    how.after(note);
    const draft = await post(`${this.url}/pull/draft`).catch(() => null); // your own words do as well
    note.remove();
    if (!open || mine || !draft?.title) return;
    title.value = draft.title;
    body.value = draft.body;
  }
}

/** A link you press yourself: a window opened after a wait would be blocked. */
function showPage({ url, created, before = false }) {
  const head = before ? tr('There is a pull request already') : created ? tr('The pull request is open') : tr('The branch is pushed');
  const close = dialog(head, [created ? null : h('p', tr('Open the page to create the pull request.')), h('p', h('a.btn.primary', { href: url, target: '_blank', rel: 'noopener', onclick: () => setTimeout(() => close()) }, icon('globe'), created ? tr('Show it') : tr('Open the page')))], { submit: null, onSubmit: () => {} });
}
