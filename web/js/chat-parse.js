// Turns what a coding agent shows in its terminal (or Claude Code's
// transcript, rendered the same way) into blocks to lay out like a chat:
// prompts, answers, tool calls with their output, status lines. Pure
// functions, no DOM: the session view renders the blocks (chat-view.js).
//
// What is recognized: Claude Code (● ❯ ⎿ and its spinner line), Codex (• › └)
// and OpenCode (┃ prompts, $ commands). Anything else stays as it was, in a
// plain monospace block, so nothing is lost.

const RULE = /^\s*[─━]{12,}\s*$/;
const TITLED_RULE = /^\s*[─━]+\s+(\S.*?)\s+[─━]{3,}\s*$/;
const BOX_TOP = /^\s*╭/;
const BOX_BOTTOM = /^\s*╰/;
const AGENT = /^[●⏺•◦]\s(.*)$/;
const USER = /^[❯›](?:\s(.*))?$/;
const MENU_ITEM = /^\d+[.)]\s/;
const SHELL_IN = /^!\s(.+)$/;
// Claude's spinner line, while working ("✻ Frosting… (5m 54s)") and after ("✻ Worked for 2m 3s").
const SPINNER = /^[✻✶✳✢✽✺❋*·]\s+(\p{Lu}[\p{L}'’-]*(?:…|\.\.\.| for \d).*)$/u;
const RESULT = /^(\s{0,4})([⎿└])[\s\u00a0]*(.*)$/;
const OC_BAR = /^\s{0,3}┃(.*)$/;
// Block art (Claude Code's logo at the start): kept as it is.
const ART = /[▐▛▜▌▝▘▀▄█░▒▓]{2}/;

// Claude Code folds a run of tool calls into one line: "Read 2 files, ran 3 shell commands".
const SUMMARY =
  /^(?:Read|Reading|Searched|Searching|Ran|Running|Listed|Listing|Wrote|Writing|Edited|Editing|Updated|Fetched|Fetching|Created)\b[^.!?]*?(?:\b\d+\s+(?:files?|patterns?|shell commands?|commands?|director(?:y|ies)|lines?|URLs?|pages?|searches|queries|tools?|agents?)\b|ctrl\+o to expand)/i;
const CLAUDE_TOOL = /^([A-Z][\w]*(?: [A-Z][\w]*)*|[\w.@/-]+ - [\w.@/-]+ \(MCP\))\((.*)$/s;
const CODEX_TOOL = /^(Ran|Running|Explored|Exploring|Edited|Editing|Added|Deleted|Called|Calling|Read|Listed|Searched|Search|List|Viewed|Waited|Waiting|Updated Plan|Updated)\b\s*(.*)$/s;
const CODEX_STATUS = /^(?:Working|Thinking)\b.*(?:esc to interrupt|\(\d+[smh])/;

const TOOL_KIND = [
  [/^(Bash|Shell|Ran|Running|BashOutput|KillShell|Run)\b|^\$/, 'shell'],
  [/^(Update Todos|Updated Plan|TodoWrite|Plan)\b/, 'todo'],
  [/^(Update|Edit|Edited|Editing|MultiEdit|Write|Wrote|Writing|Added|Deleted|Create|Created|NotebookEdit)\b/, 'edit'],
  [/^(Search|Searched|Searching|Grep|Glob|Explored|Exploring|Find)\b/, 'search'],
  [/^(Read|Reading|Listed|Listing|List|View|Viewed|NotebookRead)\b/, 'read'],
  [/^(Fetch|Fetched|Fetching|Web ?Search|WebFetch)\b/, 'web'],
  [/^(Agent|Task)\b/, 'agent'],
  [/\(MCP\)$/, 'mcp'],
];

export function toolKind(name) {
  for (const [re, kind] of TOOL_KIND) if (re.test(name)) return kind;
  return 'tool';
}

/**
 * The blocks of a session view and the agent's own input area.
 * @param {object} p
 * @param {string} p.history   what scrolled off (plain text), or Claude's transcript
 * @param {string} p.screen    the visible screen, plain text
 * @param {'transcript'|'terminal'} [p.source]
 * @param {string} [p.agent]   herdr's agent kind: claude, codex, opencode, …
 * @returns {{blocks: object[], chrome: number}} `chrome`: the screen line where the input area starts
 */
export function parseChat({ history = '', screen = '', source = 'terminal', agent = '' }) {
  const screenLines = splitLines(screen);
  const chrome = chromeStart(screenLines, agent);
  const talk = screenLines.slice(0, chrome);
  let blocks;
  if (source === 'transcript') {
    // Two sources: the transcript (markdown as written) and the screen below it.
    const above = parseLines(splitLines(history), { markdown: true, agent });
    const below = parseLines(talk, { agent });
    // The screen may start in the middle of a message the transcript already has.
    const seen = above.slice(-3).map((b) => letters(blockText(b))).join(' ');
    while (below[0]?.cont && seen.includes(letters(blockText(below[0])).slice(-160))) below.shift();
    blocks = [...above, ...below];
  } else {
    // One terminal: what scrolled off continues on the screen.
    blocks = parseLines([...splitLines(history), ...talk], { agent });
  }
  return { blocks, chrome };
}

function letters(text) {
  return String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function blockText(b) {
  return [b.text, b.name, b.arg, b.out].filter(Boolean).join(' ');
}

function splitLines(text) {
  const s = String(text ?? '').replace(/\s+$/, '');
  return s ? s.split('\n') : [];
}

/**
 * Where the agent's own input area (and its dialogs) begins on the screen:
 * Claude Code draws a full-width rule above both; Codex (›) and OpenCode (┃)
 * end with their input line and a footer.
 */
export function chromeStart(lines, agent = '') {
  const rule = lines.findIndex((l) => RULE.test(l));
  if (rule >= 0) return rule;
  const filled = [];
  for (let i = lines.length - 1; i >= 0 && filled.length < 5; i--) if (lines[i].trim()) filled.push(i);
  for (const i of filled) {
    if (/^›(\s|$)/.test(lines[i])) return backToBlank(lines, i);
    if (agent === 'opencode' && OC_BAR.test(lines[i])) {
      let j = i;
      while (j > 0 && OC_BAR.test(lines[j - 1])) j--;
      return backToBlank(lines, j);
    }
  }
  return lines.length;
}

function backToBlank(lines, i) {
  while (i > 0 && !lines[i - 1].trim()) i--;
  return i;
}

/** Blocks from terminal lines (or the transcript's text, with `markdown`). */
export function parseLines(lines, { markdown = false, agent = '' } = {}) {
  const blocks = [];
  const oc = agent === 'opencode';
  let cur = null;
  let box = null;
  const close = () => {
    if (cur) blocks.push(...finish(cur, markdown));
    cur = null;
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (box) {
      box.lines.push(line);
      if (BOX_BOTTOM.test(line)) {
        blocks.push(rawBlock(box.lines));
        box = null;
      }
      continue;
    }
    if (!line.trim()) {
      if (cur) cur.lines.push('');
      continue;
    }
    const indent = line.length - line.trimStart().length;
    let m;
    if (ART.test(line)) {
      if (cur?.kind !== 'raw') {
        close();
        cur = { kind: 'raw', lines: [] };
      }
      cur.lines.push(line);
    } else if (BOX_TOP.test(line) && indent <= 2) {
      close();
      box = { lines: [line] };
      if (/╯\s*$/.test(line)) {
        blocks.push(rawBlock(box.lines));
        box = null;
      }
    } else if ((m = TITLED_RULE.exec(line)) && indent <= 1) {
      close();
      blocks.push(block({ kind: 'divider', text: m[1] }));
    } else if (RULE.test(line)) {
      close();
      blocks.push(block({ kind: 'divider', text: '' }));
    } else if (!indent && (m = AGENT.exec(line))) {
      close();
      cur = { kind: 'agent', head: m[1], codex: /[•◦]/.test(line[0]), lines: [], out: null };
    } else if (!indent && (m = USER.exec(line)) && !MENU_ITEM.test(m[1] ?? '')) {
      close();
      cur = { kind: 'user', lines: [m[1] ?? ''] };
    } else if (!indent && (m = SHELL_IN.exec(line))) {
      close();
      cur = { kind: 'user', shell: true, lines: [m[1]] };
    } else if (!indent && (m = SPINNER.exec(line))) {
      close();
      cur = { kind: 'status', head: m[1], lines: [], out: [] };
    } else if (oc && (m = OC_BAR.exec(line))) {
      if (cur?.kind !== 'ocbar') {
        close();
        cur = { kind: 'ocbar', lines: [] };
      }
      cur.lines.push(m[1].replace(/^ {1,2}/, ''));
    } else if (oc && (m = /^\s+(\$ .+|\+ Thought:.*|▣ .*)$/.exec(line))) {
      close();
      const t = m[1];
      if (t.startsWith('$ ')) cur = { kind: 'agent', head: null, oc: 'shell', arg: t.slice(2), lines: [], out: [] };
      else blocks.push(block({ kind: 'status', text: t.replace(/^[+▣]\s+/, ''), live: false, notes: [] }));
    } else if (cur && cur.kind !== 'raw' && cur.kind !== 'ocbar' && (m = RESULT.exec(line))) {
      cur.out = cur.out ?? [];
      cur.outIndent = m[0].length - m[3].length;
      cur.out.push(m[3]);
    } else if (cur && indent > 0 && cur.kind !== 'raw') {
      if (cur.out?.length) cur.out.push(line.slice(Math.min(indent, cur.outIndent ?? indent)));
      else cur.lines.push(line);
    } else if (!cur && indent > 0) {
      // The rest of a message whose start scrolled away (or OpenCode's
      // indented answers); deeper than a message is a tool's output.
      cur = indent >= 4 && !oc ? { kind: 'agent', head: null, lines: [], out: [line.trimStart()], outIndent: indent, cont: true } : { kind: 'agent', head: null, lines: [line], out: null, cont: !oc };
    } else if (cur?.kind === 'raw') {
      cur.lines.push(line);
    } else {
      close();
      cur = { kind: 'raw', lines: [line] };
    }
  }
  if (box) blocks.push(rawBlock(box.lines));
  close();
  return blocks;
}

function block(b) {
  const { key, ...rest } = b;
  return { ...rest, key: key ?? `${b.kind}\u0000${JSON.stringify(rest)}` };
}

function rawBlock(lines) {
  const l = trimBlank(lines);
  return block({ kind: 'raw', text: dedent(l).join('\n') });
}

function trimBlank(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a].trim()) a++;
  while (b > a && !lines[b - 1].trim()) b--;
  return lines.slice(a, b);
}

function dedent(lines) {
  const ind = lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length);
  const n = ind.length ? Math.min(...ind) : 0;
  return lines.map((l) => l.slice(Math.min(n, l.length - l.trimStart().length)));
}

/** A finished run of lines as blocks (a message can carry tool summaries inside). */
function finish(cur, markdown) {
  if (cur.kind === 'raw') return [rawBlock(cur.lines)];
  if (cur.kind === 'status') {
    const live = /…|\.\.\.|esc to interrupt/.test(cur.head);
    // Claude's tips under the spinner are noise; warnings are not.
    const notes = (cur.out ?? []).map((l) => l.trim()).filter((l) => /^[✘✗⚠]/.test(l));
    return [block({ kind: 'status', text: cur.head.replace(/\s*\(esc to interrupt\)/, ''), live, notes })];
  }
  if (cur.kind === 'ocbar') {
    const text = trimBlank(cur.lines).join('\n');
    if (/Permission required|Allow once|Reject/.test(text)) return [rawBlock(cur.lines)];
    return text.trim() ? [block({ kind: 'user', text })] : [];
  }
  if (cur.kind === 'user') {
    const lines = trimBlank([cur.lines[0], ...dedent(cur.lines.slice(1))]);
    const text = (markdown ? lines : reflow(lines)).join('\n');
    // A slash command's answer comes right under it.
    const out = cur.out?.length ? [toolBlock('', '', cur.out)] : [];
    return [block({ kind: 'user', text, shell: Boolean(cur.shell) }), ...out];
  }
  // An agent block: a tool call, a status line or text.
  const body = dedent(cur.lines);
  if (cur.oc === 'shell') return [toolBlock('$', cur.arg, cur.out)];
  if (cur.head !== null) {
    const head = cur.head;
    const blank = body.findIndex((l) => !l.trim());
    const firstPara = [head, ...(blank < 0 ? body : body.slice(0, blank))].map((l) => l.trim());
    const whole = cur.out ? [head, ...body].map((l) => l.trim()).filter(Boolean).join(' ') : firstPara.join(' ');
    let m;
    if (cur.codex && CODEX_STATUS.test(head)) return [block({ kind: 'status', text: head.replace(/\s*[•·]?\s*esc to interrupt\)?/, ')').replace(/\(\)$/, '').trim(), live: true, notes: [] })];
    if (!cur.codex && (m = /^Running\s+(.+)$/s.exec(whole)) && !SUMMARY.test(whole)) {
      // Claude Code's shell call while it runs; its output starts with the command again.
      const cmd = m[1].replace(/\s+/g, ' ').replace(/…$/, '');
      const out = (cur.out ?? []).slice();
      let echo = '';
      while (out.length && out[0].trim() && cmd.startsWith((echo ? echo + ' ' + out[0].trim() : out[0].trim().replace(/^\$ /, '')).replace(/…$/, ''))) {
        echo = echo ? echo + ' ' + out.shift().trim() : out.shift().trim().replace(/^\$ /, '');
      }
      return [toolBlock('Running', m[1], out)];
    }
    if (!cur.codex && /^\$ /.test(cur.out?.[0] ?? '')) {
      // Claude Code shows a running command by its description, the command below.
      return [toolBlock(whole.replace(/\s*·\s*\d+[smh](?: \d+[smh])?…?$/, ''), '', cur.out, { summary: true, kind: 'shell', running: /…$|· \d+[smh]/.test(whole) })];
    }
    if ((m = CLAUDE_TOOL.exec(whole)) && (cur.out || body.every((l) => l.trim()) || !body.length)) {
      const arg = m[2].replace(/\)\s*$/, '');
      return [toolBlock(m[1], arg, cur.out)];
    }
    if (!cur.codex && SUMMARY.test(whole) && whole.length < 200 && (cur.out || !body.some((l) => !l.trim()))) {
      return [toolBlock(whole.replace(/\s*\(ctrl\+o to expand\)/, ''), '', cur.out, { summary: true })];
    }
    if (cur.codex && (m = CODEX_TOOL.exec(whole)) && (cur.out || whole.length <= 100) && !/[.!?:]$/.test(whole)) {
      return [toolBlock(m[1], m[2], cur.out)];
    }
  }
  const lines = cur.head === null ? body : [cur.head, ...body];
  const out = textBlocks(trimBlank(lines), markdown);
  if (cur.out?.length) out.push(toolBlock('', '', cur.out));
  if (cur.cont) for (const b of out) b.cont = true;
  return out;
}

