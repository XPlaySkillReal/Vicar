// Files for a prompt: the paperclip, dropping files on the page, or pasting
// a screenshot. Each file uploads right away (with progress) and shows as a
// chip; the prompt then names their ids and Vicar copies them to the agent.
//
// For the orchestrator the files wait on the server for your next message,
// typed or spoken (`to: 'orchestrator'`), so every open page shows the same.

import { h, clear, icon } from '../dom.js';
import { tr } from '../i18n.js';
import { state, on } from '../store.js';
import { toast } from '../toast.js';
import { del } from '../api.js';

const MAX_FILES = 10;
const MAX_BYTES = 25 * 1024 * 1024;
const IMAGE = /^image\/(png|jpe?g|gif|webp)$/;

export function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)} MB`;
}

/** Upload one file; resolves with its description { id, name, type, size }. */
function upload(file, { to, onProgress }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const q = new URLSearchParams({ name: file.name || 'file' });
    if (to) q.set('to', to);
    xhr.open('POST', `/api/attachments?${q}`);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (ev) => ev.lengthComputable && onProgress(ev.loaded / ev.total);
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* empty */
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.id) resolve(data);
      else reject(new Error(data?.error ?? tr('Request failed ({status})', { status: xhr.status })));
    };
    xhr.onerror = () => reject(new Error(tr('The upload failed. Check the connection.')));
    xhr.send(file);
  });
}

/** A chip for one file: a picture or a file icon, its name, size or progress. */
export function fileChip(a, { onRemove = null } = {}) {
  const image = IMAGE.test(a.type ?? '');
  const src = a.preview ?? (a.id && image ? `/api/attachments/${a.id}` : null);
  const thumb = src ? h('img.att-thumb', { src, alt: '', loading: 'lazy' }) : h('span.att-icon', icon('file'));
  const meta = a.error
    ? h('span.att-meta.error', a.error)
    : a.progress !== undefined
      ? h('span.att-meta', h('span.att-progress', h('span', { style: { width: `${Math.round(a.progress * 100)}%` } })))
      : h('span.att-meta', formatSize(a.size ?? 0));
  return h(
    'div.att-chip' + (a.error ? '.failed' : '') + (a.progress !== undefined ? '.loading' : ''),
    { title: a.name },
    thumb,
    h('span.att-text', h('span.att-name', a.name), meta),
    onRemove ? h('button.icon-btn.att-remove', { type: 'button', title: tr('Remove'), 'aria-label': tr('Remove {name}', { name: a.name }), onclick: onRemove }, icon('close')) : null,
  );
}

/** A picture over the page; a click or Esc closes it. */
function showPicture(src, name) {
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (ev) => {
    if (ev.key !== 'Escape') return;
    ev.stopPropagation();
    close();
  };
  const backdrop = h(
    'div.modal-backdrop.att-lightbox',
    { onclick: close, role: 'dialog', 'aria-label': name },
    h('img', { src, alt: name }),
    h('div.att-lightbox-name', name),
  );
  document.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
}

/** Files shown with a message you sent (the orchestrator's conversation). */
export function sentFiles(list) {
  if (!list?.length) return null;
  return h(
    'div.att-sent',
    list.map((a) => {
      if (!IMAGE.test(a.type ?? '')) return fileChip(a);
      const src = `/api/attachments/${a.id}`;
      return h('button.att-pic', { type: 'button', title: a.name, onclick: () => showPicture(src, a.name) }, h('img', { src, alt: a.name, loading: 'lazy' }));
    }),
  );
}

/**
 * The tray above a composer. `to: 'orchestrator'` keeps the files on the
 * server for your next message; otherwise `ids()` names them for a prompt.
 */
export class AttachTray {
  constructor({ to = null, dropZone, pasteTarget, keep = null, onChange = () => {} }) {
    this.to = to;
    this.onChange = onChange;
    // `keep` (drafts.js) outlives this tray, uploads under way included.
    // items: { key, name, type, size, preview?, progress?, id?, error? }
    this.kept = Boolean(keep);
    this.store = keep ?? { items: [], uploads: new Set(), view: null };
    this.store.view = this;
    this.removed = new Set(); // ids removed here, until the server's list catches up
    this.el = h('div.att-tray', { hidden: true });
    this.picker = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => this.add([...this.picker.files]) });
    this.button = h(
      'button.icon-btn.att-button',
      { type: 'button', title: tr('Attach files'), 'aria-label': tr('Attach files'), onclick: () => this.picker.click() },
      icon('paperclip'),
      this.picker,
    );
    this.unsubs = [];
    if (to === 'orchestrator') this.unsubs.push(on('orchestrator', () => this.render()));
    if (dropZone) this.bindDrop(dropZone);
    if (pasteTarget) {
      pasteTarget.addEventListener('paste', (ev) => {
        const files = [...(ev.clipboardData?.files ?? [])];
        if (!files.length) return;
        ev.preventDefault();
        this.add(files);
      });
    }
    this.render();
  }

  get items() {
    return this.store.items;
  }

  set items(list) {
    this.store.items = list;
  }

  get uploads() {
    return this.store.uploads;
  }

  bindDrop(zone) {
    let depth = 0;
    const hasFiles = (ev) => [...(ev.dataTransfer?.types ?? [])].includes('Files');
    zone.addEventListener('dragenter', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      depth += 1;
      zone.classList.add('att-dropping');
    });
    zone.addEventListener('dragover', (ev) => hasFiles(ev) && ev.preventDefault());
    zone.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) zone.classList.remove('att-dropping');
    });
    zone.addEventListener('drop', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      depth = 0;
      zone.classList.remove('att-dropping');
      this.add([...ev.dataTransfer.files]);
    });
  }

  /** Files waiting on the server for the next message to the orchestrator. */
  serverItems() {
    return this.to === 'orchestrator' ? (state.orchestrator?.attachments ?? []).filter((s) => !this.removed.has(s.id)) : [];
  }

  count() {
    return this.items.filter((i) => !i.error).length + this.serverItems().filter((s) => !this.items.some((i) => i.id === s.id)).length;
  }

  add(files) {
    const { store } = this;
    this.picker.value = '';
    for (const file of files) {
      if (this.count() >= MAX_FILES) {
        toast(tr('At most {n} files per message.', { n: MAX_FILES }), { level: 'warn' });
        break;
      }
      if (file.size > MAX_BYTES) {
        toast(tr('{name} is too big (at most {mb} MB).', { name: file.name, mb: MAX_BYTES / 1048576 }), { level: 'warn' });
        continue;
      }
      const item = { key: Math.random().toString(36).slice(2), name: file.name || tr('Pasted image'), type: file.type, size: file.size, progress: 0 };
      if (IMAGE.test(file.type)) item.preview = URL.createObjectURL(file);
      this.items.push(item);
      const job = upload(file, {
        to: this.to,
        onProgress: (p) => {
          item.progress = p;
          store.view?.render();
        },
      })
        .then((meta) => {
          delete item.progress;
          Object.assign(item, { id: meta.id, name: meta.name, size: meta.size, type: meta.type });
        })
        .catch((err) => {
          delete item.progress;
          item.error = err.message;
        })
        .finally(() => {
          store.uploads.delete(job);
          store.view?.render();
        });
      this.uploads.add(job);
    }
    this.render();
  }

  /** Resolves once every upload has finished (or failed). */
  async settled() {
    while (this.uploads.size) await Promise.allSettled([...this.uploads]);
  }

  busy() {
    return this.uploads.size > 0;
  }

  /** Ids of the uploaded files, for a prompt. */
  ids() {
    return this.items.filter((i) => i.id).map((i) => i.id);
  }

  hasFiles() {
    return this.count() > 0;
  }

  /** After sending: the files went with the message. */
  clear() {
    for (const i of this.items) if (i.preview) URL.revokeObjectURL(i.preview);
    this.items = [];
    this.render();
  }

  /** Uploads that failed: their error was shown, the message goes without them. */
  dropFailed() {
    const failed = this.items.filter((i) => i.error);
    if (!failed.length) return;
    for (const i of failed) if (i.preview) URL.revokeObjectURL(i.preview);
    this.items = this.items.filter((i) => !i.error);
    this.render();
  }

  remove(item) {
    this.items = this.items.filter((i) => i !== item && !(item.id && i.id === item.id));
    if (item.preview) URL.revokeObjectURL(item.preview);
    if (item.id) {
      this.removed.add(item.id);
      del(`/api/attachments/${encodeURIComponent(item.id)}`).catch(() => {});
    }
    this.render();
  }

  render() {
    const server = this.serverItems();
    // A finished upload for the orchestrator shows once the server lists it.
    if (this.to === 'orchestrator') {
      this.items = this.items.filter((i) => {
        const gone = i.id && i.listed && !server.some((s) => s.id === i.id); // sent, or removed elsewhere
        if (gone && i.preview) URL.revokeObjectURL(i.preview);
        return !gone;
      });
      for (const i of this.items) if (i.id && server.some((s) => s.id === i.id)) i.listed = true;
    }
    const local = this.items.filter((i) => !(i.id && server.some((s) => s.id === i.id)));
    const shown = [
      ...server.map((s) => ({ ...s, preview: this.items.find((i) => i.id === s.id)?.preview })),
      ...local,
    ];
    clear(
      this.el,
      shown.map((a) => fileChip(a, { onRemove: () => this.remove(this.items.find((i) => i === a || (a.id && i.id === a.id)) ?? a) })),
    );
    this.el.hidden = !shown.length;
    this.onChange();
  }

  dispose() {
    this.unsubs.forEach((u) => u());
    if (this.store.view === this) this.store.view = null;
    if (!this.kept) this.clear();
  }
}
