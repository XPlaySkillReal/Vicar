// Reads the question or approval dialog an agent shows when herdr reports it
// as "blocked", straight off its screen. herdr says *that* an agent needs
// attention; what it asks only exists as text in the terminal.
//
// Three shapes cover the agent CLIs we know:
// - vertical menus with a pointer on the highlighted row (Claude Code, Codex,
//   Antigravity CLI, Qwen Code, ...):   ❯ 1. Yes / 2. No
// - numbered lists whose highlighted row has its own color (OpenCode, Kilo)
// - a row of buttons where the highlighted one has its own background color
//   (OpenCode, Kilo):                   Allow once   Allow always   Reject
//
// Around the options it reads what a person would look at: the dialog's
// heading ("Bash command", "Pending edit"), which of several questions this is,
// the command, diff or plan it is about, and whether several options can be
// ticked. The result says which option is highlighted, so an answer can move
// there with the arrow keys and confirm with Enter. Anything else returns null
// and the user answers in the terminal.

import { createHash } from 'node:crypto';
import { reflow } from '../../web/js/chat-parse.js';

const POINTER = /^(\s*)([❯›>▶▸➤→●◉])(\s+)(\S.*)$/;
const UNSELECTED = new Set(['○', '◯', '◦']);
// A rule that starts at the left edge closes the dialog off from what is above
// it; an indented one separates parts inside it (Claude Code's plan).
const SOLID_RULE = /^\s*[╭┌╔]?[─━═▔]{12,}[─━═▔\s]*[╮┐╗]?$/;
const DASHED_RULE = /^\s*[╌┄┈╍┅┉─━═\-]{12,}\s*$/;
const BORDER = /^(\s*)[┃│║▌▐](?=\s|$)/;
// A right-hand border or a scrollbar at the end of a line.
const RIGHT_EDGE = /\s{2,}[┃│║█▐▌▕]\s*$/;
const HINT = /\b(?:enter|esc|tab|ctrl\+|shift\+|alt\+|navigate|select|confirm|cancel|amend|fullscreen|dismiss|to expand)\b|[↑↓⇆←→]/i;
const MAX_TRAILING = 6; // lines allowed below the options (footers, status bar)
const RADIO = new Set(['●', '◉']);
// "[ ] Shadow", "[✔] Shadow", "[x] Shadow": options that can be ticked together.
const CHECKBOX = /^\[([ xX✔✓■*])\]\s+(.*)$/;
// The row under a list of tick boxes that moves on (Claude Code).
const ACTION = /^(?:Next|Submit|Done)$/;
// A key named after an option: "Yes, proceed (y)", "No (esc)".
const SHORTCUT = /\s+\((?:shift\+tab|ctrl\+[a-z]|alt\+[a-z]|esc|enter|tab|[a-z0-9])\)$/i;
// A short dialog name: "Bash command", "Pending edit", "MCP", "Fetch · from the web-fetch agent".
const HEADING = /^[A-Z][A-Za-z]*(?: [A-Za-z]+){0,2}(?: · [\w .-]{1,40})?$/;
// A line that only explains keys ("shift+tab to approve with this feedback").
const KEY_LINE = /^(?:shift\+tab|ctrl\+\S+|alt\+\S+|tab|esc|enter|space)\b.*\bto\b/i;

/** Replace a left border (┃ │ ║) with a space, keeping every column in place. */
function unbox(line) {
  return line
    .replace(/\r$/, '')
    .replace(BORDER, (_m, sp) => `${sp} `)
    .replace(RIGHT_EDGE, '')
    .replace(/\s+$/, '');
}

/** Where a line's left border stands, or -1. */
function barOf(line) {
  return BORDER.exec(line)?.[1].length ?? -1;
}

function indent(line) {
  return line.length - line.trimStart().length;
}

