// Turns what a coding agent shows in its terminal (or Claude Code's
// transcript, rendered the same way) into blocks to lay out like a chat:
// prompts, answers, tool calls with their output, status lines. Pure
// functions, no DOM: the session view renders the blocks (chat-view.js).
//
// It knows the marks most agents draw rather than each agent: ● • ✦ ⛬ and
// the like before a message or a tool call, ❯ › > before a prompt, ⎿ └ before
// a tool's output, rounded boxes around tool calls (Gemini-style), spinner
// lines, and the input area at the bottom. Some agents need a little more:
// Claude Code (its folded tool runs), Codex, OpenCode and Kilo (┃ blocks,
// → ✱ tool lines). Prompts sent through Vicar are recognized by their text,
// however an agent draws them. Plain prose without marks becomes text;
// anything else stays as it was, in a monospace block, so nothing is lost.

const RULE = /^\s*[─━]{12,}\s*$/;
const TITLED_RULE = /^\s*[─━]+\s+(\S.*?)\s+[─━]{3,}\s*$/;
const BOX_TOP = /^\s*╭/;
const BOX_BOTTOM = /^\s*╰/;
const AGENT = /^[●⏺•◦✦⛬◆⬢○◉]\s(.*)$/;
// ❯ (Claude Code), › (Codex), > (Gemini-style agents, only with text after it).
const USER = /^(?:[❯›]|>(?=\s+\S))(?:\s+(.*))?$/;
// What another Claude session sent this one, by itself (Claude Code: "› Message from @name: …").
const PEER = /^Message from @(.+?):\s+([\s\S]*)$/;
const MENU_ITEM = /^\d+[.)]\s/;
const SHELL_IN = /^!\s(.+)$/;
// Claude's spinner line, while working ("✻ Frosting… (5m 54s)") and after ("✻ Worked for 2m 3s").
const SPINNER = /^[✻✶✳✢✽✺❋*·]\s+(\p{Lu}[\p{L}'’-]*(?:…|\.\.\.| for \d).*)$/u;
const RESULT = /^(\s{0,4})([⎿└↳])[\s\u00a0]*(.*)$/;
// Any agent's spinner, or a line telling how to stop the work.
const BUSY = /^\s{0,2}(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷⠁⠂⠄⡀⢀⠠⠐⠈◐◓◑◒]\s+(\S.*)|(\S.*\b(?:esc|ctrl\+c) to (?:cancel|interrupt|stop)\b.*))$/i;
// Where the agent explains its keys: the last lines of its input area.
const FOOTER = /\? for (?:shortcuts|help)|\bshift\+tab\b|\bctrl\+[a-z] (?:to |commands|for )|context left|% context|\btab (?:agents|to)\b|\bfor shortcuts\b|accept edits|auto-accept|\bno sandbox\b/i;
const OC_BAR = /^\s{0,3}┃(.*)$/;
// Block art (Claude Code's logo at the start): kept as it is.
const ART = /[▐▛▜▌▝▘▀▄█░▒▓]{2}/;

// Claude Code folds a run of tool calls into one line: "Read 2 files, ran 3 shell commands".
const SUMMARY =
  /^(?:Read|Reading|Searched|Searching|Ran|Running|Listed|Listing|Wrote|Writing|Edited|Editing|Updated|Fetched|Fetching|Created)\b[^.!?]*?(?:\b\d+\s+(?:files?|patterns?|shell commands?|commands?|director(?:y|ies)|lines?|URLs?|pages?|searches|queries|tools?|agents?)\b|ctrl\+o to expand)/i;
const CLAUDE_TOOL = /^([A-Z][\w]*(?: [A-Z][\w]*)*|[\w.@/-]+ - [\w.@/-]+ \(MCP\))\((.*)$/s;
// A tool call told by its verb or name, the way most agents write it:
// "Ran npm test", "Explored 2 files (…)", "ReadFile src/app.js".
const VERB_TOOL =
  /^(Ran|Running|Explored|Exploring|Edited|Editing|Added|Deleted|Called|Calling|Read|Reading|Listed|Listing|Searched|Searching|Search|List|Viewed|Waited|Waiting|Updated Plan|Updated|Wrote|Writing|Created|Creating|Fetched|Fetching|Executed|Executing|Applied|Patched|Shell|Bash|Edit|Write|Glob|Grep|Fetch|ReadFile|WriteFile|ReadFolder|ReadManyFiles|FindFiles|SearchText|WebFetch|GoogleSearch|WebSearch|Task|TodoWrite|Todo)\b\s*(.*)$/s;
const THOUGHT = /^(?:Thought|Thinking|Reasoned|Reasoning)\b/;
const CODEX_STATUS = /^(?:Working|Thinking)\b.*(?:esc to interrupt|\(\d+[smh])/;

const TOOL_KIND = [
  [/^(Bash|Shell|Ran|Running|BashOutput|KillShell|Run|Execute[ds]?|Executing)\b|^\$/i, 'shell'],
  [/^(Update Todos|Updated Plan|TodoWrite|Todo|Plan)\b/i, 'todo'],
  [/^(Update|Edit|Edited|Editing|MultiEdit|Write|Wrote|Writing|WriteFile|Added|Deleted|Create|Created|Creating|NotebookEdit|Applied|Patch|Patched)\b|^←/i, 'edit'],
  [/^(Search|Searched|Searching|Grep|Glob|Explored|Exploring|Find|FindFiles|SearchText)\b|^✱/i, 'search'],
  [/^(Read|Reading|ReadFile|ReadFolder|ReadManyFiles|Listed|Listing|List|View|Viewed|NotebookRead)\b|^→/i, 'read'],
  [/^(Fetch|Fetched|Fetching|Web ?Search|WebFetch|GoogleSearch)\b|^%/i, 'web'],
  [/^(Agent|Task)\b/i, 'agent'],
  [/\(MCP\)$|^Called\b.*\bMCP\b|^Calling\b/i, 'mcp'],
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
 * @param {string[]} [p.prompts] what Vicar sent this agent, to find on the screen
 * @param {string} [p.below] what the transcript has from the top of the screen on, sent while a speech bubble covers it
 * @returns {{blocks: object[], chrome: number}} `chrome`: the screen line where the input area starts
 */
export function parseChat({ history = '', screen = '', source = 'terminal', agent = '', prompts = [], below: whole = '' }) {
  let screenLines = splitLines(screen);
  // What the companion says covers the end of some lines.
  const bubble = agent === 'claude' ? speechBubble(screenLines) : null;
  if (bubble) screenLines = trimBubble(screenLines, bubble);
  // A figure beside the input area is not part of anything said.
  const side = sideColumn(screenLines);
  if (side) screenLines = trimSide(screenLines, side);
  const chrome = chromeStart(screenLines, agent);
  let talk = screenLines.slice(0, chrome);
  const opts = { agent, prompts };
  let blocks;
  if (source === 'transcript') {
    // Two sources: the transcript (markdown as written) and the screen below it.
    const above = [...parseTranscript(history, opts)];
    // The screen may start in the middle of a message the transcript already has.
    const top = middleOf(talk, Boolean(bubble));
    const have = letters(above.slice(-3).map(blockText).join(' '));
    if (top.within(have)) talk = talk.slice(top.end);
    else talk = cutPrompt(talk, prompts, above);
    const below = parseLines(talk, opts);
    const seen = above.slice(-3).map((b) => letters(blockText(b))).join(' ');
    while (below[0]?.cont && seen.includes(letters(blockText(below[0])).slice(-160))) below.shift();
    blocks = [...above, ...(bubble && whole ? uncovered(below, parseLines(splitLines(whole), { ...opts, markdown: true })) : below)];
  } else {
    // One terminal: what scrolled off continues on the screen.
    const before = [];
    if (!history.trim()) talk = cutPrompt(talk, prompts, before);
    blocks = [...before, ...parseLines([...splitLines(history), ...talk], opts)];
  }
  return { blocks, chrome, side, bubble };
}

let lastTranscript = null; // { key, blocks }

/** The transcript's blocks. A working agent redraws its screen all the time, while what is above stays the same: parsed once. */
function parseTranscript(history, opts) {
  const key = JSON.stringify([opts.agent, opts.prompts, history]);
  if (lastTranscript?.key !== key) lastTranscript = { key, blocks: parseLines(splitLines(history), { ...opts, markdown: true }) };
  return lastTranscript.blocks;
}

/** The lines at the top of the screen that belong to something that began above it. */
function middleOf(lines, covered = false) {
  let end = 0;
  while (end < lines.length && (!lines[end].trim() || /^\s{2}/.test(lines[end]))) end++;
  const parts = [[]];
  for (const l of lines.slice(0, end)) {
    if (OMITTED.test(l)) parts.push([]);
    else parts.at(-1).push(l);
    if (covered) parts.push([]); // a line may lack its end: each for itself
  }
  const keys = parts.map((p) => letters(p.join(' '))).filter(Boolean);
  return { end, size: keys.join('').length, within: (text) => keys.length > 0 && keys.every((k) => text.includes(k)) };
}

// Claude Code leaves out the middle of a very long prompt: "──── (123 lines hidden) ────".
const OMITTED = /^\s*─{2,}\s+(\(\d+ lines hidden\))\s+─{2,}\s*$/;

/** The end of a long prompt Vicar sent, at the top of the screen: shown as that prompt, not as the agent's words. */
function cutPrompt(lines, prompts, blocks) {
  const { end, size, within } = middleOf(lines);
  if (size < 12) return lines;
  const text = (prompts ?? []).findLast((p) => within(letters(p)));
  if (text === undefined) return lines;
  const b = block({ kind: 'user', text: String(text).trim(), shell: false });
  if (!blocks.slice(-3).some((x) => x.key === b.key)) blocks.push(b);
  return lines.slice(end);
}

/**
 * What Claude Code's companion says now and then: a box at the right, drawn
 * over the last lines of the conversation. Returns { from, cols } (row from+i
 * belongs to it from column cols[i] on), or null. A box in an answer is
 * something else: nothing is said beside it, and it stands at the left.
 */
export function speechBubble(lines) {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
    const top = /╭(─{4,42})╮\s*$/.exec(lines[i]);
    if (!top || top.index < 8) continue;
    const width = top[1].length;
    const cols = [top.index];
    for (let j = i + 1; j < lines.length && cols.length < 14; j++) {
      const end = /╰(─{4,42})╯\s*$/.exec(lines[j]);
      // Wide characters (emoji) count as one here, so the columns can be off a little.
      const row = end ?? /│([^│]*)│\s*$/.exec(lines[j]);
      if (!row || Math.abs(row[1].length - width) > 3 || Math.abs(row.index - top.index) > 6) break;
      cols.push(row.index);
      if (!end) continue;
      const beside = cols.map((c, k) => lines[i + k].slice(0, c));
      if (cols.length < 3 || beside.some((l) => /[│╭╮╰╯┌┐└┘├┤]/.test(l))) break;
      const bubble = { from: i, cols };
      if (beside.some((l) => l.trim()) || sideColumn(trimBubble(lines, bubble))) return bubble;
      break;
    }
  }
  return null;
}

/** The lines without the speech bubble; what it covered is missing. */
export function trimBubble(lines, bubble) {
  return lines.map((l, i) => (bubble.cols[i - bubble.from] === undefined ? l : l.slice(0, bubble.cols[i - bubble.from]).replace(/\s+$/, '')));
}

/** Messages the bubble covers in part, whole again from the transcript. */
function uncovered(blocks, whole) {
  let next = 0;
  return blocks.map((b) => {
    if (b.kind !== 'text' && b.kind !== 'user') return b;
    const key = letters(b.text).slice(0, 12);
    if (!key) return b;
    const at = whole.findIndex((w, i) => i >= next && w.kind === b.kind && letters(w.text).startsWith(key));
    if (at < 0) return b;
    next = at + 1;
    return whole[at];
  });
}

// A rule of the input box, maybe with something right of it.
const RULE_ROW = /^(\s*[─━]{12,})(?:\s+(\S.*?))?\s*$/;

/**
 * Claude Code's companion (/buddy): a small figure, its name below, in a
 * column right of the input area. The input box's rules then end early and
 * the figure's rows follow them; on the rows of the hint line, the input and
 * the keys too. Returns { col, from, to } (rows from..to-1 carry it from
 * column col on), or null.
 */
export function sideColumn(lines) {
  const rows = [];
  for (let i = Math.max(0, lines.length - 20); i < lines.length; i++) {
    const m = RULE_ROW.exec(lines[i]);
    if (m && !/[─━]{3,}/.test(m[2] ?? '')) rows.push({ i, col: m[1].length, side: m[2] ?? '' });
  }
  for (let r = rows.length - 1; r > 0; r--) {
    const top = rows[r - 1];
    const bottom = rows[r];
    if (bottom.i - top.i > 10 || !lines.slice(top.i + 1, bottom.i).some((l) => /^\s*[❯>›]/.test(l))) continue;
    const marked = [top, bottom].filter((x) => x.side);
    if (!marked.length) return null; // a plain input box
    const col = Math.min(...marked.map((x) => x.col));
    // The hint line above the box shares the row; a taller figure, or what
    // it says, reaches higher, apart from the conversation by a gap.
    let from = Math.max(0, top.i - 1);
    for (let n = 0; n < 4 && from > 0; n++) {
      const l = lines[from - 1];
      const left = l.slice(0, col);
      const right = l.slice(col).trim();
      if (!right || right.length > 48 || (left.trim() && !/\s{2,}$/.test(left))) break;
      from -= 1;
    }
    return { col, from, to: lines.length };
  }
  return null;
}

/** The lines without what stands in that column. */
export function trimSide(lines, side) {
  return lines.map((l, i) => (i >= side.from && i < side.to ? l.slice(0, side.col).replace(/\s+$/, '') : l));
}

/** A screen without Claude Code's companion: neither the figure nor what it says. */
export function withoutCompanion(text) {
  let lines = String(text ?? '').replace(/\r/g, '').split('\n');
  const bubble = speechBubble(lines);
  if (bubble) lines = trimBubble(lines, bubble);
  const side = sideColumn(lines);
  return (side ? trimSide(lines, side) : lines).join('\n');
}

function letters(text) {
  return String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function blockText(b) {
  return [b.text, b.name, b.arg, b.out, ...(b.items ?? []).flatMap((x) => [x.q, x.a])].filter(Boolean).join(' ');
}

function splitLines(text) {
  const s = String(text ?? '').replace(/\s+$/, '');
  return s ? s.split('\n') : [];
}

const OC_FAMILY = new Set(['opencode', 'kilo']);

/**
 * Where the agent's own input area (and its dialogs) begins on the screen.
 * Claude Code and Antigravity put the input line between two full-width
 * rules, and a dialog under one; Gemini-style agents draw a box; Codex ends
 * with its › line, OpenCode with a ┃ block; most end with a line of keys.
 */
export function chromeStart(lines, agent = '') {
  const rules = [];
  lines.forEach((l, i) => RULE.test(l) && rules.push(i));
  if (rules.length) {
    const last = rules.at(-1);
    const prev = rules.at(-2);
    if (prev !== undefined && last - prev <= 10 && lines.slice(prev + 1, last).some((l) => /^\s*[❯>›]/.test(l))) return hintLine(lines, prev, agent);
    const after = lines.slice(last + 1);
    if (after.length <= 30 && !after.some((l) => AGENT.test(l))) return last;
  }
  const filled = [];
  for (let i = lines.length - 1; i >= 0 && filled.length < 6; i--) if (lines[i].trim()) filled.push(i);
  for (const i of filled) {
    if (/^›(?:\s|$)(?!Message from @)/.test(lines[i])) return backToBlank(lines, i);
    if (OC_FAMILY.has(agent) && OC_BAR.test(lines[i])) {
      let j = i;
      while (j > 0 && OC_BAR.test(lines[j - 1])) j--;
      return backToBlank(lines, j);
    }
    if (BOX_BOTTOM.test(lines[i])) {
      let top = i;
      while (top > 0 && !BOX_TOP.test(lines[top])) top--;
      if (BOX_TOP.test(lines[top]) && i - top <= 8 && lines.slice(top, i).some((l) => /│\s*[>›❯*!]\s|│\s*>\s*$|Type your message/i.test(l))) return backToBlank(lines, top);
    }
  }
  // At least the lines with the keys.
  let k = lines.length;
  while (k > 0 && (FOOTER.test(lines[k - 1]) || !lines[k - 1].trim()) && lines.length - k < 4) k--;
  return k < lines.length && lines.slice(k).some((l) => FOOTER.test(l)) ? k : lines.length;
}

/**
 * Claude Code keeps the line right above its input box for notices ("✔
 * Update installed · /restart to apply"), right-aligned: part of the input
 * area, not of the conversation. Other agents: only a line far to the right.
 */
function hintLine(lines, top, agent) {
  const above = lines[top - 1];
  if (!above?.trim()) return top;
  const indent = above.length - above.trimStart().length;
  return agent === 'claude' || indent >= 20 ? top - 1 : top;
}

function backToBlank(lines, i) {
  while (i > 0 && !lines[i - 1].trim()) i--;
  return i;
}

/** What a line says without its marks and borders, letters and digits only. */
function lineLetters(line) {
  return letters(line.replace(/^[\s┃│▌▎|>›❯●•*+-]+/, '').replace(/[│┃]\s*$/, ''));
}

/**
 * Where the prompts Vicar sent appear: start line -> { end, text }. A prompt
 * is found by its text from its first line on, through as many lines as it
 * fills, whatever marks or borders an agent puts around it.
 */
function findPrompts(lines, prompts) {
  const found = new Map();
  const known = new Map();
  for (const p of prompts ?? []) {
    const key = letters(p);
    if (key.length < 4) continue;
    const head = key.slice(0, 8);
    if (!known.has(head)) known.set(head, []);
    known.get(head).push({ key, text: String(p).trim() });
  }
  if (!known.size) return found;
  for (let i = 0; i < lines.length; i++) {
    const k = lineLetters(lines[i]);
    if (k.length < 4) continue;
    for (const p of known.get(k.slice(0, 8)) ?? []) {
      if (!p.key.startsWith(k) || k.length < Math.min(10, p.key.length)) continue;
      let acc = k;
      let j = i + 1;
      let end = j;
      let gap = false;
      while (j < lines.length && acc.length < p.key.length) {
        if (OMITTED.test(lines[j])) {
          gap = true;
          j++;
          continue;
        }
        const n = lineLetters(lines[j]);
        if (!n) {
          // A blank line or a bare border inside the prompt.
          j++;
          continue;
        }
        // After a left out middle it goes on further down in the prompt.
        const at = gap ? p.key.indexOf(n, acc.length) : acc.length;
        if (at < 0 || !p.key.startsWith(n, at)) break;
        acc = p.key.slice(0, at + n.length);
        gap = false;
        end = ++j;
      }
      found.set(i, { end, text: p.text });
      i = end - 1;
      break;
    }
  }
  return found;
}

/** Blocks from terminal lines (or the transcript's text, with `markdown`). */
export function parseLines(lines, { markdown = false, agent = '', prompts = [] } = {}) {
  const blocks = [];
  const oc = OC_FAMILY.has(agent);
  const sent = findPrompts(lines, prompts);
  let cur = null;
  let box = null;
  const close = () => {
    if (cur) blocks.push(...finish(cur, markdown));
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const p = !box && sent.get(i);
    if (p) {
      close();
      blocks.push(block({ kind: 'user', text: p.text, shell: false }));
      i = p.end - 1;
      continue;
    }
    const line = lines[i].replace(/\s+$/, '');
    if (box) {
      box.lines.push(line);
      if (BOX_BOTTOM.test(line)) {
        blocks.push(...boxBlocks(box.lines));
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
    } else if (cur?.kind === 'user' && (m = OMITTED.exec(line))) {
      cur.lines.push('', `  … ${m[1]}`, '');
    } else if ((m = TITLED_RULE.exec(line)) && indent <= 1) {
      close();
      blocks.push(block({ kind: 'divider', text: m[1] }));
    } else if (RULE.test(line)) {
      close();
      blocks.push(block({ kind: 'divider', text: '' }));
    } else if (indent <= 1 && (m = AGENT.exec(line.trimStart()))) {
      close();
      cur = { kind: 'agent', head: m[1], mark: line.trimStart()[0], lines: [], out: null };
    } else if (indent <= 1 && (m = USER.exec(line.trimStart())) && !MENU_ITEM.test(m[1] ?? '')) {
      close();
      cur = { kind: 'user', mark: line.trimStart()[0], lines: [m[1] ?? ''] };
    } else if (!indent && (m = SHELL_IN.exec(line))) {
      close();
      cur = { kind: 'user', shell: true, lines: [m[1]] };
    } else if (!indent && (m = SPINNER.exec(line))) {
      close();
      cur = { kind: 'status', head: m[1], lines: [], out: [] };
    } else if ((m = BUSY.exec(line))) {
      close();
      blocks.push(block({ kind: 'status', text: (m[1] ?? m[2]).replace(/\s*\(?\s*(?:esc|ctrl\+c) to (?:cancel|interrupt|stop)\b[^)]*\)?/i, '').trim(), live: true, notes: [] }));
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
    } else if (oc && (m = /^\s{2,8}([→←✱%⚙◈✎#⇣⇡])\s+(\S+)\s*(.*)$/.exec(line))) {
      // OpenCode's tool lines: "→ Read README.md", "✱ Glob "*.js" (1 match)".
      close();
      blocks.push(toolBlock(m[2], m[3], null, { kind: toolKind(m[2]) === 'tool' ? toolKind(m[1]) : undefined }));
    } else if (cur && cur.kind !== 'raw' && cur.kind !== 'ocbar' && (m = RESULT.exec(line))) {
      cur.out = cur.out ?? [];
      cur.outIndent = m[0].length - m[3].length;
      cur.out.push(m[3]);
    } else if (cur && indent > 0 && cur.kind !== 'raw') {
      if (cur.out?.length) cur.out.push(line.slice(Math.min(indent, cur.outIndent ?? indent)));
      else cur.lines.push(line);
    } else if (!cur && indent > 0) {
      // The rest of a message whose start scrolled away, or an agent that
      // indents its answers without a mark; deeper than that is output.
      cur = indent >= 4 && !oc ? { kind: 'agent', head: null, lines: [], out: [line.trimStart()], outIndent: indent, cont: true } : { kind: 'agent', head: null, lines: [line], out: null, cont: !oc };
    } else if (cur?.kind === 'raw') {
      cur.lines.push(line);
    } else {
      close();
      cur = { kind: 'raw', lines: [line] };
    }
  }
  if (box) blocks.push(...boxBlocks(box.lines));
  close();
  return blocks;
}

/**
 * A rounded box: Gemini-style agents draw tool calls this way ("✓ ReadFile
 * src/app.js" and the output below); a box with a "> " line is a prompt.
 */
function boxBlocks(lines) {
  const inner = lines
    .slice(1)
    .filter((l) => !BOX_BOTTOM.test(l))
    .map((l) => l.replace(/^\s*[│┃]\s?/, '').replace(/\s*[│┃]\s*$/, ''));
  const body = trimBlank(dedent(inner));
  const title = lines[0].replace(/^\s*╭[─━\s]*/, '').replace(/[─━\s]*╮\s*$/, '').trim();
  const first = title || body[0]?.trim() || '';
  const rest = trimBlank(dedent(title ? body : body.slice(1)));
  const m = /^([✓✔✗✘⊷○◐●?x-]|\[[ x✓]\])\s+([A-Z]\w*)\s*(.*)$/.exec(first);
  if (m) {
    const tb = toolBlock(m[2], m[3], rest, { error: /[✗✘x]/.test(m[1]) || undefined, running: /[⊷○◐]/.test(m[1]) });
    return [tb];
  }
  if (/^>\s+\S/.test(body[0]?.trim() ?? '') && !body.some((l) => MENU_ITEM.test(l.trim().replace(/^[>❯]\s*/, '')))) {
    return [block({ kind: 'user', text: body.map((l) => l.replace(/^\s*>\s?/, '')).join('\n').trim(), shell: false })];
  }
  return [rawBlock(lines)];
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

/** Plain sentences, not output: no borders, no columns, mostly words. */
export function isProse(lines) {
  const t = lines.filter((l) => l.trim());
  if (!t.length) return false;
  const all = t.join(' ');
  if (/[│┃┌┐└┘├┤┬┴┼╭╮╰╯║═▀▄█{};=<>$]|^\s*[#/]|\/\/|\(\)/.test(all)) return false;
  if (t.some((l) => /\S {3,}\S/.test(l.trim()))) return false;
  const words = (all.match(/[\p{L}\s]/gu) ?? []).length;
  return words / all.length > 0.8 && /\p{L}{2,}\s+\p{L}{2,}\s+\p{L}{2,}/u.test(all);
}

/** Tool-call heads: "Bash(npm test)", "Read 2 files, ran 3 shell commands", "Ran npm test". */
function toolHead(whole, cur) {
  let m;
  if (cur.mark !== '•' && cur.mark !== '◦' && (m = CLAUDE_TOOL.exec(whole))) return { name: m[1], arg: m[2].replace(/\)\s*$/, '') };
  if (cur.mark !== '•' && cur.mark !== '◦' && SUMMARY.test(whole) && whole.length < 200) return { name: whole.replace(/\s*\(ctrl\+o to expand\)/, ''), arg: '', summary: true };
  if ((m = VERB_TOOL.exec(whole)) && whole.length <= 160 && !/[.!?:]$/.test(whole)) {
    let arg = m[2].replace(/\s*\(ctrl\+o to expand\)\s*$/, '').trim();
    if (/^\(.*\)$/.test(arg) && !/\)\s*\(/.test(arg)) arg = arg.slice(1, -1);
    return { name: m[1], arg };
  }
  return null;
}

/** A finished run of lines as blocks (a message can carry tool summaries inside). */
function finish(cur, markdown) {
  if (cur.kind === 'raw') {
    const lines = trimBlank(cur.lines);
    return isProse(lines) ? textBlocks(lines, markdown) : [rawBlock(lines)];
  }
  if (cur.kind === 'status') {
    const live = /…|\.\.\.|esc to interrupt/.test(cur.head);
    // Claude's tips under the spinner are noise; warnings are not.
    const notes = (cur.out ?? []).map((l) => l.trim()).filter((l) => /^[✘✗⚠]/.test(l));
    return [block({ kind: 'status', text: cur.head.replace(/\s*\(esc to interrupt\)/, ''), live, notes })];
  }
  if (cur.kind === 'ocbar') {
    const lines = trimBlank(cur.lines);
    const text = lines.join('\n');
    if (/Permission required|Allow once|Reject/.test(text)) return [rawBlock(cur.lines)];
    // A command OpenCode ran: "$ ls -la" and its output in the same bar.
    if (/^\$ /.test(lines[0] ?? '')) return [toolBlock('$', lines[0].slice(2), lines.slice(1), { kind: 'shell' })];
    // Prompts are sentences; a bar of something else is output whose start scrolled away.
    if (lines.length > 2 && !isProse(lines)) return [toolBlock('', '', lines)];
    return text.trim() ? [block({ kind: 'user', text, shell: false })] : [];
  }
  if (cur.kind === 'user') {
    const lines = trimBlank([cur.lines[0], ...dedent(cur.lines.slice(1))]);
    const text = (markdown ? lines : reflow(lines)).join('\n');
    // A slash command's answer comes right under it.
    const out = cur.out?.length ? [toolBlock('', '', cur.out)] : [];
    const peer = cur.mark === '›' && PEER.exec(text);
    if (peer) return [block({ kind: 'peer', from: peer[1], text: peer[2].replace(/\s*\(ctrl\+o to\s+expand\)\s*$/, '') }), ...out];
    return [block({ kind: 'user', text, shell: Boolean(cur.shell) }), ...out];
  }
  // An agent block: a tool call, a status line or text.
  const body = dedent(cur.lines);
  const codex = cur.mark === '•' || cur.mark === '◦';
  if (cur.head !== null && cur.out && ASKED.test(cur.head)) return [askBlock(cur.head, cur.out)];
  if (cur.oc === 'shell') return [toolBlock('$', cur.arg, cur.out)];
  if (cur.head !== null) {
    const head = cur.head;
    const blank = body.findIndex((l) => !l.trim());
    const firstPara = [head, ...(blank < 0 ? body : body.slice(0, blank))].map((l) => l.trim());
    const whole = cur.out ? [head, ...body].map((l) => l.trim()).filter(Boolean).join(' ') : firstPara.join(' ');
    // What comes after a tool line and a blank line is the agent talking again.
    const after = !cur.out && blank >= 0 ? textBlocks(trimBlank(body.slice(blank)), markdown) : [];
    let m;
    if (codex && CODEX_STATUS.test(head)) return [block({ kind: 'status', text: head.replace(/\s*[•·]?\s*esc to interrupt\)?/, ')').replace(/\(\)$/, '').trim(), live: true, notes: [] })];
    if (THOUGHT.test(head) && firstPara.length === 1) return [block({ kind: 'status', text: head.replace(/\s*\(.*$/, ''), live: false, notes: [] }), ...after];
    if (!codex && (m = /^Running\s+(.+)$/s.exec(whole)) && !SUMMARY.test(whole)) {
      // Claude Code's shell call while it runs; its output starts with the command again.
      const cmd = m[1].replace(/\s+/g, ' ').replace(/…$/, '');
      const out = (cur.out ?? []).slice();
      let echo = '';
      while (out.length && out[0].trim() && cmd.startsWith((echo ? echo + ' ' + out[0].trim() : out[0].trim().replace(/^\$ /, '')).replace(/…$/, ''))) {
        echo = echo ? echo + ' ' + out.shift().trim() : out.shift().trim().replace(/^\$ /, '');
      }
      return [toolBlock('Running', m[1], out)];
    }
    if (!codex && /^\$ /.test(cur.out?.[0] ?? '')) {
      // Claude Code shows a running command by its description, the command below.
      return [toolBlock(whole.replace(/\s*·\s*\d+[smh](?: \d+[smh])?…?$/, ''), '', cur.out, { summary: true, kind: 'shell', running: /…$|· \d+[smh]/.test(whole) })];
    }
    const tool = (cur.out || firstPara.length <= 3) && toolHead(whole, cur);
    if (tool) return [toolBlock(tool.name, tool.arg, cur.out, { summary: tool.summary }), ...after];
  }
  const lines = cur.head === null ? body : [cur.head, ...body];
  const out = textBlocks(trimBlank(lines), markdown);
  if (cur.out?.length) out.push(toolBlock('', '', cur.out));
  if (cur.cont) for (const b of out) b.cont = true;
  return out;
}

function toolBlock(name, arg, out, { summary = false, kind, running, error } = {}) {
  const lines = trimBlank(out ?? []);
  error ??= /^(Error|error:)/.test(lines[0] ?? '');
  running ??= /^Running\b/.test(name) || /…$/.test(name) || /^Running…|^Waiting…/.test(lines[0] ?? '');
  return block({ kind: 'tool', name, arg: String(arg ?? '').trim(), tool: kind ?? toolKind(name || 'tool'), out: lines.join('\n'), error, running, summary });
}

// Claude Code's own questions, once they are over.
const ASKED = /^(?:Answered Claude's questions|Declined to answer Claude's questions|Claude asked|Asked Claude for more questions)\b[^:]*:$/;

/** "· Which colour? → Red" per question; unanswered ones end with their options in brackets. */
function askBlock(head, out) {
  const rows = [];
  let note = '';
  for (const raw of out) {
    const l = raw.trim();
    if (!l || /^… \+\d+ lines?/.test(l)) continue;
    if (/^·\s/.test(l)) rows.push(l.replace(/^·\s+/, ''));
    else if (/^[●⏺]\s/.test(l)) note = l.replace(/^[●⏺]\s+/, '');
    else if (note) note += ` ${l}`;
    else if (rows.length) rows[rows.length - 1] += ` ${l}`;
  }
  const state = /^Declined/.test(head) ? 'declined' : /^Claude asked/.test(head) ? 'open' : /^Asked/.test(head) ? 'more' : 'answered';
  const items = rows.map((r) => {
    const at = r.indexOf(' → ');
    if (at > 0) return { q: r.slice(0, at), a: r.slice(at + 3).trim() };
    return { q: state === 'answered' ? r : r.replace(/\s+\([^()]*(?:\([^()]*\)[^()]*)*\)$/, ''), a: '' };
  });
  return block({ kind: 'ask', state, items, note });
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
    } else if (!markdown && para.length && para.every((l) => /^ {2,}\S/.test(l)) && !para.some((l) => LIST_START.test(l)) && !isProse(para)) {
      // Indented deeper than the message and not sentences: output or code it shows.
      text.push('```', ...dedent(para), '```');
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
  let fence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (fence || trimmed.startsWith('```')) {
      if (trimmed.startsWith('```')) fence = !fence;
      out.push(line);
      lastLen = width;
      continue;
    }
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
const MAX_NESTING = 12; // quotes and lists in each other; deeper ones stay text

export function markdownBlocks(text, depth = 0) {
  if (depth > MAX_NESTING) return [{ t: 'p', text: String(text) }];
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
      out.push({ t: 'quote', blocks: markdownBlocks(q.join('\n'), depth + 1) });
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
      out.push({ t: ordered ? 'ol' : 'ul', start: items[0]?.n ?? 1, items: items.map((it) => ({ text: it.text, sub: it.sub.length ? markdownBlocks(dedent(it.sub).join('\n'), depth + 1) : [] })) });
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
