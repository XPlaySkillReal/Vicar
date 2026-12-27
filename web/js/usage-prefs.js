// What the usage page showed last, remembered in this browser.

export const RANGES = [7, 30, 90];
export const TABS = { cost: 'Cost', tokens: 'Tokens', turns: 'Turns', limits: 'Limits' };

const KEY = 'vicar.usage';

/** { tab, days }, with `change` remembered as well. */
export function usagePrefs(change = {}) {
  let p = {};
  try {
    p = JSON.parse(localStorage.getItem(KEY)) ?? {};
    localStorage.setItem(KEY, JSON.stringify({ ...p, ...change }));
  } catch {
    /* no storage: it starts with the limits every time */
  }
  p = { ...p, ...change };
  return { tab: Object.hasOwn(TABS, p.tab) ? p.tab : 'limits', days: RANGES.includes(p.days) ? p.days : 30 };
}
