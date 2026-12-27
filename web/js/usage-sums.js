// The rows of /api/usage (one per day, agent, model, folder and machine) added
// up for the usage page. Pure, no DOM.

export const MEASURES = {
  cost: (r) => r.cost,
  tokens: (r) => r.input + r.output + r.cacheRead + r.cacheWrite,
  turns: (r) => r.turns,
};

/** [{ key, total, rows }] by `of(row)`, largest first. */
export function sumBy(rows, of, measure) {
  const out = new Map();
  for (const r of rows) {
    const key = of(r);
    const g = out.get(key) ?? { key, total: 0, rows: [] };
    g.total += MEASURES[measure](r);
    g.rows.push(r);
    out.set(key, g);
  }
  return [...out.values()].sort((a, b) => b.total - a.total);
}

/** Every day of the range, also those with nothing: [{ day, total, parts: { agent: n } }]. */
export function perDay(rows, days, measure, today = new Date()) {
  const list = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    list.push({ day: [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-'), total: 0, parts: {} });
  }
  const at = new Map(list.map((x) => [x.day, x]));
  for (const r of rows) {
    const x = at.get(r.day);
    if (!x) continue;
    const n = MEASURES[measure](r);
    x.total += n;
    x.parts[r.agent] = (x.parts[r.agent] ?? 0) + n;
  }
  return list;
}

/** A clean end for the axis: 1, 2 or 5 times a power of ten. */
export function niceMax(n) {
  if (!(n > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(n));
  return [1, 2, 5, 10].find((m) => m * p >= n) * p;
}
