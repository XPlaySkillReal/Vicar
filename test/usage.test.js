// Usage limits as the agents show them, the passive hints on their screens,
// reading the limits from an idle session, and the orchestrator's reports.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const { parseLimits, parseHints, inputEmpty, Usage, limitLine } = await import('../src/herdr/usage.js');
const { lastReply } = await import('../src/herdr/reply.js');
const { Settings } = await import('../src/config.js');
const { parseCli } = await import('../src/orchestrator/cli.js');
const { primer, instructions } = await import('../src/orchestrator/prompt.js');

const FIX = new URL('./fixtures/', import.meta.url);
const read = (name, ext = 'txt') => fs.readFileSync(new URL(`usage/${name}.${ext}`, FIX), 'utf8');
const NOW = Date.parse('2026-12-21T15:00:00Z');

test("Claude Code's /usage: the 5-hour session and the week, with their resets", () => {
  const got = parseLimits(read('claude-usage'), NOW);
  assert.deepEqual(got.limits, [
    { window: '5h', scope: null, label: 'Session', used: 60, resets: '4:40pm', resetsAt: got.limits[0].resetsAt },
    { window: 'week', scope: 'all models', label: 'Week (all models)', used: 32, resets: 'Dec 27, 10pm', resetsAt: got.limits[1].resetsAt },
  ]);
  assert.ok(got.limits[0].resetsAt > NOW && got.limits[0].resetsAt <= NOW + 24 * 3600_000);
  assert.ok(got.limits[1].resetsAt > NOW + 4 * 24 * 3600_000 && got.limits[1].resetsAt < NOW + 8 * 24 * 3600_000);
});

test("Antigravity CLI's /usage: what is left of the week, per model group", () => {
  const got = parseLimits(read('agy-usage'), NOW);
  assert.equal(got.plan, 'Antigravity Starter Quota');
  assert.equal(got.limits.length, 1);
  const [week] = got.limits;
  assert.deepEqual({ ...week, resetsAt: undefined }, { window: 'week', scope: 'Gemini', label: 'Weekly limit', used: 17.1, resets: null, resetsAt: undefined });
  assert.equal(week.resetsAt, NOW + ((24 + 18) * 60 + 11) * 60000);
});

test("Codex's /status card (its documented layout): limits left, the context line is not a limit", () => {
  const card = [
    '╭──────────────────────────────────────────────────────────────────────────╮',
    '│  >_ OpenAI Codex (v0.144.5)                                              │',
    '│  Model:            gpt-5.5 (reasoning medium)                            │',
    '│  Account:          user@example.com (Plus)                               │',
    '│  Context window:   100% left (0 used / 258K)                             │',
    '│  5h limit:         [████████████████████] 97% left (resets 00:08 on 27 Aug) │',
    '│  Weekly limit:     [███████████████████░] 98% left (resets 04:02 on 2 Sep)  │',
    '╰──────────────────────────────────────────────────────────────────────────╯',
  ].join('\n');
  const { limits } = parseLimits(card, NOW);
  const at = limits.map((l) => new Date(l.resetsAt));
  assert.deepEqual(at.map((d) => [d.getDate(), d.getMonth()]), [[27, 7], [2, 8]]);
  assert.deepEqual(limits, [
    { window: '5h', scope: null, label: '5h limit', used: 3, resets: '00:08 on 27 Aug', resetsAt: +at[0] },
    { window: 'week', scope: null, label: 'Weekly limit', used: 2, resets: '04:02 on 2 Sep', resetsAt: +at[1] },
  ]);
});

test('screens that are not a usage view have no limits', () => {
  const dirs = ['chat', 'dialogs'];
  for (const dir of dirs) {
    for (const f of fs.readdirSync(new URL(`${dir}/`, FIX)).filter((f) => f.endsWith('.txt'))) {
      assert.equal(parseLimits(fs.readFileSync(new URL(`${dir}/${f}`, FIX), 'utf8')), null, `${dir}/${f}`);
    }
  }
  assert.equal(parseLimits(read('claude-idle')), null);
});

test('the context and limit warnings an agent shows at the bottom of its screen', () => {
  assert.deepEqual(parseHints('● Done.\n\n›\n  82% context left · ? for shortcuts'), { context: { used: 18 }, warning: null });
  assert.deepEqual(parseHints('● Done.\n❯ \n  ⏵⏵ auto mode on · 12% until auto-compact'), { context: { used: 88 }, warning: null });
  assert.deepEqual(parseHints('┃ hi\n  ▣  Build · MiMo  17.7K (9%)  ctrl+p commands'), { context: { used: 9 }, warning: null });
  assert.equal(parseHints('● Working on it\n  ⎿  5-hour limit reached ∙ resets 3pm\n❯ ').warning, '5-hour limit reached ∙ resets 3pm');
  assert.equal(parseHints("⚠ Heads up, you've used over 75% of your 5h limit. Run /status for a breakdown.\n› ").warning, "Heads up, you've used over 75% of your 5h limit. Run /status for a breakdown.");
  // An agent writing about rate limits higher up is not a warning.
  const talk = ['● The API returns "rate limit reached" when you call it too often; I added a retry.', ...Array(14).fill('  more of the answer'), '❯ '];
  assert.equal(parseHints(talk.join('\n')).warning, null);
});

