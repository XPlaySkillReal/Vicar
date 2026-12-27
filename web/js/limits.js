// The usage limits of an account, by the names the agents give them.

import { tr } from './i18n.js';

/** "five_hour" -> "5 hours"; a window of n minutes ("300m") the same way. */
export function limitName(id, say = tr) {
  const known = { five_hour: '5 hours', primary: '5 hours', seven_day: 'Week', secondary: 'Week', seven_day_opus: 'Week, Opus', seven_day_sonnet: 'Week, Sonnet' }[id];
  if (known) return say(known);
  const [, minutes, whose] = /^(\d+)m(?::(.+))?$/.exec(id) ?? [];
  if (whose) return `${limitName(`${minutes}m`, say)}, ${whose}`;
  const min = Number(minutes);
  if (min === 300) return say('5 hours');
  if (min) return min === 10080 ? say('Week') : min % 1440 === 0 ? say('{n} days', { n: min / 1440 }).replace('{n}', min / 1440) : say('{n} hours', { n: Math.round(min / 60) }).replace('{n}', Math.round(min / 60));
  return String(id).replace(/^seven_day_/, `${say('Week')}, `).replaceAll('_', ' ');
}