/**
 * @param {string} text  the visible screen as plain text
 * @param {string} [ansi] the same screen with colors (needed for button rows)
 * @returns {null | {
 *   layout: 'vertical'|'horizontal', title: string, detail: string,
 *   heading?: string, step?: {at: number|null, of: number, tabs?: {label: string, done: boolean}[]},
 *   review?: boolean, blocks: {kind: 'text'|'code'|'diff'|'answers', text?: string, pairs?: [string, string][]}[],
 *   options: {label: string, description?: string, free?: 'type'|'enter', typed?: string, checked?: boolean, action?: boolean}[],
 *   auto?: number, id: string,
 *   multi?: {toggle: string, submit: {option?: number, key?: string} | null},
 *   selected: number|null, keys: {next: string, prev: string}, hint: string,
 * }}
 */
export function parseQuestion(text, ansi = '') {
  const raw = String(text ?? '')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''));
  const lines = raw.map(unbox);
  lines.raw = raw;
  const ansiLines = ansi ? String(ansi).split('\n').map((l) => l.replace(/\r$/, '')) : null;
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  if (last < 0) return null;
  const found = vertical(lines, last) ?? numbered(lines, last, ansiLines) ?? horizontal(lines, last, ansiLines) ?? submitOnly(lines, last);
  if (!found) return null;
  const { start, end, ...q } = found;
  q.hint = lines
    .slice(end + 1, last + 1)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' · ');
  // Claude Code goes on without an answer after a while, if set up so
  // (askUserQuestionTimeout): "auto-continue in 19s · any key to stay".
  const auto = AUTO_CONTINUE.exec(q.hint);
  if (auto) {
    q.auto = Number(auto[1]);
    q.hint = q.hint.replace(AUTO_CONTINUE, '');
  }
  finishOptions(q);
  const { ask, said, ...above } = aboveOptions(lines, start, ansiLines);
  if (ask && !above.review) ownWords(q);
  Object.assign(q, above);
  q.id = questionId(q, said);
  return q;
}

// A line of the agent's own that moves while it waits (a spinner, a clock).
const MOVING = /^\s*[✻✽✶✢✳⠀-⣿]|\besc to interrupt\b/i;

/**
 * Names what exactly is asked: everything the dialog says and its options, but
 * not what changes while you answer it (highlight, ticks, typed text). "Yes"
 * to one command is never taken for another that looks like it.
 */
