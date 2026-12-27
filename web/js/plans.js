// What a plan of the orchestrator waits for, in words (plans.js on the server).

import { tr } from './i18n.js';

/** `time(ms)` writes a moment, `day(0-6)` a weekday, for whoever reads it. */
export function planWhen(p, { time, day }) {
  const every = p.every && (p.every.ms ? tr('every {time}', { time: span(p.every.ms) }) : p.every.days.length === 7 ? tr('every day') : tr('every {time}', { time: p.every.days.map((d) => day(d)).join(', ') }));
  return [
    every,
    p.at ? (every ? tr('next {time}', { time: time(p.at) }) : time(p.at)) : null,
    p.online && tr('when {name} is reachable', { name: p.online.label }),
    p.offline && tr('when {name} is not reachable', { name: p.offline.label }),
    p.reach && tr('when {name} is reachable', { name: p.reach }),
    p.done && tr('when {name} is done', { name: p.done.label }),
    p.after && tr('after “{name}”', { name: p.after.label }),
  ]
    .filter(Boolean)
    .join(' · ');
}

function span(ms) {
  const min = Math.round(ms / 60_000);
  return min % 1440 === 0 ? `${min / 1440} d` : min % 60 === 0 ? `${min / 60} h` : `${min} min`;
}