test('the input line: empty, or only a grey placeholder, else Vicar types nothing', () => {
  assert.equal(inputEmpty(read('claude-idle'), read('claude-idle', 'ansi')), true);
  assert.equal(inputEmpty(read('agy-idle'), read('agy-idle', 'ansi')), true);
  assert.equal(inputEmpty(read('claude-typed'), read('claude-typed', 'ansi')), false);
  assert.equal(inputEmpty(read('agy-typed'), read('agy-typed', 'ansi')), false);
  assert.equal(inputEmpty('x\n› Explain this codebase\n', 'x\n\x1b[1m›\x1b[0m \x1b[2mExplain this codebase\x1b[0m\n'), true);
  assert.equal(inputEmpty('nothing like an input line here', ''), null);
});

/** A pane that shows `screens[name]` and moves between them on input. */
function fakePane(start, onInput) {
  const calls = [];
  let shown = start;
  const machine = {
    id: 'local',
    label: 'dev',
    calls,
    show: (name) => (shown = name),
    async call(method, params) {
      calls.push([method, params.text ?? params.keys?.join(' ') ?? params.format ?? '']);
      if (method === 'pane.read') return { read: { text: read(shown, params.format === 'ansi' ? 'ansi' : 'txt') } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      onInput(method, params, machine);
      return {};
    },
  };
  return machine;
}

test('checking: /usage typed into an idle session, the limits read, the view closed again', async () => {
  const usage = new Usage({ fleet: null, now: () => NOW });
  const machine = fakePane('claude-idle', (method, params, m) => {
    if (method === 'agent.send_keys' && params.keys[0] === 'enter') m.show('claude-usage');
    if (method === 'agent.send_keys' && params.keys[0] === 'esc') m.show('claude-idle');
  });
  const session = { id: 'local/w1:p1', machineId: 'local', machine: 'dev', agent: 'claude', status: 'idle' };
  const acc = await usage.check({ machine, paneId: 'w1:p1', session });
  assert.equal(acc.limits.length, 2);
  assert.equal(acc.at, NOW);
  const input = machine.calls.filter(([m]) => m !== 'pane.read' && m !== 'agent.get');
  assert.deepEqual(input, [
    ['pane.send_input', '/usage'],
    ['agent.send_keys', 'enter'],
    ['agent.send_keys', 'esc'],
  ]);
  assert.match(usage.summary(), /Claude Code on dev: Session 60% used, resets 4:40pm; Week \(all models\) 32% used, resets Dec 27, 10pm/);
  assert.equal(usage.list().accounts[0].key, 'local/claude');
  // Status changes right after it are Vicar's doing, not a turn to report.
  assert.equal(usage.touched('local/w1:p1'), true);
  assert.equal(usage.touched('local/w9:p9'), false);
});

test('checking refuses a busy session and an input box with your text in it', async () => {
  const usage = new Usage({ fleet: null, now: () => NOW });
  const machine = fakePane('claude-typed', () => {});
  const session = { id: 'local/w1:p1', machineId: 'local', machine: 'dev', agent: 'claude', status: 'idle' };
  await assert.rejects(usage.check({ machine, paneId: 'w1:p1', session }), /Something is typed in its input box/);
  await assert.rejects(usage.check({ machine, paneId: 'w1:p1', session: { ...session, status: 'working' } }), /is busy/);
  await assert.rejects(usage.check({ machine, paneId: 'w1:p1', session: { ...session, agent: 'pi' } }), /does not show its usage limits/);
  assert.deepEqual(
    machine.calls.filter(([m]) => m === 'pane.send_input' || m === 'agent.send_keys'),
    [],
  );
});

test('what screens show passively: contexts, a usage view you opened yourself, a warning once', () => {
  const usage = new Usage({ fleet: null, now: () => NOW });
  const session = { id: 'local/w1:p1', machineId: 'local', machine: 'dev', agent: 'claude', status: 'idle' };
  const warnings = [];
  usage.on('warning', (w) => warnings.push(w.text));
  usage.observe(session, read('claude-usage', 'ansi'));
  assert.equal(usage.list().accounts[0].limits.length, 2);
  const limitHit = '● Working\n  ⎿  Usage limit reached ∙ resets 4:40pm\n❯ \n  95% context used';
  usage.observe(session, limitHit);
  usage.observe(session, '❯ ');
  usage.observe(session, limitHit);
  assert.deepEqual(warnings, ['Usage limit reached ∙ resets 4:40pm']);
  assert.equal(usage.list().contexts['local/w1:p1'].used, 95);
  assert.match(usage.summary(), /local\/w1:p1: context 95% full/);
});

test("a limit is reported once, however Claude Code's companion moves beside it", () => {
  const usage = new Usage({ fleet: null, now: () => NOW });
  const session = { id: 'local/w1:p1', agent: 'claude', machineId: 'local', machine: 'dev' };
  const warnings = [];
  usage.on('warning', (w) => warnings.push(w.text));
  const rule = '─'.repeat(80);
  const screen = (line, art) => ['● Working on it', '', `${line.padEnd(84)}${art[0]}`, `${rule}  ${art[1]}`, `${'❯'.padEnd(84)}${art[2]}`, `${rule}  ${art[3]}`, `${'  ⏵⏵ auto mode on'.padEnd(84)}Pebble`].join('\n');
  const text = 'Usage limit reached · limit resets 2:50pm';
  for (const art of [['/_|__|__.--.', '.---.', '( oo )', '|__|'], ['/_|__.---.\\', '.---.', '( -- )', '|__|'], ['/.---.__|_\\', '.---.', '( oo )', '|__|']]) usage.observe(session, screen(`⚠ ${text}`, art));
  usage.observe(session, screen('∷ Usage limit reached again · set to continue automatically at 2:50pm', ['', '.---.', '( oo )', '|__|']));
  assert.deepEqual(warnings, [text]);
  // The figure right behind the words, without a gap to tell it by.
  assert.equal(parseHints(`${text} /_|__|__.--.`).warning, text);
  // The next limit is news again.
  usage.observe(session, screen('⚠ Usage limit reached · limit resets 7:50pm', ['', '.---.', '( oo )', '|__|']));
  assert.equal(warnings.length, 2);

  assert.equal(limitLine(screen(`⚠ ${text}`, ['/_|', '.---.', '', ''])), text);
  assert.equal(limitLine("  ⎿  You've hit your session limit · resets 4pm\n❯ "), "You've hit your session limit · resets 4pm");
  assert.equal(limitLine('● The shop agent has its usage limit reached, so it waits.\n❯ '), null);
});

test("an agent's last reply, after the last prompt, for the orchestrator's report", () => {
  const screen = fs.readFileSync(new URL('chat/agy.txt', FIX), 'utf8');
  const { text } = lastReply(screen, 'agy');
  assert.match(text, /^Laut README\.md handelt es sich bei Demo/);
  assert.ok(!/^>/m.test(text), 'no prompt in it');
  // The answer to show: the last message from its start, however long the rest was.
  const turn = ['❯ do it', '', '● I look at the files first.', '', '● Bash(ls)', '  ⎿  a.txt', '', `● It is done. ${'word '.repeat(60)}`, '', '  - one', '  - two', ''].join('\n');
  const { final, text: cut } = lastReply(turn, 'claude', { max: 80 });
  assert.ok(cut.startsWith('…'));
  assert.ok(final.startsWith('It is done.'), final);
  assert.match(final, /- two$/);
  assert.ok(lastReply(screen, 'agy', { max: 80 }).text.length <= 82);
});

test('settings: summaries became reports, and the orchestrator reports every agent unless turned off', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ notifications: { announceDone: true, summarize: 'tasks' } }));
  assert.deepEqual(new Settings(file).get().notifications, { announceDone: true, announceBlocked: true, report: 'all', quiet: { enabled: false, from: '22:00', to: '07:00', urgent: true, zone: '' } });
  fs.writeFileSync(file, JSON.stringify({ notifications: { summarize: 'off' } }));
  assert.equal(new Settings(file).get().notifications.report, 'off');
  fs.writeFileSync(file, JSON.stringify({}));
  assert.equal(new Settings(file).get().notifications.report, 'all');
});

