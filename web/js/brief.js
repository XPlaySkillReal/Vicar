// An agent's answer in a few lines, for the overview: how it starts, and up to
// three of its points, those with something in bold first. Used where the
// orchestrator gave no short version of its own.

const LEAD = 180;
const POINT = 110;
const POINTS = 3;

/** Ends at a sentence or a word; bold and code that were cut open are closed. */
export function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = Math.max(...['. ', '! ', '? '].map((e) => cut.lastIndexOf(e)));
  let out = sentence > max / 3 ? cut.slice(0, sentence + 1) : cut.replace(/\s+\S*$/, '').replace(/[\s,;:*`–-]+$/, '') + '…';
  if (out.split('`').length % 2 === 0) out += '`';
  if (out.split('**').length % 2 === 0) out += '**';
  return out;
}

export function brief(text) {
  const lines = String(text ?? '').replace(/^\s*```[\s\S]*?(?:^\s*```\s*$|(?![\s\S]))/gm, '\n').split('\n');
  const lead = [];
  const points = [];
  let open = true; // the first paragraph still goes on
  for (const l of lines) {
    const t = l.trim();
    const item = /^(?:[-*+•]|\d+[.)])\s+(.*)/.exec(t);
    if (item) points.push(item[1]);
    if (item || !t || /^(#|\||>|[-*_]{3,}$)/.test(t)) {
      if (lead.length) open = false;
    } else if (open && !(points.length && !lead.length)) lead.push(t);
  }
  const marked = points.filter((p) => p.includes('**'));
  const chosen = new Set([...new Set([...marked, ...points])].slice(0, POINTS));
  const list = points.filter((p) => chosen.delete(p)).map((p) => `- ${clip(p, POINT)}`);
  return [clip(lead.join(' '), LEAD), list.join('\n')].filter(Boolean).join('\n\n');
}
