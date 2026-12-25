// Usage limits of the coding agents, read the way Vicar reads everything
// else: from what the agents show in their terminals. No API, no tokens.
//
// Two sources:
// - passively, from screens Vicar reads anyway (a session someone watches,
//   an agent that just finished): how full the context window is, warnings
//   like "Usage limit reached · resets 4pm", and a usage view the user opened
//   in the terminal themselves;
// - on request (a click in the web UI, or the user asking the orchestrator),
//   from the agent's own usage view: Vicar types its command (`/usage` in
//   Claude Code and Antigravity CLI, `/status` in Codex) into an idle session
//   whose input box is empty, reads the limits and closes the view again.
//   Never on a timer: it types into your session, and some agents' terms do
//   not allow scripted quota polling.
//
// Limits belong to an account, not a session: they are kept per machine and
// agent kind (all Claude Code sessions on one machine normally share a login).

import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentStatus } from './pane.js';
import { harnessLabel } from '../orchestrator/harnesses.js';
import { tr } from '../../web/js/i18n.js';
import { withoutCompanion } from '../../web/js/chat-parse.js';

// How each agent shows its limits. `modal`: the view covers the screen until
// it is closed (with `close`), so what it shows is current while it is there.
export const USAGE_VIEWS = {
  claude: { command: '/usage', close: ['esc'], modal: true },
  agy: { command: '/usage', close: ['esc'], modal: true },
  codex: { command: '/status', close: [], modal: false },
};

const PCT = /(\d{1,3}(?:[.,]\d+)?)\s?%(?:\s*(used|left|remaining))?/i;
const RESETS = /^(?:resets?|refreshes|renews)\b[:\s]*(.+)$/i;
// A heading names the window: the 5-hour session, the week, ...
const WINDOW = /\b(?:current session|session|5[- ]?h(?:our)?|weekly|week|month(?:ly)?|daily|day|quota|limit)\b/i;
const BAR = /^[\s[\]█▉▊▋▌▍▎▏░▒▓■□━─┃|=#·.-]*$/;
const SCOPE_GROUP = /^([A-Z][A-Z0-9 .+-]{2,40})$/; // Antigravity: "GEMINI MODELS"

/**
 * The limits on a usage view: [{ window, scope, used, resets, resetsAt }].
 * `window` is '5h', 'week', 'month', 'day' or null; `used` is 0..100.
 * Returns null when the screen shows no usage view.
 */
export function parseLimits(text, now = Date.now()) {
  const lines = String(text ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\u00a0/g, ' ').trimEnd());
  const limits = [];
  let group = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const g = SCOPE_GROUP.exec(t);
    if (g && !/%/.test(t)) group = titleCase(g[1].replace(/\s+MODELS?$/, ''));
    const m = PCT.exec(t);
    if (!m) continue;
    // "5h limit: [████] 97% left (resets 00:08 on 27 Aug)" (Codex), or the
    // percentage under a heading (Claude Code, Antigravity CLI).
    const before = t.slice(0, m.index).replace(/[[\]█▉▊▋▌▍▎▏░▒▓■□━┃│║|]+/g, ' ').trim();
    let heading = before.replace(/:$/, '').trim();
    let headLine = i;
    if (!heading || !WINDOW.test(heading)) {
      heading = '';
      for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
        const h = lines[j].trim();
        if (!h || BAR.test(h)) continue;
        if (WINDOW.test(h) && !PCT.test(h) && h.length <= 60) {
          heading = h;
          headLine = j;
        }
        break;
      }
    }
    if (!heading) continue;
    const pct = Number(m[1].replace(',', '.'));
    if (!(pct >= 0 && pct <= 100)) continue;
    const left = /left|remaining/i.test(m[2] ?? '') || (!m[2] && /remaining|left/i.test(heading));
    const used = round(left ? 100 - pct : pct);
    // When it resets: on the same line in parentheses, or on a line below.
    let resets = /\(resets?\s+([^)]+)\)/i.exec(t)?.[1] ?? null;
    for (let j = i + 1; !resets && j <= Math.min(lines.length - 1, i + 2); j++) {
      const r = RESETS.exec(lines[j].trim());
      if (r) resets = r[1];
    }
    const { label, at } = resetText(resets, now);
    limits.push({ window: windowOf(heading), scope: scopeOf(heading) ?? (headLine > 0 && group ? group : null), label: tidyHeading(heading), used, resets: label, resetsAt: at });
  }
  if (!limits.length) return null;
  const plan = /^\s*PLAN\s{2,}(.+)$/m.exec(text)?.[1]?.trim() ?? null;
  return { limits: dedupe(limits), plan };
}

