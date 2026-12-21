// What changed between two texts, by line and then by word. Shared by the web
// UI (the comparison) and the server (the digest the Souffleur learns from).
// Returns [{ op: 'same' | 'del' | 'add', text }]; joining same+del gives the
// old text, same+add the new one.

const MAX_CELLS = 4e6;

/** Longest common subsequence over two token arrays. */
function diffTokens(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out = a.slice(0, start).map((text) => ({ op: 'same', text }));
  const n = endA - start;
  const m = endB - start;
  if (n * m > MAX_CELLS) {
    for (let i = start; i < endA; i++) out.push({ op: 'del', text: a[i] });
    for (let j = start; j < endB; j++) out.push({ op: 'add', text: b[j] });
  } else {
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] = a[start + i] === b[start + j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        out.push({ op: 'same', text: a[start + i] });
        i++;
        j++;
      } else if (i < n && (j >= m || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) out.push({ op: 'del', text: a[start + i++] });
      else out.push({ op: 'add', text: b[start + j++] });
    }
  }
  for (let i = endA; i < a.length; i++) out.push({ op: 'same', text: a[i] });
  return out;
}

function merge(parts) {
  const out = [];
  for (const p of parts) {
    if (!p.text) continue;
    if (out.at(-1)?.op === p.op) out.at(-1).text += p.text;
    else out.push({ ...p });
  }
  return out;
}

const lines = (t) => String(t ?? '').match(/[^\n]*\n|[^\n]+$/g) ?? [];
const words = (t) => t.match(/\s+|[^\s]+/g) ?? [];

export function diffText(before, after) {
  const out = [];
  let del = '';
  let add = '';
  const flush = () => {
    if (del && add) {
      const fine = diffTokens(words(del), words(add));
      const kept = fine.filter((p) => p.op === 'same' && p.text.trim()).reduce((n, p) => n + p.text.length, 0);
      // Barely anything in common: two blocks read better than confetti.
      if (kept * 3 >= Math.min(del.length, add.length)) out.push(...fine);
      else out.push({ op: 'del', text: del }, { op: 'add', text: add });
    } else out.push({ op: 'del', text: del }, { op: 'add', text: add });
    del = '';
    add = '';
  };
  for (const p of diffTokens(lines(before), lines(after))) {
    if (p.op === 'del') del += p.text;
    else if (p.op === 'add') add += p.text;
    else {
      flush();
      out.push(p);
    }
  }
  flush();
  return merge(out);
}
