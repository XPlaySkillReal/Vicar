// What you have typed and attached but not sent yet, per composer: a session
// id, or 'orchestrator'. Looking at something else in between keeps it. Text
// also survives a reload of this tab; files (already uploaded) do not.

const PREFIX = 'vicar.draft.';
const texts = new Map();
const files = new Map();

const storage = () => {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null; // storage is blocked
  }
};

export function draftText(id) {
  return texts.get(id) ?? storage()?.getItem(PREFIX + id) ?? '';
}

export function keepText(id, text) {
  if (text) texts.set(id, text);
  else texts.delete(id);
  try {
    if (text) storage()?.setItem(PREFIX + id, text);
    else storage()?.removeItem(PREFIX + id);
  } catch {
    /* storage is full: kept in the page only */
  }
}

/** The files attached in a session's composer; `view` is the tray that shows them now. */
export function draftFiles(id) {
  if (!files.has(id)) files.set(id, { items: [], uploads: new Set(), view: null });
  return files.get(id);
}

/** The session is gone, and its next one may get the same id. */
export function dropDraft(id) {
  keepText(id, '');
  for (const i of files.get(id)?.items ?? []) if (i.preview) URL.revokeObjectURL(i.preview);
  files.delete(id);
}

/** Drop drafts of sessions that are no longer there; a machine that is away keeps its own. */
export function pruneDrafts(tree) {
  const there = new Set(tree.flatMap((m) => (m.workspaces ?? []).flatMap((w) => w.panes.map((p) => p.id))));
  const online = new Set(tree.filter((m) => m.status === 'online').map((m) => m.id));
  for (const id of new Set([...texts.keys(), ...files.keys()])) {
    const session = id.replace(/^review:/, ''); // comments on its changes (review.js)
    if (online.has(session.split('/')[0]) && !there.has(session)) dropDraft(id);
  }
}
