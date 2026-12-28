// "/" commands. What an agent offers comes from the agent itself and runs there.
// A few are about the thread, not the conversation (its model, its title): Vicar
// carries those out for every agent, so that what the page shows stays true.

import { clip } from './util.js';

const MAX = 500;
const text = (v, max) => (typeof v === 'string' && v.trim() ? clip(v.replace(/\s+/g, ' ').trim(), max).split('\n')[0] : undefined);

/** The command a message starts with: { name, args }, or null. */
export function commandIn(message) {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(String(message ?? '').trim());
  return m && { name: m[1], args: m[2] ?? '' };
}

export const answersTo = (c, name) => c.name === name || Boolean(c.aliases?.includes(name));

/**
 * A list in the same words for every agent: { name, note?, hint?, aliases?, skill?, dollar? }.
 * `dollar`: it can also stand in the middle of a message, as "$name".
 */
export function clean(list) {
  const out = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    if (typeof c?.name !== 'string' || !/^[^\s/]\S*$/.test(c.name) || out.has(c.name) || out.size >= MAX) continue;
    const aliases = (Array.isArray(c.aliases) ? c.aliases : []).filter((a) => typeof a === 'string' && /^\S+$/.test(a));
    out.set(c.name, { name: c.name, note: text(c.note, 300), hint: text(c.hint, 120), ...(aliases.length ? { aliases } : {}), ...(c.skill ? { skill: true } : {}), ...(c.dollar ? { dollar: true } : {}) });
  }
  return [...out.values()];
}

const OWN = [
  { name: 'clear', aliases: ['new', 'reset'], note: 'Start over with an empty context; the messages stay here', live: true },
  { name: 'model', hint: '<model>', note: 'Change the model' },
  { name: 'effort', hint: '<level>', note: 'Change how much it thinks' },
  { name: 'plan', hint: '[what to plan]', note: 'Work out a plan first and change nothing' },
  { name: 'rename', hint: '<title>', note: 'Rename this thread', live: true },
];

/** The agent's commands and Vicar's own; the agent's count where both have one. `live`: for a thread that is there already. */
export function withOwn(list, { live = true } = {}) {
  const own = OWN.filter((o) => (live || !o.live) && !list.some((c) => answersTo(c, o.name)));
  return [...own.map(({ live: _, ...o }) => ({ ...o, own: true })), ...list];
}

export const isOwn = (name) => OWN.some((o) => answersTo(o, name));

/** The model meant by what was typed: its id, its name, or the only one that has it in there. */
export function findModel(models, typed) {
  const q = typed.trim().toLowerCase();
  if (q === 'default') return models.find((m) => m.id === '') ?? null;
  const names = (m) => [m.id, m.label ?? ''].map((x) => x.toLowerCase());
  const exact = models.find((m) => names(m).includes(q));
  if (exact) return exact;
  const some = models.filter((m) => names(m).some((n) => n.includes(q)));
  return some.length === 1 ? some[0] : null;
}

/**
 * Carries out one of Vicar's own. Gives the message that is left for the agent
 * (`/plan <what>`), or null when that was all.
 */
export async function runOwn(thread, { name, args }, message, models) {
  const { meta } = thread;
  const own = OWN.find((o) => answersTo(o, name)).name;
  const given = args.trim();
  if (own === 'clear') {
    meta.session = null;
    if (thread.driver?.fresh) await thread.driver.fresh();
    else thread.closeDriver();
    thread.cleared();
  } else if (own === 'plan') {
    thread.update({ plan: true });
    if (given) return { ...message, text: args };
    thread.notice('It plans first now and changes nothing until you say so.');
  } else if (own === 'rename') {
    if (!given) throw new Error('Say the title: /rename <title>');
    thread.update({ title: given.split('\n')[0] });
    thread.notice(`This thread is now called “${meta.title}”.`);
  } else {
    const list = await models();
    const now = list.find((m) => m.id === (meta.model || ''));
    if (own === 'model') {
      const names = list.map((m) => m.id || 'default').slice(0, 30).join(', ');
      if (!given) thread.notice(`Model: ${now?.label ?? (meta.model || 'default')}. Possible: ${names}`);
      else {
        // Claude Code also takes full names that are not in its list.
        const m = findModel(list, given) ?? (meta.agent === 'claude' && /^claude-[\w.[\]-]+$/.test(given) ? { id: given, label: given } : null);
        if (!m) throw new Error(`No single model fits “${given}”. Possible: ${names}`);
        thread.update({ model: m.id, ...(meta.effort && m.efforts && !m.efforts.includes(meta.effort) ? { effort: '' } : {}) });
        thread.notice(`Model: ${m.label ?? m.id}`);
      }
    } else {
      const levels = now?.efforts ?? [];
      const level = given.toLowerCase();
      if (!given) thread.notice(`Effort: ${meta.effort || 'default'}. Possible: ${['default', ...levels].join(', ')}`);
      else if (['default', 'auto'].includes(level) || levels.includes(level)) {
        thread.update({ effort: levels.includes(level) ? level : '' });
        thread.notice(`Effort: ${meta.effort || 'default'}`);
      } else throw new Error(levels.length ? `There is no effort “${given}” here. Possible: ${['default', ...levels].join(', ')}` : 'This model has no effort levels.');
    }
  }
  return null;
}