test('the orchestrator: `vicar usage`, thinking along, and new instructions after an update', () => {
  assert.deepEqual(parseCli(['usage']).args, {});
  assert.deepEqual(parseCli(['usage', 'local/w1:p2', '--check']), { command: 'usage', tool: 'usage_limits', special: undefined, args: { session: 'local/w1:p2', check: true } });
  const text = instructions({ cli: 'vicar' });
  assert.match(text, /## Thinking along/);
  assert.match(text, /You are the only one the user talks to/);
  assert.match(text, /usage <session> --check/);
  assert.match(primer('/x', { adopted: true }), /Vicar was updated: read AGENTS\.md/);
  assert.doesNotMatch(primer('/x'), /updated/);
});

test('events wait while the orchestrator is busy, come together, and drop out when answered meanwhile', async () => {
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  const settings = { get: () => ({ language: 'en', orchestrator: {} }) };
  const o = new Orchestrator({ settings, fleet: { setHidden() {} }, tasks: {} });
  const seen = [];
  const shown = [];
  o.runTurn = async (item) => {
    seen.push(item.text);
    shown.push(item.label);
  };
  let open = true;
  o.busy = true; // a turn is running
  o.notify('[Vicar event] Claude asks: create zahl.txt?', { valid: () => open });
  o.notify('[Vicar event] Antigravity finished. Its last reply: <<<…>>> Report and think along.', { label: 'Antigravity is done.' });
  open = false; // the orchestrator answered it within its turn
  o.busy = false;
  await o.pump();
  assert.deepEqual(seen, ['[Vicar event] Antigravity finished. Its last reply: <<<…>>> Report and think along.']);
  assert.deepEqual(shown, ['Antigravity is done.'], 'the conversation shows one line, not the instructions');
  // Nothing left that matters: no turn at all.
  o.notify('[Vicar event] Claude asks again?', { valid: () => false });
  await o.pump();
  assert.equal(seen.length, 1);
  o.stop();
});

test('when a limit resets, in the words agents use', async () => {
  const { resetTime } = await import('../src/herdr/usage.js');
  const now = new Date(2026, 11, 22, 14, 0).getTime();
  const at = (...a) => new Date(2026, 11, ...a).getTime();
  assert.equal(resetTime('Usage limit reached · resets 4:40pm', now), at(22, 16, 40));
  assert.equal(resetTime('set to continue automatically at 16:05', now), at(22, 16, 5));
  assert.equal(resetTime('limit reached · resets 1am', now), at(23, 1, 0));
  assert.equal(resetTime('limit reached · resets Dec 24, 9am', now), at(24, 9, 0));
  assert.equal(resetTime('limit reached · resets Jan 2 at 9am', now), new Date(2027, 0, 2, 9).getTime());
  assert.equal(resetTime('Try again in 2 hours 5 minutes.', now), now + 125 * 60e3);
  assert.equal(resetTime('try again in 1 day 3 hours', now), now + 27 * 3600e3);
  // Just passed, still on the screen: not tomorrow.
  assert.ok(resetTime('limit reached · resets 1:55pm', now) <= now);
  assert.equal(resetTime('You have hit your usage limit.', now), null);
  // The agent's own time zone.
  const utc = Date.UTC(2026, 11, 22, 13, 0);
  assert.equal(resetTime('resets 4pm (Europe/Berlin)', utc), Date.UTC(2026, 11, 22, 15, 0));
  assert.equal(resetTime('resets 9am (America/New_York)', utc), Date.UTC(2026, 11, 22, 14, 0));
});

test('stopped at a limit: from its last words until a minute after the reset, then over for good', async () => {
  const { Usage, limitStop } = await import('../src/herdr/usage.js');
  assert.equal(limitStop('● Usage limit reached · resets 4pm\n❯ hi\n● Hello again.\n❯ '), null, 'it has answered since');
  assert.match(limitStop("■ You've hit your usage limit. Upgrade to Pro or\n  try again at 3:45 PM.\n\n› "), /3:45 PM/);
  assert.equal(limitStop('● I wrote a test for "usage limit reached".\n❯ '), null);
  let now = new Date(2026, 11, 22, 14, 0).getTime();
  const usage = new Usage({ fleet: {}, now: () => now });
  const s = { id: 'm/p1', machineId: 'm', machine: 'dev', agent: 'claude' };
  const screen = "● Working\n  ⎿  You've hit your session limit · resets 4pm\n❯ ";
  usage.observe(s, screen);
  const reset = new Date(2026, 11, 22, 16, 0).getTime();
  assert.equal(usage.stoppedUntil(s.id).until, reset + 60e3);
  assert.deepEqual(usage.list().stops, { 'm/p1': { until: reset + 60e3, self: false } });
  now = reset + 10 * 60e3;
  usage.observe(s, screen); // nobody touched it
  assert.equal(usage.stoppedUntil(s.id), null);
  assert.deepEqual(usage.list().stops, {});
  usage.observe(s, '● Usage limit reached · set to continue automatically at 9pm\n❯ ');
  assert.equal(usage.stoppedUntil(s.id).self, true);
  usage.observe(s, '● All done.\n❯ ');
  assert.equal(usage.stoppedUntil(s.id), null);
});
