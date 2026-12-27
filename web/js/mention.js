// "@" in a message box: files of the project, and other threads. A file goes
// into the text as its path. A thread's conversation goes along as a file, so
// that it reaches every agent on every machine.

import { get } from './api.js';
import { matches, threadFields } from './find.js';
import { agentName, allThreads, folderName, threadTitle } from './store.js';
import { tr } from './i18n.js';

const MAX_THREADS = 4;
const MAX_TEXT = 200_000;

/** The "@…" the cursor stands behind: { from, query }, or null. */
export function mentionAt(text, caret) {
  const m = /(?:^|[\s(])@([^\s@]*)$/.exec(text.slice(0, caret));
  return m ? { from: caret - m[1].length - 1, query: m[1] } : null;
}

export const fileMention = (path) => (/\s/.test(path) ? `@"${path}"` : `@${path}`);

/** What fits: [{ label, note, icon, text } | { …, thread }]. `place`: { machine, cwd, thread? }. */
export async function findMentions({ machine, cwd, thread = null }, query) {
  const threads = query
    ? allThreads()
        .filter((t) => t.id !== thread && matches(query, threadFields(t)))
        .slice(0, MAX_THREADS)
        .map((t) => ({ label: threadTitle(t), note: `${agentName(t.agent)} · ${folderName(t.cwd)} · ${tr('its conversation goes along as a file')}`, icon: 'copy', thread: t }))
    : [];
  const { files } = cwd ? await get(`/api/files?${new URLSearchParams({ machine, cwd, q: query })}`).catch(() => ({ files: [] })) : { files: [] };
  return [...files.map((f) => ({ label: f.slice(f.lastIndexOf('/') + 1), note: f, icon: 'file', text: fileMention(f) })), ...threads];
}

/** What was said in a thread, as Markdown; the end of it when it is long. */
export function conversationText(thread, items) {
  const said = items.filter((i) => ['user', 'text', 'plan'].includes(i.type) && (i.show ?? i.text)?.trim() && !i.hidden).map((i) => `## ${i.type === 'user' ? 'User' : i.type === 'plan' ? 'Plan' : agentName(thread.agent)}\n\n${(i.show ?? i.text).trim()}`);
  if (!said.length) return null;
  const text = said.join('\n\n');
  return `# ${threadTitle(thread)}\n\nConversation with ${agentName(thread.agent)} in ${thread.cwd}\n\n${text.length > MAX_TEXT ? `…\n\n${text.slice(-MAX_TEXT)}` : text}\n`;
}

/** The file that goes along for a thread. */
export async function threadFile(t) {
  const { items } = await get(`/api/threads/${encodeURIComponent(t.id)}/items`);
  const text = conversationText(t, items);
  if (!text) throw new Error(tr('That conversation has nothing to read yet.'));
  const name = threadTitle(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'thread';
  return new File([text], `${name}.md`, { type: 'text/markdown' });
}

/** Messages of yours in a conversation, oldest first, for the arrow up. */
export function saidBefore(items) {
  const texts = items.filter((i) => i.type === 'user' && !i.implements && (i.source ?? 'user') === 'user').map((i) => (i.show ?? i.text ?? '').trim());
  return texts.filter((t, n) => t && t !== texts[n - 1]);
}