function questionId(q, said) {
  const parts = [q.heading ?? '', q.step?.at ?? '', q.step?.of ?? '', Boolean(q.review), said.filter((l) => !MOVING.test(l)), q.options.map((o) => o.label)];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

const AUTO_CONTINUE = /(?: · )?auto-continue in (\d+)\s*s\b(?: · any key to stay)?/i;

/**
 * The last numbered option of Claude Code's own questions is a text field.
 * Once something is typed there, the text stands in place of "Type something
 * else", also while another option is highlighted.
 */
function ownWords(q) {
  const own = q.options.filter((o) => o.number).at(-1);
  if (!own || own.free) return;
  own.typed = [own.label, own.description].filter(Boolean).join(' ');
  own.label = 'Type something else';
  own.free = 'type';
  delete own.description;
}

// Options that take your own words, and how. Only labels known to behave so:
// typing into an ordinary option could press its shortcut keys instead.
// - 'type':  a text field while highlighted; typing replaces the label, Enter
//            sends it (Claude Code's "Type something else" and "Tell Claude
//            what to change" under a plan).
// - 'enter': Enter opens a field under it; type, then Enter sends it
//            (OpenCode's and Kilo's "Type your own answer", Antigravity
//            CLI's "Write-in...").
const FREE_TEXT = [
  [/^type something\b/i, 'type'],
  [/^tell claude what to change\b/i, 'type'],
  [/^type your own answer\b/i, 'enter'],
  [/^write-in\b/i, 'enter'],
];

/** Labels without key names and tick boxes; which options take text; several to tick. */
function finishOptions(q) {
  let boxes = 0;
  for (const o of q.options) {
    o.label = o.label.replace(SHORTCUT, '');
    const box = CHECKBOX.exec(o.label);
    if (box) {
      o.label = box[2];
      o.checked = box[1] !== ' ';
      boxes++;
    }
    if (o.description && KEY_LINE.test(o.description)) delete o.description;
    const free = FREE_TEXT.find(([re]) => re.test(o.label));
    if (free) o.free = free[1];
  }
  if (!boxes) return;
  // Several options can be ticked: which key ticks one, and what sends the lot.
  const hint = q.hint;
  const toggle = /\benter\s+(?:to\s+)?toggle/i.test(hint) ? 'enter' : 'space';
  const action = q.options.findIndex((o) => o.action);
  let submit = null;
  if (action >= 0) submit = { option: action };
  else if (/\benter\s+(?:to\s+)?submit/i.test(hint)) submit = { key: 'enter' };
  else if (/⇆\s*tab\b/i.test(hint)) submit = { key: 'tab' };
  q.multi = { toggle, submit };
}

/** Non-blank lines strictly between line a and line b. */
function contentBetween(lines, a, b) {
  let n = 0;
  for (let i = a + 1; i < b; i++) if (lines[i].trim()) n++;
  return n;
}

// --- vertical menus -------------------------------------------------------------

function vertical(lines, last) {
  for (let i = last; i >= Math.max(0, last - 40); i--) {
    const m = POINTER.exec(lines[i]);
    if (!m) continue;
    const markerCol = m[1].length;
    let col = markerCol + m[2].length + m[3].length; // where option labels start
    // The pointer on the "Next" row under tick boxes sits deeper than the options.
    if (ACTION.test(m[4].trim())) {
      for (let k = i - 1; k >= Math.max(0, i - 4); k--) {
        const n = /^(\s*)\d{1,2}[.)]\s/.exec(lines[k]);
        if (n && n[1].length < col) {
          col = n[1].length;
          break;
        }
      }
    }
    // ● is also the bullet of transcript lines; as a pointer it needs ○ siblings.
    const radio = RADIO.has(m[2]);
    const isOption = (line) => {
      if (!line.trim()) return false;
      if (!radio && indent(line) === col) return true;
      const ch = line[markerCol];
      return (ch === m[2] || UNSELECTED.has(ch)) && indent(line.slice(markerCol + 1)) + markerCol + 1 === col;
    };
    // Claude Code draws a bar beside a question of several lines, right above
    // the options and level with them: what is framed differently is not one.
    const bar = barOf(lines.raw[i]);
    const belongs = (k) => lines[k].trim() && barOf(lines.raw[k]) === bar && (isOption(lines[k]) || indent(lines[k]) > col);
    let start = i;
    while (start > 0 && belongs(start - 1)) start--;
    let end = i;
    while (end < last && belongs(end + 1)) end++;
    while (start < i && !isOption(lines[start])) start++; // a group starts with an option

    const options = [];
    let selected = null;
    for (let k = start; k <= end; k++) {
      const line = lines[k];
      if (k === i || isOption(line)) {
        if (k === i) selected = options.length;
        const raw = line.slice(col).trim();
        const num = /^(\d+)[.)]\s+(.*)$/.exec(raw);
        const label = num ? num[2] : raw;
        options.push({ label, ...(num ? { number: Number(num[1]) } : {}), ...(!num && ACTION.test(label) ? { action: true } : {}) });
      } else if (options.length) {
        const text = line.trim();
        if (ACTION.test(text) && options.some((o) => CHECKBOX.test(o.label))) {
          options.push({ label: text, action: true });
          continue;
        }
        const prev = options.at(-1);
        prev.description = prev.description ? `${prev.description} ${text}` : text;
      }
    }
    // A dialog sits at the bottom of the screen, under everything else.
    if (options.length < 2 || last - end > MAX_TRAILING) return null;
    return { layout: 'vertical', start, end, options, selected, keys: { next: 'down', prev: 'up' } };
  }
  return null;
}

// --- numbered lists highlighted by color --------------------------------------------

// "1. Rot / 2. Grün / 3. Blau" with no pointer: the highlighted row has its own
// background or color (OpenCode's and Kilo's questions).
const NUMBERED = /^(\s*)(\d{1,2})[.)]\s+(\S.*)$/;

