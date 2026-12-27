// Claude Code draws in the terminal's alternate screen, so herdr keeps no
// scrollback for it: only the screen. The whole conversation is in Claude's
// own transcript, ~/.claude/projects/<folder>/<session id>.jsonl, and herdr
// reports that session id. A Transcript reads a window from the end of that
// file (here, or over Vicar's SSH connection), afterwards only what was
// added, and renders it about the way Claude shows it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shQuote, shWrap } from '../shell.js';

const SESSION_ID = /^[0-9a-f][0-9a-f-]{15,63}$/i;
const FIRST_WINDOW = 1 << 20; // bytes read from the end at first
const MAX_WINDOW = 64 << 20;
const RETRY_MS = 30000; // after "no transcript here"
const RESULT_LINES = 3; // of a tool's output, as Claude shows it folded

/** The Claude session behind an agent pane, if Vicar can read its transcript. */
export function transcriptRef(machine, agent) {
  const s = agent?.agent_session;
  if (agent?.agent !== 'claude' || s?.kind !== 'id' || !SESSION_ID.test(s.value ?? '')) return null;
  // A remote's agents run here too, and so do their transcripts.
  if (machine.def?.kind === 'local' || machine.def?.kind === 'remote') return { id: s.value, read: localTail };
  if (machine.def?.kind === 'ssh') return { id: s.value, read: (args) => sshTail(machine, args) };
  return null; // system ssh: no channel to run a command on
}

export class Transcript {
  constructor({ id, read }) {
    this.id = id;
    this.readTail = read;
    this.window = FIRST_WINDOW;
    this.reset();
  }

  reset() {
    this.round = (this.round ?? 0) + 1; // an answer to an earlier one no longer fits
    this.file = null;
    this.start = 0; // first byte read
    this.offset = 0; // next byte to read; always at a line start
    this.blocks = [];
    this.tools = new Map(); // tool_use id -> name, to fold results
    this.loaded = false;
    this.missingAt = 0;
    this.checkedAt = 0;
  }

  get available() {
    return this.loaded || Date.now() - this.missingAt > RETRY_MS;
  }

  /** Is there more before what is loaded? */
  get truncated() {
    return this.start > 0;
  }

  /** Read what was added (at most every `minGapMs`). False when there is no transcript. */
  refresh({ minGapMs = 0 } = {}) {
    if (this.pending) return this.pending;
    if (this.loaded && Date.now() - this.checkedAt < minGapMs) return Promise.resolve(true);
    this.pending = this.doRefresh().finally(() => (this.pending = null));
    return this.pending;
  }

  async doRefresh() {
    this.checkedAt = Date.now();
    const { round } = this;
    let r;
    try {
      r = await this.readTail({ id: this.id, file: this.file, from: this.loaded ? this.offset : -this.window });
    } catch {
      r = null;
    }
    if (this.round !== round) return this.doRefresh(); // asked for more meanwhile
    if (!r) {
      if (!this.loaded) this.missingAt = Date.now();
      return this.loaded;
    }
    if (this.loaded && (r.file !== this.file || r.size < this.offset)) {
      // Rewritten or replaced: start over.
      const window = this.window;
      this.reset();
      this.window = window;
      return this.doRefresh();
    }
    let data = r.data;
    let at = r.from;
    if (!this.loaded) {
      this.file = r.file;
      this.start = r.from;
      if (r.from > 0) {
        // The window starts inside a line.
        const nl = data.indexOf('\n');
        // ... and maybe inside a character, whose bytes come as one mark each.
        const torn = /^\ufffd{0,3}/.exec(data)[0].length;
        at += torn + Buffer.byteLength(data.slice(torn, nl + 1));
        data = nl < 0 ? '' : data.slice(nl + 1);
      }
      this.loaded = true;
    }
    // Only whole lines; a line still being written is read again next time.
    const end = data.lastIndexOf('\n');
    const whole = end < 0 ? '' : data.slice(0, end + 1);
    this.offset = at + Buffer.byteLength(whole);
    for (const line of whole.split('\n')) {
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      this.blocks.push(...entryBlocks(entry, this.tools));
    }
    return true;
  }

  /** Read further back next time. False when everything is loaded already. */
  grow() {
    if (!this.truncated || this.window >= MAX_WINDOW) return false;
    const window = Math.min(this.window * 4, MAX_WINDOW);
    this.reset();
    this.window = window;
    return true;
  }

