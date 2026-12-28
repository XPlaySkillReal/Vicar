// What the overviews of Memory and the Souffleur add up, and where the notes
// of the second brain stand in their map. Pure, no DOM.

/** The local day of a moment, "2030-01-31". */
export const dayOf = (ts) => {
  const d = new Date(ts);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};

/** Entries under the day they happened: [{ day, ts, items }], in the order given. */
export function byDay(items) {
  const out = [];
  for (const x of items) {
    const day = dayOf(x.ts);
    if (out.at(-1)?.day !== day) out.push({ day, ts: x.ts, items: [] });
    out.at(-1).items.push(x);
  }
  return out;
}

/** What became of a sent task, in the groups the page shows. */
export const OUTCOME = { enhanced: 'improved', kept: 'fine', quick: 'asis', command: 'asis', long: 'asis', question: 'asked', fallback: 'failed' };

export const words = (text) => String(text ?? '').split(/\s+/).filter(Boolean).length;

/** The sent tasks in numbers. */
export function taskSums(items) {
  const outcomes = { improved: 0, fine: 0, asis: 0, asked: 0, failed: 0 };
  const rules = new Map();
  const notes = new Map();
  const learned = new Map();
  const took = [];
  let up = 0;
  let down = 0;
  const count = (map, id, title) => map.set(id, { id, title, n: (map.get(id)?.n ?? 0) + 1 });
  for (const d of items) {
    const group = OUTCOME[d.mode] ?? 'asis';
    outcomes[group]++;
    if (d.rating > 0) up++;
    if (d.rating < 0) down++;
    if (group !== 'improved' && group !== 'fine') continue;
    took.push(d.ms);
    if (group !== 'improved') continue;
    for (const r of d.rules ?? []) if (r.applied) count(rules, r.id, r.title);
    for (const x of d.notes ?? []) count(notes, x.id, x.title);
    for (const x of d.learned ?? []) count(learned, x.id, x.text);
  }
  took.sort((a, b) => a - b);
  return { outcomes, up, down, median: took.length ? took[Math.floor((took.length - 1) / 2)] : null, rules: [...rules.values()].sort((a, b) => b.n - a.n), notes, learned };
}

const MAX_NODES = 80;

/**
 * The notes that are linked, with the links between them:
 * { nodes: [{ title, degree, missing }], edges: [[from, to]], alone, more }.
 * A link to a note nobody has written yet is a node too (`missing`).
 */
export function linkMap(pages, max = MAX_NODES) {
  const key = (t) => t.toLowerCase();
  const nodes = new Map(pages.map((p) => [key(p.title), { title: p.title, degree: 0, missing: false }]));
  const pairs = new Map();
  for (const p of pages) {
    for (const link of p.links) {
      const [a, b] = [key(p.title), key(link)];
      if (a === b) continue;
      if (!nodes.has(b)) nodes.set(b, { title: link, degree: 0, missing: true });
      const pair = [a, b].sort().join('\n');
      if (pairs.has(pair)) continue;
      pairs.set(pair, [a, b]);
      nodes.get(a).degree++;
      nodes.get(b).degree++;
    }
  }
  const linked = [...nodes.entries()].filter(([, n]) => n.degree).sort((x, y) => y[1].degree - x[1].degree || x[0].localeCompare(y[0]));
  const kept = linked.slice(0, max);
  const at = new Map(kept.map(([k], i) => [k, i]));
  return {
    nodes: kept.map(([, n]) => n),
    edges: [...pairs.values()].filter(([a, b]) => at.has(a) && at.has(b)).map(([a, b]) => [at.get(a), at.get(b)]),
    alone: pages.length - linked.filter(([, n]) => !n.missing).length,
    more: linked.length - kept.length,
  };
}

/**
 * A place for every node on a surface of that size: linked ones close, others
 * apart, and room for the label below each. The same notes always stand the same.
 * `room(node)` is the width its label takes.
 */
export function placeNodes({ nodes, edges }, width, height, room = () => 60) {
  const n = nodes.length;
  if (!n) return [];
  const ideal = 0.75 * Math.sqrt((width * height) / n);
  const turn = Math.PI * (3 - Math.sqrt(5));
  const p = nodes.map((_, i) => ({ x: width / 2 + Math.sqrt((i + 0.5) / n) * width * 0.4 * Math.cos(i * turn), y: height / 2 + Math.sqrt((i + 0.5) / n) * height * 0.4 * Math.sin(i * turn) }));
  const steps = 220;
  for (let s = 0; s < steps; s++) {
    const move = p.map((a) => ({ x: (width / 2 - a.x) * 0.06, y: (height / 2 - a.y) * 0.06 * (width / height) }));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = p[i].x - p[j].x || 0.1;
        const dy = p[i].y - p[j].y || 0.1;
        const d2 = dx * dx + dy * dy;
        if (d2 > 6 * ideal * ideal) continue; // or groups without a link between them drift to the corners
        const f = (ideal * ideal) / d2;
        move[i].x += dx * f;
        move[i].y += dy * f;
        move[j].x -= dx * f;
        move[j].y -= dy * f;
      }
    }
    for (const [i, j] of edges) {
      const dx = p[i].x - p[j].x;
      const dy = p[i].y - p[j].y;
      const f = Math.hypot(dx, dy) / ideal / 2;
      move[i].x -= dx * f;
      move[i].y -= dy * f;
      move[j].x += dx * f;
      move[j].y += dy * f;
    }
    const most = (width / 10) * (1 - s / steps) + 0.5;
    p.forEach((a, i) => {
      const len = Math.hypot(move[i].x, move[i].y) || 1;
      a.x += (move[i].x / len) * Math.min(len, most);
      a.y += (move[i].y / len) * Math.min(len, most);
    });
  }
  // Use the whole surface, then push apart what still covers another's label.
  const half = nodes.map((x) => Math.min(room(x), width - 8) / 2);
  const span = (k) => [Math.min(...p.map((a) => a[k])), Math.max(...p.map((a) => a[k]))];
  const [x0, x1] = span('x');
  const [y0, y1] = span('y');
  const side = Math.min(Math.max(...half) + 4, width / 2);
  for (const a of p) {
    a.x = x1 - x0 < 1 ? width / 2 : side + ((a.x - x0) / (x1 - x0)) * (width - 2 * side);
    a.y = y1 - y0 < 1 ? height / 2 : 18 + ((a.y - y0) / (y1 - y0)) * (height - 54);
  }
  for (let round = 0; round < 80; round++) {
    let hit = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = p[j].x - p[i].x;
        const dy = p[j].y - p[i].y;
        const ox = half[i] + half[j] + 8 - Math.abs(dx);
        const oy = 40 - Math.abs(dy);
        if (ox <= 0 || oy <= 0) continue;
        hit = true;
        const k = ox < oy ? 'x' : 'y';
        const by = (Math.min(ox, oy) / 2 + 0.5) * ((k === 'x' ? dx : dy) < 0 ? -1 : 1);
        p[i][k] -= by;
        p[j][k] += by;
      }
    }
    p.forEach((a, i) => {
      a.x = Math.max(half[i] + 4, Math.min(width - half[i] - 4, a.x));
      a.y = Math.max(16, Math.min(height - 32, a.y));
    });
    if (!hit) break;
  }
  return p;
}
