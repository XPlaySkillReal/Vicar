// What an agent wants your OK for, in plain words instead of the raw call.
// For the card (views/ask-card.js) and, on the server, for notifications.

import { tr } from './i18n.js';

const DOES = { command: 'Run a command', edit: 'Change a file', read: 'Read a file', web: 'Open a web page', mcp: 'Use a tool', tool: 'Use a tool', search: 'Search', skill: 'Use a skill' };
/** The argument that says what a call is about, best first. */
const TELLING = ['question', 'query', 'q', 'prompt', 'message', 'text', 'description', 'url', 'command', 'path', 'file_path', 'title', 'name'];
const MAIN_MAX = 280;

/** "brain_ask" and "listFiles" as words. */
const spaced = (name) => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();

/** The arguments of a call, when the detail is that and nothing else. */
function argsIn(detail) {
  try {
    const args = JSON.parse(detail);
    return args && typeof args === 'object' && !Array.isArray(args) ? args : null;
  } catch {
    return null;
  }
}

/**
 * { does, main, code, why, facts, rest } of an approval:
 *   does   what it wants to do, as a short heading
 *   main   what it is about: the command (an agent may give only words of its own for it), the file, the question it asks a tool; `code` when that is code
 *   why    the agent's own words for a command
 *   facts  the arguments the card does not show yet, [[name, value]]
 *   rest   a detail that is not made of arguments
 */
export function askWords({ what, title = '', detail = '', path = null }) {
  const does = tr(DOES[what] ?? 'Use a tool');
  if (what === 'command') return { does, main: detail || title, code: Boolean(detail), why: detail && title !== detail ? title : '', facts: [], rest: '' };
  if (path) return { does, main: title || path, code: true, why: '', facts: title && !path.endsWith(title) ? [[tr('File'), path]] : [], rest: detail === title ? '' : detail };
  const [, server, tool] = /^(?:([\w.-]+): )?([\w./-]+)$/.exec(title) ?? [];
  // Without a server only a plain name: "src/a.js" is no tool.
  const isTool = tool && (server || (['mcp', 'tool'].includes(what) && /^[\w-]+$/.test(tool)));
  const args = argsIn(detail);
  const about = { does: isTool ? (server ? tr('Use “{tool}” from {server}', { tool: spaced(tool), server: spaced(server) }) : tr('Use “{tool}”', { tool: spaced(tool) })) : does, main: isTool ? '' : title, code: false, why: '', facts: [], rest: '' };
  if (!args) {
    if (detail === title) return about;
    return !about.main && detail.length <= MAIN_MAX && !detail.startsWith('{') ? { ...about, main: detail } : { ...about, rest: detail };
  }
  const facts = Object.entries(args).filter(([, v]) => v !== null && v !== '');
  if (!about.main) {
    const key = TELLING.find((k) => typeof args[k] === 'string' && args[k].trim());
    if (key) {
      about.main = args[key].trim();
      about.code = ['command', 'path', 'file_path', 'url'].includes(key);
      if (about.main.length > MAIN_MAX) about.main = `${about.main.slice(0, MAIN_MAX)}…`;
      else facts.splice(facts.findIndex(([k]) => k === key), 1);
    }
  }
  about.facts = facts.map(([k, v]) => [spaced(k), typeof v === 'string' ? v : typeof v === 'boolean' ? tr(v ? 'yes' : 'no') : JSON.stringify(v)]);
  return about;
}

/** What it is about for a notification, which has no details to unfold: at most two lines. */
export function askBrief(item) {
  const { main, facts, rest } = askWords(item);
  return (main || facts.map(([k, v]) => `${k}: ${v}`).join('\n') || rest).split('\n').filter(Boolean).slice(0, 2).join('\n');
}

/** The same in one line. */
export function askText(item) {
  const { does, main, why } = askWords(item);
  if (!item.what) return item.title || main || does;
  if (item.what === 'command') return why || main;
  return does === tr(DOES[item.what] ?? 'Use a tool') && main ? `${does}: ${main}` : does;
}

/** That line with what it is about, for one that is over. `about`: kept instead of the details (askNote in fleet/asks.js). */
export function askLine(item) {
  const text = askText(item);
  const about = item.about ?? askBrief(item).replace(/\n/g, ', ');
  return !about || text.includes(about) ? text : `${text}: ${about}`;
}
