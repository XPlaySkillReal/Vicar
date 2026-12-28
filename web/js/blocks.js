// A thread's items (host/src/thread.js) put in the order and the groups the
// chat shows them in. Pure functions, no DOM: views/items.js draws the blocks.
//
// What the agent did between two messages is one block of steps. Once a turn
// is over, its steps fold into a single line ("Worked for 2 min") and what is
// left are your message, the answer, the plan and the changed files.

const WORK = new Set(['tool', 'thinking']);
const hidden = (i) => (i.type === 'text' && (i.hidden || (!i.text?.trim() && !i.streaming))) || (i.type === 'thinking' && !i.text?.trim() && !i.streaming);

/** [{ type, key, ... }] for the items of one level, oldest first. */
export function layout(items) {
  const out = [];
  for (const turn of turnsOf(items.filter((i) => !hidden(i)))) {
    const end = turn.find((i) => i.type === 'turn');
    const rest = turn.filter((i) => i.type !== 'turn');
    out.push(...(end ? closed(rest, end) : running(rest)));
  }
  return out;
}

function turnsOf(items) {
  const turns = [];
  const byTurn = new Map();
  let last;
  for (const i of items) {
    // What came between two turns (a notice, a compaction) stands alone.
    const id = i.turn ?? null;
    // A command of the project you ran meanwhile does not cut a turn in two.
    if (id && byTurn.has(id)) {
      byTurn.get(id).push(i);
      continue;
    }
    if (!turns.length || id !== last) turns.push([]);
    turns.at(-1).push(i);
    if (id) byTurn.set(id, turns.at(-1));
    last = id;
  }
  return turns;
}

/** In the order it happened, steps and subagents next to each other as one block. */
function running(items) {
  const out = [];
  for (const i of items) {
    const type = WORK.has(i.type) ? 'steps' : i.type === 'subagent' ? 'agents' : null;
    if (!type) out.push({ type: i.type, key: i.id, item: i });
    else if (out.at(-1)?.type === type) out.at(-1).items.push(i);
    else out.push({ type, key: `${type}:${i.id}`, items: [i] });
  }
  return out;
}

// A compaction you asked for is what came of the turn; one that just happened is not.
const folds = (i, answer) => WORK.has(i.type) || i.type === 'todos' || (i.type === 'compaction' && !i.cleared && i.auto !== false) || (i.type === 'text' && i !== answer) || (i.type === 'ask' && i.state !== 'open') || (i.type === 'plan' && i.state === 'replaced');

function closed(items, end) {
  const out = [];
  // Between two messages of yours: the steps, then what came of them.
  const parts = [[]];
  for (const i of items) {
    if (i.type === 'user') {
      if (parts.at(-1).length) parts.push([]);
      parts.at(-1).push(i);
    } else parts.at(-1).push(i);
  }
  parts.forEach((part, n) => {
    const said = part.filter((i) => i.type === 'user');
    const work = part.filter((i) => i.type !== 'user');
    const answer = work.findLast((i) => i.type === 'text');
    const inside = work.filter((i) => folds(i, answer));
    const outside = work.filter((i) => !folds(i, answer) && i.type !== 'changes');
    out.push(...said.map((i) => ({ type: 'user', key: i.id, item: i })));
    const last = n === parts.length - 1;
    if (inside.length || (last && end.state !== 'done')) {
      out.push({ type: 'worked', key: `worked:${inside[0]?.id ?? end.id}`, blocks: running(inside), steps: inside.filter((i) => i.type === 'tool').length, ms: last ? end.ms : null, state: last ? end.state : 'done' });
    }
    out.push(...running(outside));
    if (last) out.push(...items.filter((i) => i.type === 'changes').map((i) => ({ type: 'changes', key: i.id, item: i })));
  });
  return out;
}

/** What the latest list of tasks says, or null once all is done. */
export const latestTodos = (items) => items.findLast((i) => i.type === 'todos')?.list ?? null;