  /**
   * The conversation as text: the blocks before `upTo`, at most `maxLines`
   * lines from the end. `more` says whether anything was left out.
   */
  render(upTo = this.blocks.length, maxLines = Infinity) {
    const lines = [];
    for (let i = 0; i < upTo; i++) {
      const b = this.blocks[i];
      if (i > 0 && !b.attached) lines.push('');
      lines.push(...b.lines);
    }
    const cut = Math.max(0, lines.length - maxLines);
    const shown = lines.slice(cut);
    while (shown.length && !shown[0].trim()) shown.shift();
    return { text: shown.join('\n'), more: cut > 0 || this.truncated };
  }

  /** The blocks from `from` on, as text. */
  renderFrom(from) {
    return this.blocks.slice(from).flatMap((b, i) => [...(i && !b.attached ? [''] : []), ...b.lines]).join('\n');
  }

  lineCount() {
    return this.blocks.reduce((n, b) => n + b.lines.length + (b.attached ? 0 : 1), 0);
  }

  /** Where the screen begins in the conversation; the blocks before it scrolled off. */
  above(screen) {
    return blocksAbove(this.blocks, screen);
  }
}

// --- reading ----------------------------------------------------------------------

function claudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/**
 * { file, size, age, from, data } of bytes from `from` (negative: that many from
 * the end), at most `max`, or null. `age`: ms since the file was written.
 */
async function localTail({ id, file, from, max = Infinity }) {
  if (!file) {
    const root = path.join(claudeHome(), 'projects');
    for (const d of await fs.promises.readdir(root).catch(() => [])) {
      const f = path.join(root, d, `${id}.jsonl`);
      if (fs.existsSync(f)) {
        file = f;
        break;
      }
    }
    if (!file) return null;
  }
  const { size, mtimeMs } = await fs.promises.stat(file).catch(() => ({ size: -1 }));
  if (size < 0) return null;
  const age = Math.max(0, Date.now() - mtimeMs);
  const start = from < 0 ? Math.max(0, size + from) : from;
  if (start >= size) return { file, size, age, from: start, data: '' };
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(size - start, max));
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    return { file, size, age, from: start, data: buf.subarray(0, bytesRead).toString('utf8') };
  } finally {
    await fh.close();
  }
}

async function sshTail(machine, { id, file, from, max = Infinity }) {
  const transport = machine.transport;
  if (!transport?.exec) return null;
  const script = [
    `f=${file ? shQuote(file) : "''"}`,
    `if [ -z "$f" ]; then for d in "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/; do [ -f "\${d}${id}.jsonl" ] && { f="\${d}${id}.jsonl"; break; }; done; fi`,
    '[ -n "$f" ] && [ -f "$f" ] || exit 3',
    `s=$(wc -c < "$f" | tr -d ' ')`,
    from < 0 ? `o=$(( s > ${-from} ? s - ${-from} : 0 ))` : `o=${from}`,
    // Its age by that machine's own clock (GNU stat, else BSD's).
    `m=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null || date +%s)`,
    `printf '%s %s %s %s\\n' "$s" "$o" "$(( $(date +%s) - m ))" "$f"`,
    `[ "$s" -gt "$o" ] && tail -c +$((o + 1)) "$f" | head -c ${Number.isFinite(max) ? `$(( s - o < ${max} ? s - o : ${max} ))` : '$((s - o))'}`,
    'exit 0',
  ].join('\n');
  const out = await transport.exec(shWrap(script), 20000);
  const nl = out.indexOf('\n');
  const m = /^(\d+) (\d+) (-?\d+) (.+)$/.exec(out.slice(0, nl));
  if (!m) return null;
  return { size: Number(m[1]), from: Number(m[2]), age: Math.max(0, Number(m[3]) * 1000), file: m[4], data: out.slice(nl + 1) };
}

// --- rendering --------------------------------------------------------------------

// Claude's own names in its view, where they differ from the tool's.
const SHOWN_AS = { Edit: 'Update', MultiEdit: 'Update', Grep: 'Search', Glob: 'Search', WebFetch: 'Fetch', WebSearch: 'Web Search', Task: 'Agent', TodoWrite: 'Update Todos' };

const ASK = 'AskUserQuestion';

/** Letters and digits only: how a line is recognized on the screen, whatever the markdown. */
export function lineKey(text) {
  return String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 48);
}

function block(marker, text, extra = {}) {
  const lines = String(text).replace(/\s+$/, '').split('\n');
  return { key: lineKey(lines[0]), lines: [marker + lines[0], ...lines.slice(1).map((l) => '  ' + l)], ...extra };
}

