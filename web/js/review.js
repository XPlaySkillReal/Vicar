// Your comments on lines of a diff, until you send them to the agent. Kept
// like drafts: over a look at something else and a reload of this tab.

import { draftText, keepText } from './drafts.js';
import { tr } from './i18n.js';

const key = (id) => `review:${id}`;

/** A line as it can be found again: what it says and where, on which side. */
export const lineKey = (file, line, commit = null) => [commit ?? '', file.path, line ? line.op : 'file', line?.n ?? '', line?.text ?? ''].join('\n');

export function notesOf(id) {
  try {
    return JSON.parse(draftText(key(id)) || '[]');
  } catch {
    return [];
  }
}

/** `text` empty: the comment goes. */
export function setNote(id, note, text) {
  const rest = notesOf(id).filter((n) => n.key !== note.key);
  const t = text.trim();
  if (t) rest.push({ ...note, note: t });
  keepText(key(id), rest.length ? JSON.stringify(rest) : '');
}

export const dropNotes = (id) => keepText(key(id), '');

/** The comments as one prompt, in the order of the files and lines. */
export function reviewPrompt(notes) {
  const sorted = [...notes].sort((a, b) => a.path.localeCompare(b.path) || (a.n ?? 0) - (b.n ?? 0));
  const items = sorted.map((c, i) => {
    const where = `${c.path}${c.n ? `:${c.n}` : ''}${c.op === '-' ? ` (${tr('removed line')})` : ''}${c.commit && !/^(turn|branch):/.test(c.commit) ? ` (commit ${c.commit})` : ''}`;
    const line = c.text?.trim() ? `\n   > ${c.text.trim().slice(0, 200)}` : '';
    return `${i + 1}. ${where}${line}\n   ${c.note.replace(/\n/g, '\n   ')}`;
  });
  return `${tr('I looked at your changes. Please take care of these comments:')}\n\n${items.join('\n\n')}`;
}