function round(n) {
  return Math.round(n * 10) / 10;
}

function titleCase(s) {
  return s.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());
}

function windowOf(heading) {
  if (/session|5[- ]?h/i.test(heading)) return '5h';
  if (/week/i.test(heading)) return 'week';
  if (/month/i.test(heading)) return 'month';
  if (/\bday|daily/i.test(heading)) return 'day';
  return null;
}

function scopeOf(heading) {
  const m = /\(([^)]+)\)/.exec(heading);
  return m ? m[1].trim() : null;
}

function tidyHeading(heading) {
  const t = heading
    .replace(/^current\s+/i, '')
    .replace(/\s+(?:remaining|left|used)$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase().replace(/\b(opus|sonnet|haiku|fable|gemini|claude|gpt)\b/g, (w) => w[0].toUpperCase() + w.slice(1));
}

/** "4:40pm (Europe/Berlin) · 4h 5m of 5h" -> "4:40pm"; "in 1d 18h 11m" -> a time. */
function resetText(text, now) {
  if (!text) return { label: null, at: null };
  const clean = text.replace(/\s*\([A-Za-z_]+\/[A-Za-z_]+\)/, '').replace(/\s+·.*$/, '').trim();
  const rel = /^in\s+((?:\d+\s*[dhm]\s*)+)$/i.exec(clean);
  if (!rel) return { label: clean, at: resetTime(`resets ${text}`, now) };
  let ms = 0;
  for (const [, n, u] of rel[1].matchAll(/(\d+)\s*([dhm])/gi)) ms += Number(n) * { d: 86400e3, h: 3600e3, m: 60e3 }[u.toLowerCase()];
  return { label: null, at: now + ms };
}

function dedupe(limits) {
  const seen = new Set();
  return limits.filter((l) => {
    const k = `${l.window}|${l.scope}|${l.label}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const CONTEXT = [
  [/(\d{1,3})% context left/i, 'left'], // Codex
  [/context left until auto-compact:\s*(\d{1,3})%/i, 'left'], // Claude Code
  [/(\d{1,3})% until auto-compact/i, 'left'],
  [/context low \((\d{1,3})% remaining\)/i, 'left'],
  [/(\d{1,3})% context used/i, 'used'],
  [/(\d{1,3}(?:\.\d+)?)%\/\d+(?:\.\d+)?[kKmM]\b/, 'used'], // pi: "23.4%/200k"
];
// OpenCode and Kilo: "17.7K (9%)" in the footer, next to their keys.
const OC_CONTEXT = /\b\d+(?:\.\d+)?[KM]?\s+\((\d{1,3})%\)/;
const WARNING =
  /\byou(?:'ve| have) (?:hit|reached) your (?:[\w-]+ )?limit\b|\b(?:usage|session|weekly|5-hour|5h|rate|fable|opus|sonnet|spend) limit (?:reached|hit)\b|\blimit reached\b|\byou(?:'ve| have) used (?:over )?\d+% of your\b|\bapproaching (?:your |the )?(?:usage |weekly |5-hour )?limit\b|\bless than \d+% of your\b.*\blimit\b|\bout of (?:credits|quota)\b|\bquota exceeded\b/i;

/**
 * What a normal screen tells about usage, from its last lines: how full the
 * context is ({ used } in percent, or null) and a limit warning (or null).
 */
export function parseHints(text) {
  const lines = String(text ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\u00a0/g, ' ').trim())
    .filter(Boolean);
  const bottom = lines.slice(-8);
  let context = null;
  for (const l of bottom.toReversed()) {
    for (const [re, kind] of CONTEXT) {
      const m = re.exec(l);
      if (m) {
        const n = Number(m[1]);
        context = { used: round(kind === 'left' ? 100 - n : n) };
        break;
      }
    }
    if (context) break;
    const oc = OC_CONTEXT.exec(l);
    if (oc && /ctrl\+p|commands|\$\d/.test(l)) {
      context = { used: Number(oc[1]) };
      break;
    }
  }
  // Only where agents show their status, not in what they wrote about limits.
  let warning = null;
  for (const l of lines.slice(-12).toReversed()) {
    if (WARNING.test(l) && l.length <= 200) {
      warning = tidyWarning(l);
      break;
    }
  }
  return { context, warning };
}

/** Without the mark before it, and what stands apart at the right (a figure, key hints). */
function tidyWarning(line) {
  const t = line.replace(/^[^\p{L}\p{N}]+/u, '');
  const first = t.split(/\s{3,}/)[0];
  return (WARNING.test(first) ? first : t).replace(/(?:\s+[^\p{L}\p{N}\s]{2,})+$/u, '').trim();
}

const REACHED = /\b(?:reached|hit|exceeded|out of)\b/i;

/** The same news in other words ("reached", "reached again") is not news: what counts is the limit's next reset. */
function newsKey(text) {
  const clock = /\b\d{1,2}(?::\d\d)?\s?[ap]m\b|\b\d{1,2}:\d\d\b/i.exec(text)?.[0].toLowerCase().replace(/\s/g, '');
  return clock && REACHED.test(text) ? `reached ${clock}` : text.toLowerCase().replace(/[^\p{L}\p{N}%]+/gu, ' ').trim();
}

const LIMIT_LINE = /^[^\p{L}\p{N}]*(?:(?:[\w-]+ )?limit (?:reached|hit)(?: again)?|you(?:'ve| have) (?:hit|reached) your (?:[\w-]+ )?limit)\s*[·∙•]/iu;

/** The agent's own line that it stopped at a usage limit (not a sentence about limits), or null. */
export function limitLine(text) {
  const lines = withoutCompanion(text).split('\n').map((l) => l.trim()).filter(Boolean);
  const hit = lines.slice(-14).findLast((l) => LIMIT_LINE.test(l));
  return hit ? tidyWarning(hit) : null;
}

const STOPPED = /^[^\p{L}\p{N}]*you(?:'ve| have) (?:hit|reached) your usage limit\b/iu; // Codex: a sentence, "try again at 3:45 PM"

/** The agent stopped at a limit and has said nothing since: that line and what follows it, or null. */
export function limitStop(text) {
  const lines = withoutCompanion(text).split('\n').map((l) => l.trim()).filter(Boolean).slice(-14);
  const i = lines.findLastIndex((l) => LIMIT_LINE.test(l) || STOPPED.test(l));
  if (i < 0 || lines.slice(i + 1).some((l) => /^[●•⏺✦]\s/.test(l))) return null;
  return lines.slice(i, i + 3).join(' ');
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const UNIT_MS = { d: 86400e3, h: 3600e3, m: 60e3 };

/** The time on the wall in `zone` (undefined: here) as a timestamp. */
function wallTime(y, mo, d, h, mi, zone) {
  if (!zone) return new Date(y, mo, d, h, mi).getTime();
  const utc = Date.UTC(y, mo, d, h, mi);
  const p = wallParts(utc, zone);
  return utc - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - utc);
}

function wallParts(ts, zone) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  return Object.fromEntries(f.formatToParts(ts).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
}

/**
 * When a limit resets, from the agent's own words: "resets 4:40pm
 * (Europe/Berlin)", "resets Dec 24, 9am", "try again in 2 hours 5 minutes".
 * Null when they name no time. A bare clock time more than half a day ahead
 * is one that has just passed, on a screen nobody touched since.
 */
export function resetTime(text, now = Date.now()) {
  const span = /\bin\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (span) return [...span[1].matchAll(/(\d+)\s*([dhm])/gi)].reduce((t, [, n, u]) => t + Number(n) * UNIT_MS[u.toLowerCase()], now);
  const c = /\b(?:resets?|again|automatically|at)\b[^\d]*?(?:(?<mon>[a-z]{3})[a-z]*\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?,?\s+(?:\d{4},?\s+)?(?:at\s+)?)?(?<h>\d{1,2})(?::(?<min>\d\d))?(?:\s?(?<ap>[ap]m))?\b(?:\s+on\s+(?<day2>\d{1,2})\s+(?<mon2>[a-z]{3}))?/i.exec(text)?.groups;
  if (!c || (!c.min && !c.ap)) return null;
  let hour = Number(c.h);
  if (c.ap) hour = (hour % 12) + (/p/i.test(c.ap) ? 12 : 0);
  if (hour > 23) return null;
  let zone = /\(([A-Za-z_]+\/[A-Za-z_/]+|UTC)\)/.exec(text)?.[1];
  let today;
  try {
    today = wallParts(now, zone);
  } catch {
    zone = undefined;
    today = wallParts(now, zone);
  }
  const month = MONTHS.indexOf((c.mon ?? c.mon2 ?? '').toLowerCase());
  const day = Number(c.day ?? c.day2); // Codex: "04:02 on 2 Sep"
  const min = Number(c.min ?? 0);
  if (month >= 0) {
    const at = wallTime(today.year, month, day, hour, min, zone);
    return at < now - 180 * 86400e3 ? wallTime(today.year + 1, month, day, hour, min, zone) : at;
  }
  const at = wallTime(today.year, today.month - 1, today.day, hour, min, zone);
  if (at >= now) return at - now > 12 * 3600e3 ? now : at;
  const next = wallTime(today.year, today.month - 1, today.day + 1, hour, min, zone);
  return next - now > 12 * 3600e3 ? at : next;
}

/**
 * Whether the agent's input line is empty (or shows only its grey
 * placeholder): Vicar types a command only there. Null when no input line
 * is found.
 */
export function inputEmpty(text, ansi = '') {
  // Both are the visible screen, row by row from the top.
  const rows = (t) => String(t ?? '').replace(/\r/g, '').replace(/\n$/, '').split('\n');
  const lines = rows(text);
  const colored = rows(ansi);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 16); i--) {
    const m = /^([❯›>])[\s\u00a0]?(.*)$/.exec(lines[i]);
    if (!m) continue;
    const rest = m[2].replace(/\u00a0/g, ' ').trim();
    if (!rest) return true;
    const line = colored[i];
    return line !== undefined && greyOnly(line);
  }
  return null;
}

/** True when every visible character after the prompt mark is faint or grey. */
function greyOnly(ansiLine) {
  let grey = false;
  let seenMark = false;
  const re = /\x1b\[([0-9;:]*)m|([^\x1b])/g;
  for (const [, sgr, ch] of ansiLine.matchAll(re)) {
    if (sgr !== undefined) {
      grey = sgrGrey(sgr, grey);
      continue;
    }
    if (!seenMark) {
      if (/[❯›>]/.test(ch)) seenMark = true;
      continue;
    }
    if (/[\s\u00a0]/.test(ch)) continue;
    if (!grey) return false;
  }
  return true;
}

function sgrGrey(sgr, was) {
  const p = sgr.split(/[;:]/).map(Number);
  let grey = was;
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0 || n === 22 || n === 39) grey = false;
    if (n === 2 || n === 90) grey = true;
    else if (n === 38 && p[i + 1] === 5) {
      const c = p[i + 2];
      grey = c === 8 || (c >= 238 && c <= 250) || c === 59 || c === 102 || c === 145;
      i += 2;
    } else if (n === 38 && p[i + 1] === 2) {
      const [r, g, b] = p.slice(i + 2, i + 5);
      grey = Math.max(r, g, b) - Math.min(r, g, b) < 24 && Math.max(r, g, b) < 200;
      i += 4;
    } else if ((n >= 30 && n <= 37) || (n >= 91 && n <= 97)) grey = false;
  }
  return grey;
}

const READ_TRIES = 16; // × 500 ms
const SESSION_TTL_MS = 30 * 60 * 1000;
const WARNING_TTL_MS = 6 * 3600 * 1000;
const WARN_AGAIN_MS = 3 * 3600 * 1000;
const TOUCH_MS = 8000;
const UNKNOWN_RESET_MS = 3600 * 1000; // no time on the screen: try again after an hour
const AFTER_RESET_MS = 60 * 1000;
const STOP_TTL_MS = 6 * 3600 * 1000;

export class Usage extends EventEmitter {
  constructor({ fleet, now = () => Date.now() }) {
    super();
    this.fleet = fleet;
    this.now = now;
    this.accounts = new Map(); // `${machineId}/${kind}` -> { key, machineId, machine, kind, limits, plan, at, warning }
    this.contexts = new Map(); // sessionId -> { used, at }
    this.warnings = new Map(); // sessionId -> { text, at }
    this.stops = new Map(); // sessionId -> { key, until, self }: stopped at a limit
    this.checking = new Set();
    this.checkedAt = new Map(); // sessionId -> when Vicar last closed its usage view there
    this.announced = new Map(); // `${sessionId}|${newsKey(text)}` -> when it was last reported
  }

  /** Something Vicar read on a session's screen anyway. */
  observe(session, text) {
    if (!session?.agent) return;
    const plain = session.agent === 'claude' ? withoutCompanion(stripAnsi(text)) : stripAnsi(text);
    const { context, warning } = parseHints(plain);
    let changed = false;
    const now = this.now();
    if (context && this.contexts.get(session.id)?.used !== context.used) {
      this.contexts.set(session.id, { ...context, at: now });
      changed = true;
    }
    changed = this.noteStop(session.id, limitStop(plain), now) || changed;
    const before = this.warnings.get(session.id)?.text ?? null;
    if (warning !== before) {
      if (warning) this.warnings.set(session.id, { text: warning, at: now });
      else this.warnings.delete(session.id);
      const acc = this.account(session.machineId, session.machine, session.agent);
      if (warning) acc.warning = { text: warning, at: now };
      changed = true;
      const key = `${session.id}|${warning && newsKey(warning)}`;
      if (warning && now - (this.announced.get(key) ?? 0) > WARN_AGAIN_MS) {
        this.announced.set(key, now);
        this.emit('warning', { session, text: warning });
      }
    }
    // A usage view the user opened in the terminal is as good as ours.
    if (USAGE_VIEWS[session.agent]?.modal && !this.checking.has(session.id)) {
      const got = parseLimits(plain, now);
      if (got) changed = this.store(session, got) || changed;
    }
    if (changed) this.changed();
  }

  /** `self`: the agent says it goes on by itself then. */
  noteStop(sessionId, text, now) {
    const had = this.stops.get(sessionId);
    if (!text) return this.stops.delete(sessionId);
    const key = newsKey(text);
    // The same words later on are the same stop: its time does not move to tomorrow.
    if (had?.key === key && now - had.until < STOP_TTL_MS) return false;
    const at = resetTime(text, now);
    this.stops.set(sessionId, { key, until: at === null ? now + UNKNOWN_RESET_MS : at + AFTER_RESET_MS, self: /automatically/i.test(text) });
    return true;
  }

  /** Until when a session is stopped at its limit (as last read), or null. */
  stoppedUntil(sessionId) {
    const s = this.stops.get(sessionId);
    return s && s.until > this.now() ? s : null;
  }

  account(machineId, machineLabel, kind) {
    const key = `${machineId}/${kind}`;
    let acc = this.accounts.get(key);
    if (!acc) {
      acc = { key, machineId, machine: machineLabel, kind, limits: [], plan: null, at: null, warning: null };
      this.accounts.set(key, acc);
    }
    return acc;
  }

  store(session, { limits, plan }) {
    const acc = this.account(session.machineId, session.machine, session.agent);
    const same = JSON.stringify(acc.limits.map(({ resetsAt, ...l }) => l)) === JSON.stringify(limits.map(({ resetsAt, ...l }) => l));
    const fresh = !acc.at || this.now() - acc.at > 60_000;
    acc.limits = limits;
    acc.plan = plan ?? acc.plan;
    acc.at = this.now();
    acc.sessionId = session.id;
    // A limit back under 90% clears an old "limit reached".
    if (acc.warning && limits.every((l) => l.used < 90)) acc.warning = null;
    return !same || fresh;
  }

  /**
   * Open the agent's usage view in `where` ({ machine, paneId, session }),
   * read the limits and close it. Throws with a sentence for the user when
   * that is not possible right now.
   */
  async check({ machine, paneId, session }) {
    const kind = session.agent;
    const view = USAGE_VIEWS[kind];
    const name = harnessLabel(kind);
    if (!view) throw new Error(tr('{agent} does not show its usage limits in the terminal.', { agent: name }));
    if (session.status === 'working' || session.status === 'blocked') throw new Error(tr('{agent} is busy. Vicar reads its limits once it is done.', { agent: name }));
    if (this.checking.has(session.id)) throw new Error(tr('Vicar is already reading the limits there.'));
    this.checking.add(session.id);
    try {
      const status = await agentStatus(machine, paneId);
      if (status === 'working' || status === 'blocked') throw new Error(tr('{agent} is busy. Vicar reads its limits once it is done.', { agent: name }));
      const screen = await readScreen(machine, paneId);
      const empty = inputEmpty(screen.text, screen.ansi);
      if (empty === false) throw new Error(tr('Something is typed in its input box. Send or clear it first.'));
      if (empty === null) throw new Error(tr('Vicar cannot find the input box of {agent} right now.', { agent: name }));
      await machine.call('pane.send_input', { pane_id: paneId, text: view.command, keys: [] });
      await sleep(350);
      await machine.call('agent.send_keys', { target: paneId, keys: ['enter'] });
      let got = null;
      let text = '';
      for (let i = 0; i < READ_TRIES && !got; i++) {
        await sleep(500);
        text = (await readScreen(machine, paneId, ['text'])).text;
        got = parseLimits(text, this.now());
        if (!got && /not available|no (?:usage )?limits|does not impose/i.test(text.split('\n').slice(-30).join('\n'))) break;
      }
      // Close the view again, and make sure it is gone.
      for (const key of view.close) {
        await machine.call('agent.send_keys', { target: paneId, keys: [key] });
        await sleep(400);
        const after = (await readScreen(machine, paneId, ['text'])).text;
        if (!parseLimits(after)) break;
      }
      if (!got) throw new Error(tr('{agent} did not show any limits (this login may have none).', { agent: name }));
      this.store(session, got);
      this.changed();
      return this.accounts.get(`${session.machineId}/${kind}`);
    } finally {
      this.checking.delete(session.id);
      this.checkedAt.set(session.id, this.now());
    }
  }

  /**
   * Whether Vicar is typing into this session's usage view, or just did: a
   * status change then is Vicar's doing, not a turn of the agent.
   */
  touched(sessionId) {
    return this.checking.has(sessionId) || this.now() - (this.checkedAt.get(sessionId) ?? -Infinity) < TOUCH_MS;
  }

  forgetSession(sessionId) {
    const had = this.contexts.delete(sessionId) | this.warnings.delete(sessionId) | this.stops.delete(sessionId);
    if (had) this.changed();
  }

  changed() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.emit('change'), 150);
    this.timer.unref?.();
  }

  /** For the web UI. */
  list() {
    const now = this.now();
    const fresh = (m) => Object.fromEntries([...m].filter(([, v]) => now - v.at < SESSION_TTL_MS));
    for (const a of this.accounts.values()) if (a.warning && now - a.warning.at > WARNING_TTL_MS) a.warning = null;
    return {
      accounts: [...this.accounts.values()].filter((a) => a.limits.length || a.warning),
      contexts: fresh(this.contexts),
      warnings: fresh(this.warnings),
      stops: Object.fromEntries([...this.stops].filter(([, s]) => s.until > now).map(([id, { until, self }]) => [id, { until, self }])),
      checkable: Object.keys(USAGE_VIEWS),
    };
  }

  /** A few lines for the orchestrator's snapshot; '' when nothing is known. */
  summary() {
    const lines = [];
    for (const a of this.list().accounts) {
      const parts = a.limits.map((l) => `${l.label}${l.scope && !l.label.includes(l.scope) ? ` (${l.scope})` : ''} ${Math.round(l.used)}% used${l.resets ? `, resets ${l.resets}` : l.resetsAt ? `, resets ${dayTime(l.resetsAt)}` : ''}`);
      if (a.warning) parts.push(`shows "${a.warning.text}"`);
      if (!parts.length) continue;
      lines.push(`- ${harnessLabel(a.kind)} on ${a.machine}: ${parts.join('; ')}${a.at ? ` (read ${clock(a.at)})` : ''}`);
    }
    const full = [...this.contexts].filter(([, c]) => c.used >= 85);
    for (const [id, c] of full) lines.push(`- ${id}: context ${Math.round(c.used)}% full`);
    return lines.length ? `Usage limits:\n${lines.join('\n')}` : '';
  }
}

async function readScreen(machine, paneId, formats = ['text', 'ansi']) {
  const out = {};
  await Promise.all(formats.map(async (format) => (out[format] = (await machine.call('pane.read', { pane_id: paneId, source: 'visible', format })).read?.text ?? '')));
  return out;
}

function stripAnsi(text) {
  return String(text ?? '').replace(/\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, '');
}

/** "Dec 23, 09:11": stable between turns, unlike "in 2 h". */
function dayTime(ts) {
  const d = new Date(ts);
  return `${d.toLocaleString('en', { month: 'short' })} ${d.getDate()}, ${clock(ts)}`;
}

function clock(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function duration(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}