function folded(text, { error = false, max = RESULT_LINES } = {}) {
  const all = String(text).replace(/\s+$/, '').split('\n');
  while (all.length && !all[0].trim()) all.shift();
  if (!all.length) all.push('(No output)');
  const shown = all.slice(0, max).map((l) => (l.length > 240 ? l.slice(0, 239) + '…' : l));
  if (error) shown[0] = `Error: ${shown[0]}`;
  const lines = shown.map((l, i) => (i ? '     ' : '  ⎿  ') + l);
  if (all.length > max) lines.push(`     … +${all.length - max} lines`);
  return { key: '', lines, attached: true };
}

function partsText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? '[Image]' : '')).filter(Boolean).join('\n');
}

function tag(text, name) {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text);
  return m ? m[1].trim() : null;
}

// Claude Code wraps what was pasted (every longer prompt Vicar sends, too) in
// tags of its own; the words inside are the user's.
const PASTED = /\n*<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">\n*/g;
// What Claude Code itself puts into a user entry.
const INTERNAL = /^\s*<(?:system-reminder|task-notification|local-command-|command-|bash-|user-prompt-submit-hook)/;

function userText(text, { human = false } = {}) {
  const raw = String(text);
  const t = raw.replace(PASTED, (_all, _id, words, at) => (at ? '\n\n' : '') + words + '\n\n').trimEnd();
  if (!t.trim()) return [];
  if (t.length < raw.trimEnd().length && raw.trimStart().startsWith('<pasted_content')) return [block('❯ ', t)];
  if (t.trimStart().startsWith('<') && (!human || INTERNAL.test(t))) {
    const cmd = tag(t, 'command-name');
    if (cmd) return [block('❯ ', [cmd, tag(t, 'command-args')].filter(Boolean).join(' '))];
    const bash = tag(t, 'bash-input');
    if (bash !== null) return [block('! ', bash)];
    const out = tag(t, 'local-command-stdout') ?? tag(t, 'bash-stdout');
    const err = tag(t, 'local-command-stderr') ?? tag(t, 'bash-stderr');
    if (out || err) return [folded([out, err].filter(Boolean).join('\n'))];
    return []; // reminders and notices Claude does not show
  }
  return [block('❯ ', t)];
}

/**
 * What another Claude session sent this one, the way Claude Code shows it. It
 * comes as a hidden entry, or attached to a turn that was already running.
 */
function peerBlock(entry) {
  const text = entry.type === 'attachment' ? entry.attachment?.type === 'queued_command' && entry.attachment.prompt : entry.isMeta && entry.message?.content;
  const m = /<cross-session-message\b([^>]*)>\n?([\s\S]*?)\n?<\/cross-session-message>/.exec(partsText(text || ''));
  if (!m || !m[2].trim()) return null;
  const name = /\bfrom-name="([^"]*)"/.exec(m[1])?.[1] || 'Claude';
  return { ...block('› ', `Message from @${name}: ${m[2].trim()}`), key: lineKey(m[2].trim().split('\n')[0]) };
}

function relPath(p, cwd) {
  const s = String(p ?? '');
  return cwd && s.startsWith(cwd + '/') ? s.slice(cwd.length + 1) : s;
}

function toolLine(name, input = {}, cwd) {
  let shown = SHOWN_AS[name] ?? name;
  let arg;
  if (name.startsWith('mcp__')) {
    const [, server, ...tool] = name.split('__');
    shown = `${server} - ${tool.join('__')} (MCP)`;
  }
  switch (name) {
    case 'Bash':
      arg = input.command;
      break;
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      arg = relPath(input.file_path ?? input.notebook_path, cwd);
      break;
    case 'Grep':
    case 'Glob':
      arg = `pattern: "${input.pattern ?? ''}"` + (input.path ? `, path: "${relPath(input.path, cwd)}"` : '');
      break;
    case 'WebFetch':
      arg = input.url;
      break;
    case 'WebSearch':
      arg = input.query;
      break;
    case 'Task':
    case 'Agent':
      arg = input.description;
      break;
    case 'TodoWrite':
      arg = '';
      break;
    default:
      arg = Object.values(input).find((v) => typeof v === 'string') ?? '';
  }
  let a = String(arg ?? '').split('\n')[0];
  if (a.length > 160) a = a.slice(0, 159) + '…';
  return a ? `${shown}(${a})` : shown;
}

/**
 * Claude's questions and the answers, the way Claude Code shows them:
 *   ● Answered Claude's questions:
 *     ⎿  · Which colour? → Red
 */
