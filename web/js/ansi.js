// ANSI (SGR) to HTML for terminal screens read from herdr. Handles 16, 256
// and truecolor, bold/dim/italic/underline/inverse; ignores cursor movement.

export const BASE = [
  '#1d1f21', '#cc6666', '#b5bd68', '#f0c674', '#81a2be', '#b294bb', '#8abeb7', '#c5c8c6',
  '#666666', '#d54e53', '#b9ca4a', '#e7c547', '#7aa6da', '#c397d8', '#70c0b1', '#eaeaea',
];

function color256(n) {
  if (n < 16) return BASE[n];
  if (n < 232) {
    n -= 16;
    const v = [0, 95, 135, 175, 215, 255];
    return `rgb(${v[Math.floor(n / 36)]},${v[Math.floor(n / 6) % 6]},${v[n % 6]})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ESCAPE = /\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/;
const ESCAPES = new RegExp(ESCAPE, 'g');

/** Text without its colors and other escape sequences. */
export const stripAnsi = (text) => String(text ?? '').replace(ESCAPES, '');

/** The first `col` characters of a line, colors kept (escape sequences take no room). */
export function cutAnsi(line, col) {
  const esc = new RegExp(ESCAPE, 'y');
  let out = '';
  let seen = 0;
  let i = 0;
  while (i < line.length && seen < col) {
    esc.lastIndex = i;
    const m = esc.exec(line);
    if (m) {
      out += m[0];
      i += m[0].length;
      continue;
    }
    out += line[i];
    i += 1;
    seen += 1;
  }
  return `${out.replace(/\s+$/, '')}\x1b[0m`;
}

export function ansiToHtml(input) {
  const text = String(input ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC
    .replace(/\x1b\[[0-9;?]*[A-HJKSTfhlnsu]/g, '') // cursor & modes
    .replace(/\x1b[()][A-Z0-9]/g, '')
    .replace(/\r/g, '');
  let out = '';
  let st = {};
  let open = false;
  const re = /\x1b\[([0-9;:]*)m/g;
  let last = 0;
  let m;
  const flush = (chunk) => {
    if (!chunk) return;
    out += esc(chunk);
  };
  const openSpan = () => {
    if (open) out += '</span>';
    open = false;
    let fg = st.fg;
    let bg = st.bg;
    if (st.inverse) [fg, bg] = [bg ?? 'var(--term-bg)', fg ?? 'var(--term-text)'];
    const css = [];
    if (fg) css.push(`color:${fg}`);
    if (bg) css.push(`background:${bg}`);
    if (st.bold) css.push('font-weight:700');
    if (st.dim) css.push('opacity:.65');
    if (st.italic) css.push('font-style:italic');
    if (st.underline) css.push('text-decoration:underline');
    if (css.length) {
      out += `<span style="${css.join(';')}">`;
      open = true;
    }
  };
  while ((m = re.exec(text))) {
    flush(text.slice(last, m.index));
    last = re.lastIndex;
    const codes = m[1] === '' ? [0] : m[1].split(/[;:]/).map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) st = {};
      else if (c === 1) st.bold = true;
      else if (c === 2) st.dim = true;
      else if (c === 3) st.italic = true;
      else if (c === 4) st.underline = true;
      else if (c === 7) st.inverse = true;
      else if (c === 22) st.bold = st.dim = false;
      else if (c === 23) st.italic = false;
      else if (c === 24) st.underline = false;
      else if (c === 27) st.inverse = false;
      else if (c >= 30 && c <= 37) st.fg = BASE[c - 30];
      else if (c >= 90 && c <= 97) st.fg = BASE[c - 90 + 8];
      else if (c >= 40 && c <= 47) st.bg = BASE[c - 40];
      else if (c >= 100 && c <= 107) st.bg = BASE[c - 100 + 8];
      else if (c === 39) st.fg = null;
      else if (c === 49) st.bg = null;
      else if (c === 38 || c === 48) {
        const key = c === 38 ? 'fg' : 'bg';
        if (codes[i + 1] === 5) {
          st[key] = color256(codes[i + 2] ?? 0);
          i += 2;
        } else if (codes[i + 1] === 2) {
          st[key] = `rgb(${codes[i + 2] ?? 0},${codes[i + 3] ?? 0},${codes[i + 4] ?? 0})`;
          i += 4;
        }
      }
    }
    openSpan();
  }
  flush(text.slice(last));
  if (open) out += '</span>';
  return out.replace(/\x1b/g, '');
}