function numbered(lines, last, ansiLines) {
  if (!ansiLines) return null;
  for (let i = last; i >= Math.max(0, last - 40); i--) {
    const m = NUMBERED.exec(lines[i]);
    if (!m) continue;
    const col = m[1].length;
    const optionAt = (line) => {
      const x = NUMBERED.exec(line);
      return x && x[1].length === col ? x : null;
    };
    const belongs = (line) => line.trim() && (optionAt(line) || indent(line) > col);
    let start = i;
    while (start > 0 && belongs(lines[start - 1])) start--;
    let end = i;
    while (end < last && belongs(lines[end + 1])) end++;
    while (start < i && !optionAt(lines[start])) start++;

    const options = [];
    const rows = [];
    for (let k = start; k <= end; k++) {
      const x = optionAt(lines[k]);
      if (x) {
        options.push({ label: x[3].trim(), number: Number(x[2]) });
        rows.push(k);
      } else if (options.length) {
        const prev = options.at(-1);
        prev.description = prev.description ? `${prev.description} ${lines[k].trim()}` : lines[k].trim();
      }
    }
    if (options.length < 2 || last - end > MAX_TRAILING) return null;
    if (options.some((o, k) => o.number !== k + 1)) return null; // a list counts 1, 2, 3, ...
    // The highlighted row is the one styled unlike the others.
    const styles = rows.map((k, n) => {
      const cells = styledCells(ansiLines[k] ?? '');
      const at = cells.map((c) => c.ch).join('').indexOf(`${options[n].number}`, Math.max(0, col - 2));
      return at < 0 ? null : { key: cells[at].key, base: cells[Math.max(0, at - 1)]?.key };
    });
    if (styles.some((x) => !x)) return null;
    const selected = oddOneOut(
      styles.map((x) => x.key),
      styles.map((x) => x.base),
    );
    if (selected === null) return null;
    return { layout: 'vertical', start, end, options, selected, keys: { next: 'down', prev: 'up' } };
  }
  return null;
}

/**
 * Which of several styles is the highlighted one: the one that occurs once
 * while all others share a style. With two items, the one that differs from
 * what is around it (`bases`).
 */
function oddOneOut(keys, bases = []) {
  const counts = new Map();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  if (counts.size !== 2) return null;
  const odd = [...counts].filter(([, n]) => n === 1);
  if (odd.length === 1) return keys.indexOf(odd[0][0]);
  if (keys.length === 2 && bases.length === 2) {
    const differs = keys.map((k, n) => k !== bases[n]);
    if (differs.filter(Boolean).length === 1) return differs.indexOf(true);
  }
  return null;
}

// --- button rows ----------------------------------------------------------------

function horizontal(lines, last, ansiLines) {
  if (!ansiLines) return null;
  for (let i = last; i >= 0 && contentBetween(lines, i, last + 1) <= 2; i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    // Buttons are separated by 2+ spaces; key hints follow after a wide gap.
    const parts = [];
    const re = /\S+(?: \S+)*/g;
    let m;
    let prevEnd = -1;
    while ((m = re.exec(line))) {
      if (prevEnd >= 0 && m.index - prevEnd >= 8 && parts.length >= 2) break;
      parts.push({ text: m[0], at: m.index });
      prevEnd = m.index + m[0].length;
    }
    const buttons = parts.filter((p) => !HINT.test(p.text));
    if (buttons.length < 2 || buttons.length > 5 || buttons.length !== parts.length) continue;
    if (buttons.some((b) => b.text.length > 32)) continue;
    const cells = styledCells(ansiLines[i] ?? '');
    const plain = cells.map((c) => c.ch).join('');
    let from = 0;
    const keys = [];
    for (const b of buttons) {
      const at = plain.indexOf(b.text, from);
      if (at < 0) break;
      keys.push(cells[at].key);
      from = at + b.text.length;
    }
    if (keys.length !== buttons.length) continue;
    // The highlighted button is the one whose style differs from the rest; of
    // two, the one that differs from the gap around them.
    const base = cells[Math.max(0, plain.indexOf(buttons[0].text) - 1)]?.key;
    const selected = oddOneOut(keys, [base, base]);
    if (selected === null) continue;
    return {
      layout: 'horizontal',
      start: i,
      end: i,
      options: buttons.map((b) => ({ label: b.text })),
      selected,
      keys: { next: 'right', prev: 'left' },
    };
  }
  return null;
}

