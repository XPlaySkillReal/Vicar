// What a session is about, in a few words, to call it by instead of "Claude
// Code". Most agents write their own title for the conversation into the
// terminal's title; without one, the first prompt says it. A name someone gave
// the session goes first, unless it only repeats the agent or the folder.

import { parseChat } from '../../web/js/chat-parse.js';
import { harnessLabel } from '../orchestrator/harnesses.js';
import { isFullScreen, readPane } from './pane.js';

const MAX_WORDS = 4;
const MAX_CHARS = 44;
const READ_LINES = 400;
const SHELLS = ['sh', 'bash', 'zsh', 'fish', 'node', 'python', 'python3', 'tmux', 'ssh', 'terminal', 'agent', 'session', 'cli', 'code', 'new', 'untitled', 'conversation', 'chat'];

// Words a title should not end with.
const DANGLING = new Set(
  'and or of in on for with to the a an from by at as into und oder von vom im in am an auf für mit zu zum zur der die das den dem des ein eine einen einer aus bei als & + - – — |'.split(' '),
);
// Words of a prompt that do not tell what it is about.
const FILLER = new Set(
  (
    'a an the this that these those it its is are be was were i you we they my your our me us can could would should will please want need make makes made let do does did have has had to of in on at for with from by and or but so if then than as not no just also there here what how why when which who some all any more very now new hey hi hello ok okay yes thanks ' +
    'ich du er sie es wir ihr mir mich dir dich uns euch mein meine meinen dein deine unser der die das den dem des ein eine einen einem einer und oder aber dass ob wenn dann weil als wie wo was wer warum wieso ist sind war waren sein bin hat habe haben hatte wird werden wurde kann kannst können könnte soll sollen sollte will willst wollen möchte muss müssen darf mach mache machen macht bitte mal doch noch auch nur schon jetzt hier da dort so sehr ganz man nicht kein keine zu zum zur in im ins an am auf aus bei beim mit nach von vom für über unter um durch dieses diese dieser diesen folgendes danach alle alles etwas einfach hallo ja nein danke bzw'
  ).split(' '),
);

const flat = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
const words = (s) => String(s ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const folderOf = (cwd) => String(cwd ?? '').split('/').filter(Boolean).pop() ?? '';

/** Does a text say no more than which agent runs, or in which folder? */
export function isGeneric(text, { agent = '', cwd = '' } = {}) {
  const known = new Set([...words(agent), ...words(harnessLabel(agent)), ...words(folderOf(cwd)), ...SHELLS]);
  return words(text).every((w) => known.has(w) || /^\d+$/.test(w));
}

function cut(list) {
  const out = list.slice(0, MAX_WORDS);
  while (out.length > 1 && (DANGLING.has(out.at(-1).toLowerCase()) || out.join(' ').length > MAX_CHARS)) out.pop();
  const text = out.join(' ').replace(/[\s,;:.!?–—-]+$/, '');
  return text.length > MAX_CHARS ? text.slice(0, MAX_CHARS - 1) + '…' : text;
}

/** A few words from the title an agent gave its terminal, or null. */
export function topicFromTitle(title, about = {}) {
  let t = flat(title)
    .replace(/^[^\p{L}\p{N}~/"'„“(]+/u, '')
    .replace(/^(?:OC|OpenCode|Codex|Gemini|Copilot|pi)\s*[|:–—-]\s+/i, '')
    .replace(/^["'„“]+|["'“”]+$/g, '');
  // A path or user@host is the shell's title.
  if (!t || /^(?:~|\/|[A-Za-z]:\\)/.test(t) || /^[\w.-]+@[\w.-]+/.test(t) || isGeneric(t, about)) return null;
  return cut(t.split(' ')) || null;
}

/** A few telling words from a prompt, or null (commands, small talk). */
export function topicFromPrompt(prompt, about = {}) {
  let t = String(prompt ?? '');
  t = /<task>([\s\S]*?)(?:<\/task>|$)/.exec(t)?.[1] ?? t; // the Souffleur's structure
  if (/^\s*[/!]\w/.test(t)) return null;
  t = flat(t.replace(/```[\s\S]*?```/g, ' ').replace(/<[^>]*>/g, ' ').replace(/https?:\/\/\S+|(?:~|\.{0,2})?\/[\w./-]+/g, ' ').slice(0, 600));
  const telling = t
    .split(' ')
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => w.length > 1 && !FILLER.has(w.toLowerCase()));
  if (telling.length < 2 || isGeneric(telling.join(' '), about)) return null;
  const text = cut(telling);
  return text[0].toUpperCase() + text.slice(1);
}

/** "Claude Code Fix login": which agent, and what it is about. */
export function sessionLabel(session) {
  const what = session.topic ?? session.name;
  return `${session.agent ? harnessLabel(session.agent) : 'Agent'}${what ? ` ${what}` : ''}`;
}

/** Finds the first prompt of sessions whose agent writes no title. */
export class Topics {
  constructor({ fleet }) {
    this.fleet = fleet;
    this.found = new Map(); // session id -> { key, status, topic }
    fleet.topicOf = (machine, agent) => this.of(machine, agent);
    fleet.on('change', () => this.sync());
  }

  /** The topic to show, or null: then its name says it, or there is nothing yet. */
  of(machine, a) {
    if (!a.agent) return null;
    const about = { agent: a.agent, cwd: a.foreground_cwd ?? a.cwd };
    if (a.name && !isGeneric(a.name, about)) return null;
    const f = this.found.get(`${machine.id}/${a.pane_id}`);
    return topicFromTitle(a.terminal_title_stripped ?? a.terminal_title, about) ?? (f?.key === keyOf(a) ? f.topic : null);
  }

  sync() {
    const seen = new Set();
    for (const machine of this.fleet.list()) {
      for (const a of machine.snapshot?.agents ?? []) {
        if (!a.agent || this.fleet.hidden(machine.id, a.pane_id)) continue;
        const id = `${machine.id}/${a.pane_id}`;
        seen.add(id);
        const key = keyOf(a);
        const old = this.found.get(id);
        const f = old?.key === key ? old : { key, status: null, topic: null };
        this.found.set(id, f);
        const moved = f.status !== a.agent_status;
        f.status = a.agent_status;
        if (f.topic || !moved || machine.status !== 'online' || this.of(machine, a) || (a.name && !isGeneric(a.name, { agent: a.agent, cwd: a.cwd }))) continue;
        this.look(machine, a, f).catch(() => {});
      }
    }
    for (const id of this.found.keys()) if (!seen.has(id)) this.found.delete(id);
  }

  async look(machine, a, f) {
    const about = { agent: a.agent, cwd: a.foreground_cwd ?? a.cwd };
    const sent = machine.promptsFor?.(a.pane_id) ?? [];
    const screen = await readPane(machine, a.pane_id, { source: (await isFullScreen(machine, a.pane_id)) ? 'visible' : 'recent_unwrapped', lines: READ_LINES });
    const { blocks } = parseChat({ history: screen, agent: a.agent, prompts: sent });
    const prompts = [...blocks.filter((b) => b.kind === 'user' && !b.shell).map((b) => b.text), ...sent];
    for (const p of prompts) {
      f.topic = topicFromPrompt(p, about);
      if (f.topic) return this.fleet.scheduleChange();
    }
  }
}

/** A new conversation or another agent in the same pane is another topic. */
const keyOf = (a) => `${a.agent}|${a.agent_session?.value ?? ''}`;
