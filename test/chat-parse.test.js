import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseChat, parseLines, chromeStart, reflow, markdownBlocks, inlineTokens, toolKind, sideColumn, trimSide, speechBubble, trimBubble } from '../web/js/chat-parse.js';
import { cutAnsi } from '../web/js/ansi.js';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/dialogs/${name}`, import.meta.url), 'utf8');
const plain = (blocks) => blocks.map(({ key, cont, ...b }) => b);

const CLAUDE_SCREEN = `● Ich schaue mir zuerst an, wie die
  Session-Ansicht mit echten Agenten
  aussieht. Danach baue ich die
  strukturierte Darstellung.

  Searched for 2 patterns, ran 5 shell
  commands

● Update(web/js/chat-parse.js)
  ⎿  Added 3 lines, removed 1 line

● Running herdr pane read --help 2>&1 |
  head -20
  ⎿  $ herdr pane read --help 2>&1 |
     head -20

* Frosting… (5m 54s)
  ⎿  Tip: Run /doctor to
     tune CLAUDE.md
   ✘ Auto-update failed · Run claude…
───────────────────────────────────────
❯
───────────────────────────────────────
  ⏵⏵ auto mode on · esc to interrupt`;

test('a Claude Code screen: text, folded tool runs, tools, the spinner, the input area apart', () => {
  const { blocks, chrome, side } = parseChat({ screen: CLAUDE_SCREEN, agent: 'claude' });
  // The input area starts with the notice line right above its box.
  assert.equal(chrome, CLAUDE_SCREEN.split('\n').findIndex((l) => l.startsWith('───')) - 1);
  assert.equal(side, null);
  assert.deepEqual(
    plain(blocks).map((b) => [b.kind, b.text ?? b.name]),
    [
      ['text', 'Ich schaue mir zuerst an, wie die Session-Ansicht mit echten Agenten aussieht. Danach baue ich die strukturierte Darstellung.'],
      ['tool', 'Searched for 2 patterns, ran 5 shell commands'],
      ['tool', 'Update'],
      ['tool', 'Running'],
      ['status', 'Frosting… (5m 54s)'],
    ],
  );
  const [, summary, update, running, status] = blocks;
  assert.equal(summary.summary, true);
  assert.deepEqual([update.arg, update.tool, update.out], ['web/js/chat-parse.js', 'edit', 'Added 3 lines, removed 1 line']);
  // The command is not repeated as its own output.
  assert.deepEqual([running.arg, running.tool, running.running, running.out], ['herdr pane read --help 2>&1 | head -20', 'shell', true, '']);
  // Tips are dropped; the notice is the input area's.
  assert.deepEqual([status.live, status.notes], [true, []]);
});

// Claude Code with its companion (/buddy): the figure and its name stand in a
// column right of the input area, and the box's rules end where it begins.
const W = 72;
const RULE = '─'.repeat(W);
const BUDDY_SCREEN = [
  '● Fertig. Die Tests laufen durch, und der Fix ist committet. Als Nächstes könnte ich die',
  '  Doku anpassen.',
  '',
  '✻ Brewed for 4s · done 21:15',
  '✔ Update installed · /restart to apply'.padStart(W).padEnd(W + 4) + '.---.',
  `${RULE}  .´◉ ω ◉\`.`,
  '❯'.padEnd(W + 3) + '/_||.--.',
  `${RULE}  |__|__|_(  )`,
  '  ⏵⏵ auto mode on (shift+tab to cycle)'.padEnd(W + 4) + 'Pebble',
].join('\n');