function askedBlock(part, result, asked) {
  const questions = Array.isArray(result?.questions) ? result.questions : asked;
  const declined = part.is_error && /doesn't want to proceed|rejected/i.test(partsText(part.content));
  if (!Array.isArray(questions) || (part.is_error && !declined)) return null; // Claude asks again by itself
  const answers = result?.answers ?? {};
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const open = declined || !Object.keys(answers).length;
  const items = questions.map((x) => `· ${one(x.question)}${open ? ` (${(x.options ?? []).map((o) => one(o.label)).join(' / ')})` : ` → ${one(answers[x.question])}`}`);
  if (!declined && open) items.push(`● No response${result?.afkTimeoutMs ? ` after ${Math.round(result.afkTimeoutMs / 1000)}s` : ''} · continued without an answer`);
  const head = declined ? "Declined to answer Claude's questions:" : open ? 'Claude asked:' : "Answered Claude's questions:";
  // No key: the same line comes with every question, so it does not tell where the screen begins.
  return { key: '', lines: [`● ${head}`, ...items.map((l, i) => (i ? '     ' : '  ⎿  ') + l)] };
}

function resultLines(part, tools) {
  const name = tools.get(part.tool_use_id);
  const text = partsText(part.content);
  if (!part.is_error && name === 'Read') {
    const n = text.split('\n').length;
    return { key: '', lines: [`  ⎿  Read ${n} line${n === 1 ? '' : 's'}`], attached: true };
  }
  return folded(text, { error: Boolean(part.is_error) });
}

/** The blocks one transcript entry adds to the view. */
export function entryBlocks(entry, tools = new Map()) {
  if (!entry || entry.isSidechain) return [];
  if (entry.type === 'system') {
    return entry.subtype === 'compact_boundary' ? [{ key: '', lines: ['── Conversation compacted ──'] }] : [];
  }
  const content = entry.message?.content;
  const peer = peerBlock(entry);
  if (peer) return [peer];
  if (entry.type === 'user') {
    if (entry.isMeta || entry.isCompactSummary || entry.isVisibleInTranscriptOnly) return [];
    const human = entry.origin?.kind === 'human';
    if (typeof content === 'string') return userText(content, { human });
    if (!Array.isArray(content)) return [];
    const out = [];
    const text = content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    if (text) out.push(...userText(text, { human }));
    for (const p of content) {
      if (p.type !== 'tool_result') continue;
      if (tools.get(p.tool_use_id) === ASK || entry.toolUseResult?.questions) {
        const b = askedBlock(p, entry.toolUseResult, tools.get(`${p.tool_use_id} asked`));
        if (b) out.push(b);
      } else out.push(resultLines(p, tools));
    }
    return out;
  }
  if (entry.type === 'assistant' && Array.isArray(content)) {
    const out = [];
    for (const p of content) {
      if (p.type === 'text' && p.text?.trim()) out.push(block('● ', p.text));
      else if (p.type === 'tool_use') {
        tools.set(p.id, p.name);
        if (p.name === ASK) {
          // Shown once it is answered; until then the question card has it.
          tools.set(`${p.id} asked`, p.input?.questions);
          continue;
        }
        out.push(block('● ', toolLine(p.name, p.input, entry.cwd)));
      }
    }
    return out;
  }
  return [];
}

/**
 * Index of the block the screen starts with: its first prompt (❯),
 * message (●) or message from another session (›) that matches one, searched from the end. Below the
 * input box's rule nothing is conversation. All of them when none matches.
 */
export function blocksAbove(blocks, screen) {
  const short = []; // "● OK": too little to search for, but it can stand right before what is found
  const before = (i) => {
    for (const key of short.reverse()) {
      let j = i;
      while (j > 0 && !blocks[j - 1].key) j--; // tool output in between
      if (blocks[j - 1]?.key !== key) break;
      i = j - 1;
    }
    return i;
  };
  for (const raw of String(screen).split('\n')) {
    const line = raw.trimEnd();
    if (/^\s*─{10,}/.test(line)) break;
    const m = /^([❯●›])\s+(.+)$/.exec(line);
    if (!m) continue;
    // Claude Code shortens the other session's name, so only its words count.
    const key = lineKey(m[1] === '›' ? m[2].replace(/^Message from @.+?:\s+/, '') : m[2]);
    if (key.length < 6) {
      if (key) short.push(key);
      continue;
    }
    for (let i = blocks.length - 1; i >= 0; i--) {
      const k = blocks[i].key;
      const n = Math.min(k.length, key.length);
      if (n >= 6 && k.slice(0, n) === key.slice(0, n)) return before(i);
    }
  }
  return before(blocks.length);
}
