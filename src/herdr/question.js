// Reads the question or approval dialog an agent shows when herdr reports it
// as "blocked", straight off its screen. herdr says *that* an agent needs
// attention; what it asks only exists as text in the terminal.
//
// Two shapes cover the agent CLIs we know:
// - vertical menus with a pointer on the highlighted row (Claude Code, Codex,
//   Antigravity CLI, Qwen Code, ...):   ❯ 1. Yes / 2. No
// - a row of buttons where the highlighted one has its own background color
//   (OpenCode, Kilo):                   Allow once   Allow always   Reject
//
// The result says which option is highlighted, so an answer can move there
// with the arrow keys and confirm with Enter. Anything else returns null and
// the user answers in the terminal.

const POINTER = /^(\s*)([❯›>▶▸➤→●◉])(\s+)(\S.*)$/;
const UNSELECTED = new Set(['○', '◯', '◦']);
const SOLID_RULE = /^\s*[─━═]{12,}[─━═\s]*$/;
const DASHED_RULE = /^\s*[╌┄┈╍┅┉─━═\-]{12,}\s*$/;
const BORDER = /^(\s*)[┃│║▌▐](?=\s|$)/;
const HINT = /\b(?:enter|esc|tab|ctrl\+|shift\+|alt\+|navigate|select|confirm|cancel|amend|fullscreen|dismiss|to expand)\b|[↑↓⇆←→]/i;
const MAX_TRAILING = 6; // lines allowed below the options (footers, status bar)
const RADIO = new Set(['●', '◉']);

/** Replace a left border (┃ │ ║) with a space, keeping every column in place. */
function unbox(line) {
  return line.replace(BORDER, (_m, sp) => `${sp} `).replace(/\s+$/, '');
}

function indent(line) {
  return line.length - line.trimStart().length;
}

/**
 * @param {string} text  the visible screen as plain text
 * @param {string} [ansi] the same screen with colors (needed for button rows)
 * @returns {null | {layout, title, detail, options: {label, description?, free?: 'type'|'enter'}[], selected, keys: {next, prev}}}
 */
export function parseQuestion(text, ansi = '') {
  const raw = String(text ?? '').split('\n');
  const lines = raw.map(unbox);
  lines.raw = raw;
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  if (last < 0) return null;
  const q = vertical(lines, last) ?? numbered(lines, last, ansi) ?? horizontal(lines, last, ansi);
  if (q) {
    for (const o of q.options) {
      const free = FREE_TEXT.find(([re]) => re.test(o.label));
      if (free) o.free = free[1];
    }
  }
  return q;
}

// Options that take your own words, and how. Only labels known to behave so:
// typing into an ordinary option could press its shortcut keys instead.
// - 'type':  a text field while highlighted; typing replaces the label, Enter
//            sends it (Claude Code's "Type something else").
// - 'enter': Enter opens a field under it; type, then Enter sends it
//            (OpenCode's and Kilo's "Type your own answer", Antigravity
//            CLI's "Write-in...").
const FREE_TEXT = [
  [/^type something\b/i, 'type'],
  [/^type your own answer\b/i, 'enter'],
  [/^write-in\b/i, 'enter'],
];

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
    const col = markerCol + m[2].length + m[3].length; // where option labels start
    // ● is also the bullet of transcript lines; as a pointer it needs ○ siblings.
    const radio = RADIO.has(m[2]);
    const isOption = (line) => {
      if (!line.trim()) return false;
      if (!radio && indent(line) === col) return true;
      const ch = line[markerCol];
      return (ch === m[2] || UNSELECTED.has(ch)) && indent(line.slice(markerCol + 1)) + markerCol + 1 === col;
    };
    const belongs = (line) => line.trim() && (isOption(line) || indent(line) > col);
    let start = i;
    while (start > 0 && belongs(lines[start - 1])) start--;
    let end = i;
    while (end < last && belongs(lines[end + 1])) end++;
    while (start < i && !isOption(lines[start])) start++; // a group starts with an option

    const options = [];
    let selected = null;
    for (let k = start; k <= end; k++) {
      const line = lines[k];
      if (k === i || isOption(line)) {
        if (k === i) selected = options.length;
        const raw = line.slice(col).trim();
        const num = /^(\d+)[.)]\s+(.*)$/.exec(raw);
        options.push({ label: num ? num[2] : raw, ...(num ? { number: Number(num[1]) } : {}) });
      } else if (options.length) {
        const prev = options.at(-1);
        prev.description = prev.description ? `${prev.description} ${line.trim()}` : line.trim();
      }
    }
    // A dialog sits at the bottom of the screen, under everything else.
    if (options.length < 2 || last - end > MAX_TRAILING) return null;
    const { title, detail } = questionAbove(lines, start);
    return { layout: 'vertical', title, detail, options, selected, keys: { next: 'down', prev: 'up' } };
  }
  return null;
}