test("Claude Code's companion beside the input area is neither a prompt nor part of the conversation", () => {
  const { blocks, chrome, side } = parseChat({ screen: BUDDY_SCREEN, agent: 'claude' });
  assert.deepEqual(side, { col: W, from: 4, to: 9 });
  assert.equal(chrome, 4);
  assert.deepEqual(
    plain(blocks).map((b) => [b.kind, b.text]),
    [
      ['text', 'Fertig. Die Tests laufen durch, und der Fix ist committet. Als Nächstes könnte ich die Doku anpassen.'],
      ['status', 'Brewed for 4s · done 21:15'],
    ],
  );
  // What stays of the input area: the notice and the keys, no figure.
  const rest = trimSide(BUDDY_SCREEN.split('\n'), side).slice(chrome);
  assert.deepEqual(rest, ['✔ Update installed · /restart to apply'.padStart(W), RULE, '❯', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)']);
  // The figure's colors are cut with it.
  assert.equal(cutAnsi(`\x1b[2m${RULE}\x1b[0m  \x1b[33m.´◉ ω ◉\`.\x1b[0m`, W), `\x1b[2m${RULE}\x1b[0m`);

  // A taller figure, or what it says, reaches above the hint line, apart from the conversation.
  const tall = BUDDY_SCREEN.split('\n');
  tall.splice(4, 0, ''.padEnd(W + 2) + '( nice! )');
  const t = parseChat({ screen: tall.join('\n'), agent: 'claude' });
  assert.equal(t.side.from, 4);
  assert.ok(!JSON.stringify(t.blocks).includes('nice'));
  // Text across the whole width right above it is not cut.
  const wide = BUDDY_SCREEN.split('\n');
  wide.splice(4, 0, 'Dieser Satz reicht über die ganze Breite des Terminals hinaus und weiter bis hinter die Figur.');
  const w = parseChat({ screen: wide.join('\n'), agent: 'claude' });
  assert.equal(w.side.from, 5);
  assert.ok(JSON.stringify(w.blocks).includes('hinter die Figur'));
  // Without the figure: nothing is cut.
  assert.equal(sideColumn(trimSide(BUDDY_SCREEN.split('\n'), side)), null);
});

// What the companion says is drawn over the end of the last lines.
const BUBBLE = [`╭${'─'.repeat(32)}╮`, `│ ${'*blinks* Twelve rules, and I'.padEnd(30)} │`, `│ ${'thought the disk was'.padEnd(30)} │`, `│ ${'the only full thing here.'.padEnd(30)} │`, `╰${'─'.repeat(32)}╯`];
const COVERED = [
  '● Noticed on the way',
  '',
  '  - The service list names the folder /srv/shop, which does not exist there any more.',
  '  - The disk is 88 % full, 5.2 GB are free.',
  '',
  '  Still open: whether the changed rule has an effect will only show in the next session.',
  '',
  '✻ Churned for 33s · done 11:28 AM',
  '',
];
const covered = () => {
  const lines = [...COVERED];
  BUBBLE.forEach((b, i) => (lines[2 + i] = lines[2 + i].slice(0, 50).padEnd(50) + b));
  return [...lines, RULE, '❯', RULE, '  ? for shortcuts'];
};

test("the companion's speech bubble is not part of the answer, and the words under it come back", () => {
  const screen = covered();
  const bubble = speechBubble(screen);
  assert.deepEqual(bubble, { from: 2, cols: [50, 50, 50, 50, 50] });
  assert.ok(!/[│╭╮╰╯]|blinks/.test(trimBubble(screen, bubble).join('\n')));

  const alone = parseChat({ screen: screen.join('\n'), agent: 'claude' });
  assert.ok(!/[│╭╮╰╯]|blinks/.test(JSON.stringify(alone.blocks)));

  // With the transcript: the whole message, once, and the screen's status line.
  const { blocks } = parseChat({ screen: screen.join('\n'), agent: 'claude', source: 'transcript', below: COVERED.slice(0, 6).join('\n') });
  assert.deepEqual(blocks.map((b) => b.kind), ['text', 'status']);
  assert.match(blocks[0].text, /does not exist there any more\./);
  assert.match(blocks[0].text, /will only show in the next session\./);
  assert.ok(!/[│╭╮╰╯]|blinks/.test(blocks[0].text));

  // Boxes that belong to the conversation stay.
  assert.equal(speechBubble(['● Look:', '', ...BUBBLE.map((l) => `  ${l}`), RULE, '❯', RULE]), null);
  assert.equal(speechBubble(['  ╭──────╮   ╭──────╮', '  │ web  │──▶│ api  │', '  ╰──────╯   ╰──────╯']), null);
  assert.equal(speechBubble(COVERED), null);
});

test('a notice above the input box: Claude Code\'s is the input area\'s, other agents keep their text', () => {
  const screen = ['● Done.', '', '                                    ✔ Update installed · /restart to apply', RULE, '❯', RULE, '  ? for shortcuts'];
  assert.equal(chromeStart(screen, 'claude'), 2);
  assert.equal(chromeStart(screen, 'agy'), 2); // far to the right: a notice there too
  const text = ['● Done.', 'Last line of an answer', RULE, '>', RULE, '? for shortcuts'];
  assert.equal(chromeStart(text, 'agy'), 2);
  assert.ok(JSON.stringify(parseChat({ screen: text.join('\n'), agent: 'agy' }).blocks).includes('Last line of an answer'));
});

test('prompts, slash commands with their answer, compaction, a finished turn and boxes', () => {
  const lines = `╭─── Claude Code v2.1 ───╮
│ Welcome back!          │
╰────────────────────────╯

❯ im Export soll man das
  Format wählen können

● Bash(git status --short && git log
  --oneline -2)
  ⎿  a1b2c3d v1.2
     d4e5f6a v1.1
     … +10 lines

● Read(src/app.js)
  ⎿  Error: File does not exist.

✻ Sautéed for 40s · done Monday 9:05 AM

❯ /restart
  ⎿  Successfully updated

──── Conversation compacted ────

! ls -la`.split('\n');
  const blocks = parseLines(lines, { agent: 'claude' });
  assert.deepEqual(
    plain(blocks).map((b) => b.kind),
    ['raw', 'user', 'tool', 'tool', 'status', 'user', 'tool', 'divider', 'user'],
  );
  assert.match(blocks[0].text, /^╭─── Claude Code/);
  assert.equal(blocks[1].text, 'im Export soll man das\nFormat wählen können', 'short lines were not wrapped: kept');
  assert.deepEqual([blocks[2].name, blocks[2].arg, blocks[2].out], ['Bash', 'git status --short && git log --oneline -2', 'a1b2c3d v1.2\nd4e5f6a v1.1\n… +10 lines']);
  assert.equal(blocks[3].error, true);
  assert.deepEqual([blocks[4].text, blocks[4].live], ['Sautéed for 40s · done Monday 9:05 AM', false]);
  assert.deepEqual([blocks[6].name, blocks[6].out], ['', 'Successfully updated']);
  assert.equal(blocks[7].text, 'Conversation compacted');
  assert.deepEqual([blocks[8].text, blocks[8].shell], ['ls -la', true]);
});

test("Claude Code's logo at the start stays one block, with what follows it", () => {
  const blocks = parseLines([' ▐▛███▜▌   Claude Code v2.1', '▝▜█████▛▘  Opus · Claude Pro', '  ▘▘ ▝▝    ~/project', '', '❯ hallo'], { agent: 'claude' });
  assert.deepEqual(plain(blocks).map((b) => b.kind), ['raw', 'user']);
  assert.equal(blocks[0].text.split('\n').length, 3);
});

test('dialogs and menus are not taken for prompts: they belong to the input area', () => {
  for (const name of ['claude-permission.txt', 'claude-ask.txt']) {
    const screen = '● Working on it.\n\n' + fixture(name);
    const { blocks, chrome } = parseChat({ screen, agent: 'claude' });
    assert.deepEqual(plain(blocks).map((b) => b.kind), ['text'], name);
    assert.equal(chrome, screen.split('\n').findIndex((l) => l.startsWith('───')), name);
  }
  assert.equal(parseLines(['❯ 1. Yes', '  2. No']).filter((b) => b.kind === 'user').length, 0);
});

test('the transcript above the screen: markdown kept, a message cut at the screen top not shown twice', () => {
  const history = '❯ prüf das\n\n● Geprüft:\n  - Alle **fünf** Felder\n  - `go vet` läuft\n';
  const screen = '  - Alle fünf Felder\n  - go vet läuft\n\n❯ weiter\n\n● Fertig.';
  const { blocks } = parseChat({ history, screen, source: 'transcript', agent: 'claude' });
  assert.deepEqual(
    plain(blocks).map((b) => [b.kind, b.text]),
    [
      ['user', 'prüf das'],
      ['text', 'Geprüft:\n- Alle **fünf** Felder\n- `go vet` läuft'],
      ['user', 'weiter'],
      ['text', 'Fertig.'],
    ],
  );
  assert.equal(blocks[1].markdown, true);
  assert.equal(blocks[3].markdown, false);
});

test('Codex: bullets, its tool lines with └ output, the working line and the composer', () => {
  const screen = `› Write a test for the parser

• I'll look at the helpers first.

• Explored
  └ Read helpers.js
    List test

• Ran npm test
  └ > vicar@0.1.0 test
    ok 1

─ Worked for 1m 05s ──────────────────────

• Working (12s • esc to interrupt)

› Implement {feature}

  ? for shortcuts                       100% context left`;
  const { blocks, chrome } = parseChat({ screen, agent: 'codex' });
  assert.equal(screen.split('\n').slice(chrome).find((l) => l.trim()), '› Implement {feature}');
  assert.deepEqual(
    plain(blocks).map((b) => [b.kind, b.text ?? b.name]),
    [
      ['user', 'Write a test for the parser'],
      ['text', "I'll look at the helpers first."],
      ['tool', 'Explored'],
      ['tool', 'Ran'],
      ['divider', 'Worked for 1m 05s'],
      ['status', 'Working (12s)'],
    ],
  );
  assert.deepEqual([blocks[2].tool, blocks[2].out], ['search', 'Read helpers.js\nList test']);
  assert.deepEqual([blocks[3].arg, blocks[3].tool], ['npm test', 'shell']);
});

test('OpenCode: ┃ prompts, $ commands, its meta lines; a permission box stays as it is', () => {
  const blocks = parseLines(fixture('opencode-busy-screen.txt').split('\n'), { agent: 'opencode' });
  const kinds = plain(blocks).map((b) => b.kind);
  assert.ok(kinds.includes('user') && kinds.includes('tool') && kinds.includes('text'), kinds.join(' '));
  assert.ok(blocks.some((b) => b.kind === 'user' && b.text === 'Run the shell command: date'));
  assert.ok(blocks.some((b) => b.kind === 'tool' && b.name === '$' && b.arg === 'uname -s' && b.tool === 'shell'));
  assert.ok(blocks.some((b) => b.kind === 'raw' && /Permission required/.test(b.text)));
  assert.ok(blocks.some((b) => b.kind === 'status' && /^Build/.test(b.text)));
});

test('reflow joins what the terminal wrapped, not lists, tables or short lines', () => {
  const lines = [
    'Das ist ein langer Absatz, den das Terminal',
    'umgebrochen hat, weil er nicht passte.',
    '- ein Punkt, der ebenfalls sehr lang ist und',
    '  umgebrochen wurde',
    '- kurz',
    '│ a │ b │',
    '│ c │ d │',
    'Fertig.',
  ];
  assert.deepEqual(reflow(lines), [
    'Das ist ein langer Absatz, den das Terminal umgebrochen hat, weil er nicht passte.',
    '- ein Punkt, der ebenfalls sehr lang ist und umgebrochen wurde',
    '- kurz',
    '│ a │ b │',
    '│ c │ d │',
    'Fertig.',
  ]);
  assert.deepEqual(reflow(['kurz', 'auch kurz']), ['kurz', 'auch kurz']);
});

test('markdown blocks and inline marks', () => {
  const md = markdownBlocks('# Plan\n\nText with `code`.\n\n1. one\n2. two\n   - sub\n\n```js\nlet a = 1;\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> quoted\n\n---');
  assert.deepEqual(
    md.map((n) => n.t),
    ['h', 'p', 'ol', 'code', 'table', 'quote', 'hr'],
  );
  assert.equal(md[2].items.length, 2);
  assert.equal(md[2].items[1].sub[0].t, 'ul');
  assert.deepEqual([md[3].lang, md[3].text], ['js', 'let a = 1;']);
  assert.deepEqual(md[4].rows, [['1', '2']]);
  assert.deepEqual(
    inlineTokens('Run `npm test`, see **docs** at [the site](https://example.com) or https://example.com/x. a*b*c').map((t) => [t.t, t.text]),
    [
      ['text', 'Run '],
      ['code', 'npm test'],
      ['text', ', see '],
      ['strong', 'docs'],
      ['text', ' at '],
      ['link', 'the site'],
      ['text', ' or '],
      ['link', 'https://example.com/x'],
      ['text', '. a*b*c'],
    ],
  );
  // Only web links become links.
  assert.ok(inlineTokens('[x](javascript:alert(1))').every((t) => t.t === 'text'));
});

test('tool kinds', () => {
  assert.deepEqual(
    ['Bash', 'Update', 'Search', 'Read', 'Web Search', 'Agent', 'Update Todos', 'herdr - pane_read (MCP)', 'Whatever'].map(toolKind),
    ['shell', 'edit', 'search', 'read', 'web', 'agent', 'todo', 'mcp', 'tool'],
  );
  assert.equal(chromeStart(['● hi', 'plain']), 2);
});

const chat = (name) => fs.readFileSync(new URL(`./fixtures/chat/${name}`, import.meta.url), 'utf8');
const shape = (blocks) => plain(blocks).map((b) => [b.kind, b.kind === 'tool' ? `${b.name} ${b.arg}`.trim() : b.text]);

test('Antigravity (real screen): the prompt under its rule, thoughts, tool lines, unmarked answer, input area', () => {
  const screen = chat('agy.txt');
  const { blocks, chrome } = parseChat({ screen, agent: 'agy' });
  assert.deepEqual(shape(blocks).slice(1, 9).map(([k, t]) => [k, t.slice(0, 40)]), [
    ['divider', ''],
    ['user', 'Lies README.md und math.js und erkläre i'],
    ['status', 'Thought for 14.8s'],
    ['tool', 'Explored 2 files (README.md, math.js)'],
    ['tool', 'Ran ls -la'],
    ['tool', 'Explored 1 file (notes.json)'],
    ['tool', 'Called 1 MCP tool (docs/search)'],
    ['text', 'Laut README.md handelt es sich bei Demo '],
  ]);
  assert.equal(blocks[0].kind, 'raw', 'the logo');
  assert.match(blocks[8].text, /\n• Dokumentation/, 'its list stays a list');
  assert.match(blocks[8].text, /\n```\ntotal 12\n[^`]+README\.md\n```$/, 'the command output it shows is code');
  assert.deepEqual(screen.split('\n').slice(chrome).filter((l) => l.trim()).map((l) => l.trim()[0]), ['─', '>', '─', '?']);
});

test('OpenCode (real screens): ┃ prompt, thoughts, → ✱ tools, a ┃ command with output, meta line, input area', () => {
  const top = parseChat({ screen: chat('opencode-top.txt'), agent: 'opencode' });
  assert.deepEqual(shape(top.blocks).slice(0, 7).map(([k, t]) => [k, t.split('\n')[0].slice(0, 30)]), [
    ['user', 'Lies README.md und math.js und'],
    ['status', 'Thought: 1.2s'],
    ['tool', 'Read README.md'],
    ['tool', 'Glob "math.js" (1 match)'],
    ['status', 'Thought: 341ms'],
    ['tool', 'Read math.js'],
    ['tool', '$ ls -la'],
  ]);
  assert.deepEqual([top.blocks[2].tool, top.blocks[3].tool, top.blocks[6].tool], ['read', 'search', 'shell']);
  assert.match(top.blocks[6].out, /^total 12\n/);
  // Cut off above: the rest of the command's output is not taken for a prompt.
  const bottom = parseChat({ screen: chat('opencode-bottom.txt'), agent: 'opencode' });
  assert.deepEqual(shape(bottom.blocks).map(([k]) => k), ['tool', 'status', 'text', 'status']);
  assert.equal(bottom.blocks[3].text, 'Build · MiMo-V2.6-Flash Free · 18.1s');
  for (const r of [top, bottom]) assert.match(chat('opencode-top.txt').split('\n')[r.chrome] ?? '', /^\s*(┃|$)/);
  // Kilo is built on OpenCode and draws the same.
  assert.deepEqual(shape(parseChat({ screen: chat('opencode-top.txt'), agent: 'kilo' }).blocks), shape(top.blocks));
});

test('Gemini-style agents: > prompts, ✦ answers, tool boxes, a spinner, the input box', () => {
  const screen = `> Lies die README

✦ Ich lese zuerst die Datei.

╭──────────────────────────────────────────╮
│ ✓  ReadFile README.md                    │
│                                          │
│    # Demo                                │
│    A tiny demo project.                  │
╰──────────────────────────────────────────╯

╭──────────────────────────────────────────╮
│ ✗  Shell npm test                        │
│    npm ERR! missing script: test         │
╰──────────────────────────────────────────╯

✦ Das Projekt ist ein kleines Demo:
  - eine Funktion
  - keine Tests

⠏ Thinking about the answer (esc to cancel, 3s)

╭──────────────────────────────────────────╮
│ >   Type your message or @path/to/file   │
╰──────────────────────────────────────────╯
~/demo            no sandbox            model (99% context left)`;
  const { blocks, chrome } = parseChat({ screen, agent: 'qwen' });
  assert.deepEqual(shape(blocks), [
    ['user', 'Lies die README'],
    ['text', 'Ich lese zuerst die Datei.'],
    ['tool', 'ReadFile README.md'],
    ['tool', 'Shell npm test'],
    ['text', 'Das Projekt ist ein kleines Demo:\n- eine Funktion\n- keine Tests'],
    ['status', 'Thinking about the answer'],
  ]);
  assert.deepEqual([blocks[2].tool, blocks[2].out, blocks[3].error], ['read', '# Demo\nA tiny demo project.', true]);
  assert.match(screen.split('\n').slice(chrome).find((l) => l.trim()), /^╭/);
});

test('other marks: ⛬ answers, a bare footer; unmarked agents get their prompts from what Vicar sent', () => {
  const droid = parseChat({ screen: '> fix the build\n\n⛬ I will check the config first.\n\n⛬ Edit src/app.js\n  ⎿  +2 -1\n\n  shift+tab to cycle modes · ? for help', agent: 'droid' });
  assert.deepEqual(shape(droid.blocks), [
    ['user', 'fix the build'],
    ['text', 'I will check the config first.'],
    ['tool', 'Edit src/app.js'],
  ]);
  assert.match(droid.blocks.length && '  shift+tab to cycle modes · ? for help', /shift\+tab/);
  assert.equal(droid.chrome, 6, 'from the blank line above the keys');

  // An agent that draws prompts without any mark (or framed): found by its text.
  const prompt = 'Lies die README und fasse sie in zwei Sätzen zusammen, bitte ohne Aufzählung';
  const screen = ` Lies die README und fasse sie in zwei Sätzen
 zusammen, bitte ohne Aufzählung

 read README.md

 Das ist ein kleines Demo-Projekt mit einer einzigen Funktion. Mehr steht nicht in der README.`;
  const { blocks } = parseChat({ screen, agent: 'pi', prompts: ['something else', prompt] });
  assert.deepEqual(shape(blocks).map(([k, t]) => [k, t.slice(0, 30)]), [
    ['user', 'Lies die README und fasse sie '],
    ['text', 'read README.md\n\nDas ist ein kl'],
  ]);
  assert.equal(blocks[0].text, prompt, 'the prompt as it was sent');
  // Without it the same lines are just text, nothing is lost.
  assert.equal(parseChat({ screen, agent: 'pi' }).blocks[0].kind, 'text');
});

test('prose without marks is text, output and tables are not', async () => {
  const { isProse } = await import('../web/js/chat-parse.js');
  assert.equal(isProse(['Das ist ein ganz normaler Satz mit Wörtern.', 'Und noch einer.']), true);
  assert.equal(isProse(['total 12', 'drwxr-xr-x 2 root root 100 Dec 21 03:04 .']), false);
  assert.equal(isProse(['name      size', 'app.js    12']), false);
  assert.equal(isProse(['const a = 1;']), false);
});

test("Claude's own questions become a block with the answers", () => {
  const screen = (...l) => parseLines(l, { agent: 'claude' });
  const [a] = screen("● Answered Claude's questions:", '  ⎿ \u00a0· Welche Farbe? → Rot', '     · Welche Extras willst du für den neuen Knopf auf der Startseite haben? → Schatten,', '       Rahmen');
  assert.equal(a.kind, 'ask');
  assert.equal(a.state, 'answered');
  assert.deepEqual(a.items, [
    { q: 'Welche Farbe?', a: 'Rot' },
    { q: 'Welche Extras willst du für den neuen Knopf auf der Startseite haben?', a: 'Schatten, Rahmen' },
  ]);
  const [d] = screen("● Declined to answer Claude's questions:", '  ⎿ \u00a0· Welches Layout (neu)? (Liste / Raster (eng) / Spalten)');
  assert.equal(d.state, 'declined');
  assert.deepEqual(d.items, [{ q: 'Welches Layout (neu)?', a: '' }]);
  const [o] = screen('● Claude asked:', '  ⎿ \u00a0· Welche Farbe? (Rot / Blau)', '     ● No response after 1m · continued without an answer');
  assert.equal(o.state, 'open');
  assert.deepEqual(o.items, [{ q: 'Welche Farbe?', a: '' }]);
  assert.match(o.note, /^No response after 1m/);
});
