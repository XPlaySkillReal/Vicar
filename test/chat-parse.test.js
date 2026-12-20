import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseChat, parseLines, chromeStart, reflow, markdownBlocks, inlineTokens, toolKind } from '../web/js/chat-parse.js';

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
  const { blocks, chrome } = parseChat({ screen: CLAUDE_SCREEN, agent: 'claude' });
  assert.equal(chrome, CLAUDE_SCREEN.split('\n').findIndex((l) => l.startsWith('───')));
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
  // Tips are dropped, warnings kept.
  assert.deepEqual([status.live, status.notes], [true, ['✘ Auto-update failed · Run claude…']]);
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