// --- numbered lists highlighted by color --------------------------------------------

// "1. Rot / 2. Grün / 3. Blau" with no pointer: the highlighted row has its own
// background or color (OpenCode's and Kilo's questions).
const NUMBERED = /^(\s*)(\d{1,2})[.)]\s+(\S.*)$/;

function numbered(lines, last, ansi) {
  if (!ansi) return null;
  const ansiLines = String(ansi).split('\n').map((l) => l.replace(/\r$/, ''));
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
    const keys = styles.map((x) => x.key);
    const counts = new Map();
    for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
    let selected = null;
    const odd = [...counts].filter(([, n]) => n === 1);
    if (counts.size === 2 && odd.length === 1) selected = keys.indexOf(odd[0][0]);
    else if (counts.size === 2 && keys.length === 2) {
      const differs = styles.map((x) => x.key !== x.base);
      if (differs.filter(Boolean).length === 1) selected = differs.indexOf(true);
    }
    if (selected === null) return null;
    const { title, detail } = questionAbove(lines, start);
    return { layout: 'vertical', title, detail, options, selected, keys: { next: 'down', prev: 'up' } };
  }
  return null;
}

// --- button rows ----------------------------------------------------------------

function horizontal(lines, last, ansi) {
  if (!ansi) return null;
  const ansiLines = String(ansi).split('\n').map((l) => l.replace(/\r$/, ''));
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
    // The highlighted button is the one whose style differs from the rest.
    const counts = new Map();
    for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
    let selected = null;
    if (counts.size === 2) {
      const odd = [...counts].filter(([, n]) => n === 1);
      if (odd.length === 1) selected = keys.indexOf(odd[0][0]);
      else if (keys.length === 2) {
        // Two buttons: the highlighted one differs from the gap around it.
        const base = cells[Math.max(0, plain.indexOf(buttons[0].text) - 1)]?.key;
        const differs = keys.map((k) => k !== base);
        if (differs.filter(Boolean).length === 1) selected = differs.indexOf(true);
      }
    }
    if (selected === null) continue;
    const { title, detail } = questionAbove(lines, i);
    return {
      layout: 'horizontal',
      title,
      detail,
      options: buttons.map((b) => ({ label: b.text })),
      selected,
      keys: { next: 'right', prev: 'left' },
    };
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

// --- the question itself ----------------------------------------------------------

/** The text above the options: inside the dialog's frame, or up to a solid rule or a wide gap. */
function questionAbove(lines, optionsStart) {
  const out = [];
  let blanks = 0;
  // A dialog drawn with a left border (OpenCode) ends where the border does.
  const frame = /^(\s*)([┃│║▌▐])/.exec(lines.raw?.[optionsStart] ?? '');
  for (let k = optionsStart - 1; k >= 0 && out.length < 12; k--) {
    if (frame && lines.raw[k]?.[frame[1].length] !== frame[2]) break;
    const raw = lines[k];
    if (SOLID_RULE.test(raw)) break;
    if (!raw.trim()) {
      if (++blanks >= 3 && out.length) break;
      continue;
    }
    blanks = 0;
    if (DASHED_RULE.test(raw)) continue;
    out.unshift(raw.trim());
  }
  // The question is the last sentence that ends in "?"; without one, the
  // first line is the dialog's heading. The rest is context.
  let title = null;
  for (let k = out.length - 1; k >= 0 && title === null; k--) {
    const q = /^(.*?\?)(?:\s|$)/.exec(out[k]);
    if (!q) continue;
    title = out[k].endsWith('?') ? out[k] : q[1];
    const rest = out[k].slice(title.length).trim();
    if (rest) out[k] = rest;
    else out.splice(k, 1);
  }
  if (title === null) title = (out.shift() ?? '').replace(/^[△⚠!*#•]\s*/, '');
  return { title: title.slice(0, 300), detail: out.join('\n').slice(-900) };
}

/** Short plain-text form for the orchestrator and the voice. */
export function describeQuestion(q) {
  if (!q) return '';
  const lines = [`Question: ${q.title}`];
  if (q.detail) lines.push(`Context: ${q.detail.replace(/\n+/g, ' / ').slice(0, 400)}`);
  if (q.options?.length) lines.push(`Options: ${q.options.map((o, k) => `${k + 1}) ${o.label}${o.free ? ' (answer with your own text: --text)' : ''}`).join('  ')}`);
  return lines.join('\n');
}

/** Do two parses show the same choice (same option labels)? */
export function sameChoice(a, b) {
  if (!a?.options || !b?.options || a.options.length !== b.options.length) return false;
  return a.options.every((o, k) => o.label === b.options[k].label);
}