// --- a summary to send off ---------------------------------------------------------

/** OpenCode's review of several answers: no options, only "enter submit" below. */
function submitOnly(lines, last) {
  for (let i = last; i >= Math.max(0, last - 2); i--) {
    if (!/(?:^|\s)enter\s+submit\b/i.test(lines[i]) || !/\besc\b/i.test(lines[i])) continue;
    if (!lines.slice(Math.max(0, i - 12), i).some((l) => /^\s*Review\s*$/.test(l))) return null;
    return { layout: 'vertical', start: i, end: i, options: [{ label: 'Submit', action: true }], selected: 0, keys: { next: 'down', prev: 'up' } };
  }
  return null;
}

/** Split an ANSI line into cells with a style key (background, or fg when inverted). */
function styledCells(line) {
  const cells = [];
  let fg = 'd';
  let bg = 'd';
  let inverse = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\x1b') {
      const csi = /^\x1b\[([0-9;:?]*)([A-Za-z])/.exec(line.slice(i, i + 64));
      if (csi) {
        if (csi[2] === 'm') {
          const codes = csi[1] === '' ? [0] : csi[1].split(/[;:]/).map(Number);
          for (let k = 0; k < codes.length; k++) {
            const c = codes[k];
            if (c === 0) [fg, bg, inverse] = ['d', 'd', false];
            else if (c === 7) inverse = true;
            else if (c === 27) inverse = false;
            else if (c === 39) fg = 'd';
            else if (c === 49) bg = 'd';
            else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) fg = String(c);
            else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) bg = String(c);
            else if (c === 38 || c === 48) {
              const mode = codes[k + 1];
              const value = mode === 2 ? codes.slice(k + 2, k + 5).join(',') : String(codes[k + 2]);
              if (c === 38) fg = value;
              else bg = value;
              k += mode === 2 ? 4 : 2;
            }
          }
        }
        i += csi[0].length - 1;
        continue;
      }
      const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(line.slice(i, i + 512));
      if (osc) {
        i += osc[0].length - 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '\r') continue;
    cells.push({ ch, key: inverse ? `inv:${fg}` : `bg:${bg}` });
  }
  return cells;
}

// --- what the dialog says above its options ----------------------------------------

const MAX_LINES = 60; // lines read above the options
const BLOCK_LINES = 80; // lines kept per block

/**
 * The text above the options, inside the dialog's frame or up to a rule at
 * the left edge: heading, tabs of several questions, the question itself and
 * what it is about (a command, a diff, a plan), as blocks to show.
 */