function toolBlock(name, arg, out, { summary = false, kind, running } = {}) {
  const lines = trimBlank(out ?? []);
  const error = /^(Error|error:)/.test(lines[0] ?? '');
  running ??= /^Running\b/.test(name) || /…$/.test(name) || /^Running…|^Waiting…/.test(lines[0] ?? '');
  return block({ kind: 'tool', name, arg: String(arg ?? '').trim(), tool: kind ?? toolKind(name || 'tool'), out: lines.join('\n'), error, running, summary });
}

/** Message text; Claude's folded tool summaries inside it become tool rows of their own. */
function textBlocks(lines, markdown) {
  const out = [];
  let para = [];
  let text = [];
  const flushText = () => {
    const t = trimBlank(text);
    if (t.length) out.push(block({ kind: 'text', text: (markdown ? t : reflow(t)).join('\n'), markdown }));
    text = [];
  };
  const flushPara = () => {
    const joined = para.map((l) => l.trim()).join(' ');
    if (!markdown && para.length && para.length <= 3 && SUMMARY.test(joined) && joined.length < 200) {
      flushText();
      out.push(toolBlock(joined.replace(/\s*\(ctrl\+o to expand\)/, ''), '', null, { summary: true }));
    } else {
      text.push(...para);
    }
    para = [];
  };
  for (const l of lines) {
    if (l.trim()) para.push(l);
    else {
      flushPara();
      text.push('');
    }
  }
  flushPara();
  flushText();
  return out;
}

const LIST_START = /^(\s*)([-*+•◦▪]|\d{1,3}[.)])\s+/;
const TABLE_ISH = /^\s*[│┃┌┐└┘├┤┬┴┼╭╮╰╯║╔╗╚╝|]/;

/**
 * Join the lines a terminal wrapped back into the lines that were written, so
 * the browser can wrap them to its own width. A line was wrapped when the next
 * word would not have fit on it.
 */
export function reflow(lines) {
  const width = Math.max(0, ...lines.map((l) => l.length));
  if (width < 30) return lines.slice();
  const out = [];
  let lastLen = 0;
  let contentCol = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    const prev = out.length ? out[out.length - 1] : null;
    const first = trimmed.split(/\s/)[0] ?? '';
    const joinable =
      prev !== null &&
      prev.trim() &&
      trimmed &&
      !LIST_START.test(line) &&
      !TABLE_ISH.test(line) &&
      !TABLE_ISH.test(prev) &&
      indent === contentCol &&
      lastLen + 1 + first.length > width;
    if (joinable) {
      out[out.length - 1] = prev + ' ' + trimmed;
    } else {
      out.push(line);
      const lm = LIST_START.exec(line);
      contentCol = lm ? lm[0].length : indent;
    }
    lastLen = line.length;
  }
  return out;
}