function aboveOptions(lines, optionsStart, ansiLines) {
  /** @type {{k?: number, text?: string, fence?: boolean, rule?: boolean, blank?: boolean}[]} */
  const items = [];
  let blanks = 0;
  let afterRule = false; // blank lines under an inner rule do not end the dialog
  let heading = null;
  // A dialog drawn with a left border (OpenCode) ends where the border does.
  const frame = /^(\s*)([┃│║▌▐])/.exec(lines.raw?.[optionsStart] ?? '');
  for (let k = optionsStart - 1; k >= 0 && items.length < MAX_LINES; k--) {
    if (frame && lines.raw[k]?.[frame[1].length] !== frame[2]) break;
    const line = lines[k];
    if (SOLID_RULE.test(line) && (indent(lines.raw[k]) === 0 || frame)) {
      // Antigravity CLI names its dialog on the line above the rule.
      const above = lines[k - 1] ?? '';
      if (above && indent(above) === 0 && HEADING.test(above.trim()) && above.trim().length <= 30) heading = above.trim();
      break;
    }
    if (SOLID_RULE.test(line)) {
      items.unshift({ rule: true });
      afterRule = true;
      continue;
    }
    if (!line.trim()) {
      if (++blanks >= 3 && !afterRule && items.some((x) => x.text)) break;
      items.unshift({ blank: true });
      continue;
    }
    blanks = 0;
    afterRule = false;
    if (DASHED_RULE.test(line)) {
      items.unshift({ fence: true });
      continue;
    }
    items.unshift({ k, text: dropKeyTail(line) });
  }

  // Tabs of several questions on the first line ("Ask  Colour ✔  Extras  Submit").
  let step = null;
  let review = false;
  const firstText = items.findIndex((x) => x.text);
  const tabs = firstText >= 0 ? readTabs(items[firstText], ansiLines) : null;
  if (tabs) {
    items.splice(firstText, 1);
    if (tabs.questions.length > 1 || tabs.submit) {
      step = { at: tabs.active !== null && tabs.active < tabs.questions.length ? tabs.active + 1 : null, of: tabs.questions.length, tabs: tabs.questions };
      review = tabs.submit && tabs.active === tabs.questions.length;
    } else if (tabs.questions.length === 1) heading = tabs.questions[0].label;
  }

  const said = items.filter((x) => x.text).map((x) => x.text.trim());

  // Which lines are code: between dashed rules, indented deeper than the rest,
  // or a shell command ("$ ls").
  const base = Math.min(...items.filter((x) => x.text).map((x) => indent(x.text)));
  let fenced = false;
  for (const x of items) {
    if (x.fence) fenced = !fenced;
    else if (x.text) x.fenced = fenced;
  }

  // The question is the last sentence outside code that ends in "?"; without
  // one, the first line is the dialog's heading. The rest is context.
  let title = null;
  const plain = (x) => x.text && !x.fenced && indent(x.text) === base && !/^\s*\$\s/.test(x.text);
  for (let n = items.length - 1; n >= 0 && title === null; n--) {
    const x = items[n];
    if (!plain(x)) continue;
    const t = x.text.trim();
    const m = /^(.*?\?)(?:\s|$)/.exec(t);
    if (!m) continue;
    title = t.endsWith('?') ? t : m[1];
    const rest = t.slice(title.length).trim();
    if (rest && !/^\(select all that apply\)$/i.test(rest)) {
      x.text = x.text.replace(t, rest);
      // The rest was wrapped onto the next line: keep it one sentence.
      const next = items[n + 1];
      if (next?.text && !next.fenced && indent(next.text) === indent(x.text)) {
        x.text = `${x.text} ${next.text.trim()}`;
        items.splice(n + 1, 1);
      }
    } else items.splice(n, 1);
  }
  if (title === null && !review) {
    const n = items.findIndex(plain);
    if (n >= 0) {
      title = items[n].text.trim().replace(/^[△⚠!*#•]\s*/, '');
      items.splice(n, 1);
    }
  }
  title = (title ?? '').replace(/\s+/g, ' ');
  if (review) {
    title = '';
    const n = items.findIndex((x) => x.text?.trim() === 'Review');
    if (n >= 0) items.splice(n, 1);
  }
  // A short name on the first line (Claude Code: "Bash command", OpenCode: "# Shell command").
  const first = items.find((x) => x.text);
  if (first && !first.fenced && items.some((x) => x.text && x !== first)) {
    const t = first.text.trim().replace(/^#\s+/, '');
    // Claude Code heads a plan with "Ready to code?" above the real question.
    if ((HEADING.test(t) && t.length <= 40) || (title && /^[A-Z][A-Za-z ]{2,28}\?$/.test(t))) {
      heading = heading ? `${heading} · ${t}` : t;
      items.splice(items.indexOf(first), 1);
    }
  }
  // Antigravity CLI: "Question 2/3: Which colour …?"
  const counted = /^Question (\d+)\/(\d+):\s*(.+)$/.exec(title);
  if (counted) {
    title = counted[3];
    if (Number(counted[2]) > 1) step = { at: Number(counted[1]), of: Number(counted[2]) };
  }

  const blocks = toBlocks(items, base, { heading, review });
  const out = { title: title.slice(0, 300), detail: detailText(blocks), blocks, said };
  // "Question" over a question says nothing (Antigravity CLI).
  if (heading && !/^Question$/i.test(heading)) out.heading = heading;
  if (step) out.step = step;
  if (tabs?.ask) out.ask = true;
  if (review) out.review = true;
  return out;
}

/** Cut key hints that sit at the far right of a line ("…   ctrl+x r to report"). */
function dropKeyTail(line) {
  const m = /^(.*?\S)\s{6,}(\S.*)$/.exec(line);
  return m && HINT.test(m[2]) ? m[1] : line;
}

/**
 * The tabs of a dialog with several questions: Claude Code writes "Ask" before
 * them, OpenCode ends them with "Confirm". The highlighted tab is the current
 * one; a ✔ marks those already answered.
 */
function readTabs(item, ansiLines) {
  const t = item.text.trim();
  let body = null;
  let ask = false; // Claude Code's own question
  let m;
  if ((m = /^Ask(?:\s+·\s+|\s{2,})(\S.*)$/.exec(t))) [ask, body] = [true, m[1]];
  else if (/\s{2,}(?:Submit|Confirm|Review)$/.test(t) && t.split(/\s{2,}/).length >= 3) body = t;
  if (!body) return null;
  const parts = body.split(/\s{2,}|\s+·\s+/).filter(Boolean);
  if (parts.some((p) => p.length > 40)) return null;
  const submit = /^(?:Submit|Confirm|Review)$/.test(parts.at(-1)) && parts.length > 1;
  const all = parts.map((p) => {
    const done = /[✔✓☒■]/.test(p);
    return { label: p.replace(/[✔✓☒☐□■]/g, '').trim(), done };
  });
  // The current tab is drawn unlike the others.
  let active = null;
  const ansi = ansiLines?.[item.k];
  if (ansi) {
    const cells = styledCells(ansi);
    const plainLine = cells.map((c) => c.ch).join('');
    let from = 0;
    const keys = [];
    for (const tab of all) {
      const at = plainLine.indexOf(tab.label, from);
      if (at < 0) break;
      keys.push(cells[at].key);
      from = at + tab.label.length;
    }
    if (keys.length === all.length) active = oddOneOut(keys);
  }
  const questions = submit ? all.slice(0, -1) : all;
  // Without colors: the first question not answered yet.
  if (active === null) {
    const open = questions.findIndex((x) => !x.done);
    active = open >= 0 ? open : submit ? questions.length : null;
  }
  return { questions, submit, active, ask };
}

/**
 * Group the lines into blocks: text (reflowed, may hold markdown), code,
 * diffs and, on a review page, the answers given ("Colour: red").
 */
function toBlocks(items, base, { heading, review }) {
  const blocks = [];
  const commandish = /\b(?:command|bash|shell|run)\b/i.test(heading ?? '');
  let run = null; // { kind, lines }
  const flush = () => {
    if (!run) return;
    while (run.lines.length && !run.lines.at(-1).trim()) run.lines.pop();
    if (run.lines.length) blocks.push(finishBlock(run, { commandish }));
    run = null;
  };
  for (const x of items) {
    if (x.fence || x.rule) {
      flush();
      continue;
    }
    if (x.blank) {
      if (run && run.kind === 'text') flush();
      else if (run) run.lines.push('');
      continue;
    }
    const line = x.text;
    const t = line.trim();
    if (!x.fenced && KEY_LINE.test(t)) continue;
    let kind;
    if (x.fenced) kind = 'fenced';
    // Numbered lines: a diff with its context lines (a block without + or - stays code).
    else if (DIFF_LINE.test(line) || (indent(line) > base && /^\s*\d+(?:\s|$)/.test(line))) kind = 'diff';
    else if (/^\$\s/.test(t) || (indent(line) > base && !/^[→•·-]\s/.test(t))) kind = 'code';
    else if (review && /^[^:]{1,40}:\s+\S/.test(t)) kind = 'answers';
    else kind = 'text';
    if (run && run.kind !== kind) flush();
    if (!run) run = { kind, lines: [] };
    run.lines.push(line);
  }
  flush();
  // Paragraphs next to each other make one text.
  return blocks.reduce((out, b) => {
    const prev = out.at(-1);
    if (b.kind === 'text' && prev?.kind === 'text') prev.text += `\n\n${b.text}`;
    else out.push(b);
    return out;
  }, []);
}

// Numbered diff lines: "  1 -export …", "  1  +  /**", " 12 + foo".
const DIFF_LINE = /^\s*\d+\s+[+-](?:\s|\S)/;

function finishBlock(run, { commandish }) {
  const pad = Math.min(...run.lines.filter((l) => l.trim()).map(indent));
  const lines = run.lines.map((l) => l.slice(pad)).slice(0, BLOCK_LINES);
  if (run.kind === 'answers') {
    return { kind: 'answers', pairs: lines.map((l) => /^([^:]+):\s+(.*)$/.exec(l.trim())).filter(Boolean).map((m) => [m[1].trim(), m[2].trim()]) };
  }
  const diff = lines.filter((l) => DIFF_LINE.test(l)).length >= 2;
  if (diff) return { kind: 'diff', text: lines.join('\n') };
  if (run.kind === 'code' || run.kind === 'diff') return { kind: 'code', text: lines.join('\n') };
  // A folder or file on a line of its own.
  if (run.kind === 'text' && lines.length === 1 && /^[~/][^\s]*$/.test(lines[0].trim())) return { kind: 'code', text: lines[0].trim() };
  if (run.kind === 'fenced') {
    // A command stays code; a plan or an explanation reads as text.
    const prose = lines.filter((l) => proseLine(l)).length;
    if (commandish || (lines.length <= 3 && prose * 2 < lines.length) || (lines.length > 3 && prose === 0)) return { kind: 'code', text: lines.join('\n') };
  }
  return { kind: 'text', text: reflow(lines).join('\n').trim() };
}

/** A line of words rather than code: four or more words, mostly letters. */
function proseLine(line) {
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  const words = tokens.filter((w) => /^[\p{L}][\p{L}’'-]*[.,:;!?]?$/u.test(w)).length;
  return words >= 4 && words / tokens.length >= 0.6;
}

/** The blocks as plain text, for the voice, the orchestrator and notifications. */
function detailText(blocks) {
  return blocks
    .map((b) => (b.kind === 'answers' ? b.pairs.map(([k, v]) => `${k}: ${v}`).join('\n') : b.text))
    .join('\n')
    .slice(0, 900);
}

/**
 * A dialog drawn like one: options with a highlight and key hints under them
 * (for screens herdr does not report as blocked).
 */
export function isDialog(q) {
  return Boolean(q && q.options.length && q.selected !== null && /\b(?:esc|enter)\b/i.test(q.hint));
}

/** Short plain-text form for the orchestrator and the voice. */
export function describeQuestion(q) {
  if (!q) return '';
  const lines = [];
  if (q.heading) lines.push(`Dialog: ${q.heading}`);
  if (q.step?.of > 1) lines.push(`Question ${q.step.at ?? '?'} of ${q.step.of}`);
  lines.push(`Question: ${q.title || (q.review ? 'Send these answers?' : '')}`);
  if (q.detail) lines.push(`Context: ${q.detail.replace(/\n+/g, ' / ').slice(0, 400)}`);
  if (q.options?.length) {
    const opts = q.options.map((o, k) => `${k + 1}) ${o.label}${o.checked ? ' [ticked]' : ''}${o.free ? ' (answer with your own text: --text)' : ''}`).join('  ');
    lines.push(`Options: ${opts}`);
    if (q.multi) lines.push(`Several can be ticked: answer with --pick and the numbers to tick, e.g. --pick "1 3"${takesOwnWords(q) ? '; add --text "…" for an answer in the user\'s own words' : ''}.`);
    if (q.auto) lines.push('It goes on without an answer soon.');
  }
  return lines.join('\n');
}

/** Can an answer in your own words go along with the ticks? */
export function takesOwnWords(q) {
  return Boolean(q.multi?.submit?.option !== undefined && q.options.some((o) => o.free === 'type'));
}

/** Do two parses show the same question (what it is about included)? */
export function sameQuestion(a, b) {
  return Boolean(a?.id && a.id === b?.id);
}