// --- markdown ------------------------------------------------------------------------

/**
 * Markdown blocks of a message: paragraphs, headings, lists, code, tables,
 * quotes and rules. Inline marks are left in the text (chat-view.js).
 */
export function markdownBlocks(text) {
  const lines = String(text).split('\n');
  const out = [];
  let i = 0;
  const para = [];
  const flush = () => {
    if (para.length) out.push({ t: 'p', text: para.join('\n') });
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    let m;
    if (!trimmed) {
      flush();
      i++;
    } else if ((m = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line))) {
      flush();
      const fence = m[1];
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) code.push(lines[i++]);
      i++;
      out.push({ t: 'code', lang: m[2], text: dedent(code).join('\n') });
    } else if ((m = /^(#{1,6})\s+(.*)$/.exec(trimmed))) {
      flush();
      out.push({ t: 'h', level: m[1].length, text: m[2].replace(/\s+#+$/, '') });
      i++;
    } else if (/^([-*_─])(\s*\1){2,}$/.test(trimmed)) {
      flush();
      out.push({ t: 'hr' });
      i++;
    } else if (/^\|.*\|$/.test(trimmed) && /^\|?\s*:?-{2,}/.test(lines[i + 1]?.trim() ?? '')) {
      flush();
      const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) rows.push(cells(lines[i++]));
      out.push({ t: 'table', head, rows });
    } else if (TABLE_ISH.test(line) && !/^\s*\|/.test(line)) {
      flush();
      const pre = [];
      while (i < lines.length && lines[i].trim() && TABLE_ISH.test(lines[i])) pre.push(lines[i++]);
      out.push({ t: 'pre', text: dedent(pre).join('\n') });
    } else if (/^>\s?/.test(trimmed)) {
      flush();
      const q = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push({ t: 'quote', blocks: markdownBlocks(q.join('\n')) });
    } else if (LIST_START.test(line)) {
      flush();
      const ordered = /\d/.test(LIST_START.exec(line)[2]);
      const base = LIST_START.exec(line)[1].length;
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        const lm = LIST_START.exec(l);
        if (lm && lm[1].length <= base + 1 && /\d/.test(lm[2]) === ordered) {
          items.push({ text: l.slice(lm[0].length), sub: [], n: ordered ? parseInt(lm[2], 10) : null });
          i++;
        } else if (lm && lm[1].length > base + 1 && items.length) {
          items.at(-1).sub.push(l);
          i++;
        } else if (l.trim() && /^\s+/.test(l) && items.length) {
          const last = items.at(-1);
          if (last.sub.length) last.sub.push(l);
          else last.text += '\n' + l.trim();
          i++;
        } else if (!l.trim() && LIST_START.test(lines[i + 1] ?? '') && LIST_START.exec(lines[i + 1])[1].length <= base + 1 && /\d/.test(LIST_START.exec(lines[i + 1])[2]) === ordered) {
          i++; // a loose list: blank lines between items
        } else break;
      }
      out.push({ t: ordered ? 'ol' : 'ul', start: items[0]?.n ?? 1, items: items.map((it) => ({ text: it.text, sub: it.sub.length ? markdownBlocks(dedent(it.sub).join('\n')) : [] })) });
    } else {
      para.push(trimmed);
      i++;
    }
  }
  flush();
  return out;
}

/** Inline pieces of a line: text, `code`, **bold**, *emphasis* and links. */
export function inlineTokens(text) {
  const re = /(`+)([^`]+?)\1|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])|(?<![\w/])(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  const out = [];
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ t: 'text', text: text.slice(last, m.index) });
    if (m[2] !== undefined) out.push({ t: 'code', text: m[2] });
    else if (m[3] !== undefined || m[4] !== undefined) out.push({ t: 'strong', text: m[3] ?? m[4] });
    else if (m[5] !== undefined) out.push({ t: 'link', text: m[5], href: m[6] });
    else if (m[7] !== undefined) out.push({ t: 'em', text: m[7] });
    else out.push({ t: 'link', text: m[8], href: m[8] });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ t: 'text', text: text.slice(last) });
  return out;
}
