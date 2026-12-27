import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { Transcript, blocksAbove, entryBlocks, transcriptRef } from '../src/herdr/transcript.js';
import { parseChat } from '../web/js/chat-parse.js';
import { Hub } from '../src/hub.js';

const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const CWD = '/home/user/shop';

const user = (content, extra = {}) => ({ type: 'user', cwd: CWD, message: { role: 'user', content }, ...extra });
const assistant = (...content) => ({ type: 'assistant', cwd: CWD, message: { role: 'assistant', content } });
const text = (t) => ({ type: 'text', text: t });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const toolResult = (id, content, isError = false) => user([{ type: 'tool_result', tool_use_id: id, content, is_error: isError }]);

function lines(entries) {
  const tools = new Map();
  return entries.flatMap((e) => entryBlocks(e, tools)).flatMap((b) => b.lines);
}

test('a transcript reads the way Claude Code shows it', () => {
  assert.deepEqual(
    lines([
      user('Add a dark theme\nand keep the colors'),
      assistant({ type: 'thinking', thinking: 'secret' }, text('I will add it.')),
      assistant(toolUse('t1', 'Read', { file_path: `${CWD}/src/theme.css` })),
      toolResult('t1', 'a\nb\nc\nd'),
      assistant(toolUse('t2', 'Bash', { command: 'npm test\necho done' })),
      toolResult('t2', 'ok 1\nok 2\nok 3\nok 4\nok 5'),
      assistant(toolUse('t3', 'Edit', { file_path: `${CWD}/src/theme.css` })),
      toolResult('t3', 'String not found', true),
    ]),
    [
      '❯ Add a dark theme',
      '  and keep the colors',
      '● I will add it.',
      '● Read(src/theme.css)',
      '  ⎿  Read 4 lines',
      '● Bash(npm test)',
      '  ⎿  ok 1',
      '     ok 2',
      '     ok 3',
      '     … +2 lines',
      '● Update(src/theme.css)',
      '  ⎿  Error: String not found',
    ],
  );
});

test('commands show, what Claude hides stays hidden', () => {
  assert.deepEqual(
    lines([
      user('<command-name>/model</command-name>\n<command-args>opus</command-args>'),
      user('<local-command-stdout>Set model to Opus</local-command-stdout>'),
      user('<system-reminder>internal</system-reminder>'),
      user('Continue where you left off.', { isMeta: true }),
      { ...assistant(text('from a subagent')), isSidechain: true },
      { type: 'api-request-blob', message: { role: 'assistant', content: [text('copy')] } },
      assistant(toolUse('m1', 'mcp__files__search', { query: 'logo' })),
    ]),
    ['❯ /model opus', '  ⎿  Set model to Opus', '● files - search (MCP)(logo)'],
  );
});

test('the screen is placed in the conversation by its first known line', () => {
  const tools = new Map();
  const blocks = [
    user('First question'),
    assistant(text('**First** answer, long enough')),
    user('Second question'),
    assistant(text('Second answer that wraps on the screen because it is long')),
  ].flatMap((e) => entryBlocks(e, tools));
  const screen = [
    '  answer, long enough', // the end of a block that started above
    '',
    '❯ Second question',
    '',
    '● Second answer that wraps on the',
    '  screen because it is long',
    '──────────────',
    '❯ First question', // the input box: not conversation
    '──────────────',
  ].join('\n');
  assert.equal(blocksAbove(blocks, screen), 2);
  // Markdown is drawn, not shown: matched by letters and digits.
  assert.equal(blocksAbove(blocks, '● First answer, long enough'), 1);
  // Nothing known on the screen: everything stays above it.
  assert.equal(blocksAbove(blocks, 'just some output'), 4);
});

test('a transcript is read from the end, then only what was added', async (t) => {
  const home = tempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => (prev === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = prev)));
  const dir = path.join(home, 'projects', '-home-user-shop');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${ID}.jsonl`);
  const row = (e) => JSON.stringify(e) + '\n';
  fs.writeFileSync(file, row(user('Hello')) + row(assistant(text('Hi there'))));

  const machine = { def: { kind: 'local' } };
  const agent = { agent: 'claude', agent_session: { kind: 'id', value: ID } };
  assert.equal(transcriptRef(machine, { ...agent, agent: 'codex' }), null);
  assert.equal(transcriptRef(machine, { ...agent, agent_session: { kind: 'id', value: '../../etc/passwd' } }), null);
  assert.equal(transcriptRef({ def: { kind: 'openssh' } }, agent), null);

  const tx = new Transcript(transcriptRef(machine, agent));
  assert.equal(await tx.refresh(), true);
  assert.equal(tx.render().text, '❯ Hello\n\n● Hi there');
  assert.equal(tx.render().more, false);

  // A line still being written waits for its end.
  const next = row(user('Ümlaut ✓'));
  fs.appendFileSync(file, next.slice(0, 12));
  await tx.refresh();
  assert.equal(tx.blocks.length, 2);
  fs.appendFileSync(file, next.slice(12));
  await tx.refresh();
  assert.equal(tx.render().text, '❯ Hello\n\n● Hi there\n\n❯ Ümlaut ✓');
  assert.equal(tx.render(tx.blocks.length, 2).text, '❯ Ümlaut ✓');
  assert.equal(tx.render(tx.blocks.length, 2).more, true);

  // A window that starts inside the file drops its first, partial line, and grows on request.
  const small = new Transcript(transcriptRef(machine, agent));
  small.window = Buffer.byteLength(next) + 5;
  await small.refresh();
  assert.equal(small.render().text, '❯ Ümlaut ✓');
  assert.equal(small.truncated, true);
  assert.equal(small.grow(), true);
  await small.refresh();
  assert.equal(small.render().text, '❯ Hello\n\n● Hi there\n\n❯ Ümlaut ✓');
  assert.equal(small.truncated, false);
  assert.equal(small.grow(), false);
});

test('screens of Claude Code take the conversation from the transcript, others more scrollback on request', async (t) => {
  const home = tempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => (prev === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = prev)));
  const dir = path.join(home, 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${ID}.jsonl`), [user('Old question'), assistant(text('Old answer')), user('New question')].map((e) => JSON.stringify(e)).join('\n') + '\n');

  const scrollback = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
  const reads = [];
  const machine = {
    def: { kind: 'local' },
    snapshot: { agents: [{ pane_id: 'p1', agent: 'claude', agent_session: { kind: 'id', value: ID } }, { pane_id: 'p2', agent: 'codex' }] },
    async call(method, params) {
      reads.push(params);
      if (params.pane_id === 'p1') return { read: { text: '❯ New question\n\n✻ Thinking…' } };
      if (params.source === 'visible') return { read: { text: 'screen 1\nscreen 2' } };
      return { read: { text: [...scrollback.slice(-(params.lines - 2)), 'screen 1', 'screen 2'].join('\n') } };
    },
  };
  const hub = new Hub({ fleet: { locate: (id) => ({ machine, paneId: id.split('/')[1] }) } });

  const claude = await hub.readScreen('m/p1');
  assert.equal(claude.source, 'transcript');
  assert.equal(claude.history, '❯ Old question\n\n● Old answer\n');
  assert.equal(claude.more, false);
  assert.ok(!reads.some((r) => r.pane_id === 'p1' && r.source === 'recent'), 'no terminal scrollback read for Claude');

  const codex = await hub.readScreen('m/p2');
  assert.equal(codex.history.split('\n').length, 500);
  assert.equal(codex.more, true);
  const deeper = await hub.readScreen('m/p2', null, 2000);
  assert.equal(deeper.history.split('\n').length, 2000);
  assert.equal(deeper.history.split('\n').at(-1), 'line 2999');
});

test("under the companion's speech bubble the transcript has the words", async (t) => {
  const home = tempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => (prev === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = prev)));
  const dir = path.join(home, 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  const answer = 'The disk is nearly full, so the next backup may fail tonight.';
  fs.writeFileSync(path.join(dir, `${ID}.jsonl`), [user('How is the disk?'), assistant(text(answer))].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const plain = ['❯ How is the disk?', '', `● ${answer}`, '', '✻ Churned for 3s', ''];
  const said = [...plain];
  [`╭${'─'.repeat(12)}╮`, '│ *blinks*   │', '│ how full   │', `╰${'─'.repeat(12)}╯`].forEach((b, i) => (said[1 + i] = said[1 + i].slice(0, 40).padEnd(40) + b));
  let screen = said;
  const machine = {
    def: { kind: 'local' },
    snapshot: { agents: [{ pane_id: 'p1', agent: 'claude', agent_session: { kind: 'id', value: ID } }] },
    call: async () => ({ read: { text: screen.join('\n') } }),
  };
  const hub = new Hub({ fleet: { locate: () => ({ machine, paneId: 'p1' }) } });
  const over = await hub.readScreen('m/p1');
  assert.equal(over.history, '');
  assert.equal(over.below, `❯ How is the disk?\n\n● ${answer}`);
  screen = plain;
  assert.equal((await hub.readScreen('m/p1', over)).below, undefined);
});

test('over SSH the transcript is found and read with one sh command', async (t) => {
  const home = tempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.claude', 'projects', '-srv-shop');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${ID}.jsonl`);
  const row = (e) => JSON.stringify(e) + '\n';
  fs.writeFileSync(file, row(user('Über SSH ✓')) + row(assistant(text('Answer'))));
  // The SSH channel, played by a local shell in that home.
  const commands = [];
  const exec = (cmd) =>
    new Promise((resolve, reject) => {
      commands.push(cmd);
      execFile('sh', ['-c', cmd], { env: { HOME: home, PATH: process.env.PATH } }, (err, out) => (err ? reject(err) : resolve(out)));
    });
  const ssh = { def: { kind: 'ssh' }, transport: { exec } };
  const tx = new Transcript(transcriptRef(ssh, { agent: 'claude', agent_session: { kind: 'id', value: ID } }));
  assert.equal(await tx.refresh(), true);
  assert.equal(tx.file, file);
  assert.equal(tx.render().text, '❯ Über SSH ✓\n\n● Answer');
  fs.appendFileSync(file, row(user('Next')));
  await tx.refresh();
  assert.equal(tx.render().text, '❯ Über SSH ✓\n\n● Answer\n\n❯ Next');
  assert.equal(commands.length, 2);

  const gone = new Transcript(transcriptRef(ssh, { agent: 'claude', agent_session: { kind: 'id', value: '11111111-2222-3333-4444-555555555555' } }));
  assert.equal(await gone.refresh(), false);
  assert.equal(gone.available, false); // tried again only after a while
});

test("Claude's own questions: nothing while open, then the answers", () => {
  const questions = [{ question: 'Welche Farbe?', options: [{ label: 'Rot' }, { label: 'Blau' }] }];
  const use = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: { questions } }] } };
  const result = (content, toolUseResult, is_error) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content, is_error }] }, toolUseResult });
  const run = (r) => {
    const tools = new Map();
    assert.deepEqual(entryBlocks(use, tools), []);
    return entryBlocks(r, tools).flatMap((b) => b.lines);
  };
  assert.deepEqual(run(result('Your questions have been answered: …', { questions, answers: { 'Welche Farbe?': 'Rot' } })), ["● Answered Claude's questions:", '  ⎿  · Welche Farbe? → Rot']);
  assert.deepEqual(run(result("The user doesn't want to proceed with this tool use.", 'User rejected tool use', true)), ["● Declined to answer Claude's questions:", '  ⎿  · Welche Farbe? (Rot / Blau)']);
  assert.match(run(result('No response after 60s', { questions, answers: {}, afkTimeoutMs: 60000 })).join('\n'), /Claude asked:[^]*No response after 60s/);
  assert.deepEqual(run(result('InputValidationError: …', 'Error', true)), [], 'Claude asks again by itself');
});

test('a message from another Claude session shows as such, never as a prompt of yours', () => {
  const tagged = (body) => `<cross-session-message from="uds:/run/x.sock" from-name="shop-build-server" from-mode="auto">\n${body}\n</cross-session-message>`;
  const idle = { type: 'user', isMeta: true, message: { role: 'user', content: `Another Claude session sent a message:\n${tagged('No tests are running here.\n\nGo ahead.')}\n\nThis came from another Claude session.` } };
  const busy = { type: 'attachment', attachment: { type: 'queued_command', prompt: tagged('The build is finished, restart whenever you like.') } };
  const blocks = [...entryBlocks({ type: 'user', message: { content: 'build it' } }), ...entryBlocks(idle), ...entryBlocks(busy)];
  assert.deepEqual(blocks.slice(1).map((b) => b.lines[0]), ['› Message from @shop-build-server: No tests are running here.', '› Message from @shop-build-server: The build is finished, restart whenever you like.']);
  // Other hidden entries, such as a subagent's report, stay hidden.
  assert.deepEqual(entryBlocks({ type: 'user', isMeta: true, message: { content: 'Another Claude session sent a message:\n<agent-message from="a1">\nreport\n</agent-message>' } }), []);
  // On the screen the name is cut off, and still nothing appears twice.
  assert.equal(blocksAbove(blocks, '› Message from @shop-bu…: The build is finished, restart\n  whenever you like. (ctrl+o to expand)'), 2);
  const { blocks: shown } = parseChat({ history: blocks.map((b) => b.lines.join('\n')).join('\n\n'), source: 'transcript', agent: 'claude' });
  assert.deepEqual(shown.map((b) => b.kind), ['user', 'peer', 'peer']);
  assert.deepEqual([shown[1].from, shown[1].text], ['shop-build-server', 'No tests are running here.\n\nGo ahead.']);
  const screen = parseChat({ screen: '● Asking the others.\n\n› Message from @shop-bu…: The build is finished, restart whenever\n  you like. (ctrl+o to expand)\n\n● Good, I start now.', agent: 'claude' }).blocks;
  assert.deepEqual(screen.map((b) => [b.kind, b.text]), [['text', 'Asking the others.'], ['peer', 'The build is finished, restart whenever you like.'], ['text', 'Good, I start now.']]);
});

test('a full-screen agent is not made to scroll through its screen again and again', async () => {
  let screen = 0;
  const reads = [];
  const agents = [{ pane_id: 'new', agent: 'claude', agent_session: { kind: 'id', value: '99999999-9999-4999-8999-999999999999' } }, { pane_id: 'plain', agent: 'claude' }];
  const machine = {
    def: { kind: 'local' },
    snapshot: { agents },
    async call(method, params) {
      if (method === 'pane.get') return { pane: { agent: 'claude', scroll: { max_offset_from_bottom: 0 } } };
      reads.push(params);
      return { read: { text: params.source === 'visible' ? `screen ${++screen}` : `old\nscreen ${screen}` } };
    },
  };
  const hub = new Hub({ fleet: { locate: (id) => ({ machine, paneId: id.split('/')[1] }) } });
  const scrolled = (id) => reads.filter((r) => r.pane_id === id && r.source === 'recent').length;

  // Nothing was said yet: there is nothing to scroll to.
  let last = await hub.readScreen('m/new');
  last = await hub.readScreen('m/new', last);
  assert.equal(last.text, 'screen 2');
  assert.equal(scrolled('new'), 0);

  // An unknown conversation: read once, kept while the screen moves on, read further back when asked.
  last = await hub.readScreen('m/plain');
  assert.equal(last.history, 'old');
  for (let i = 0; i < 3; i++) last = await hub.readScreen('m/plain', last);
  assert.equal(last.text, 'screen 6');
  assert.equal(last.history, 'old');
  assert.equal(scrolled('plain'), 1);
  await hub.readScreen('m/plain', { ...last, readAt: Date.now() - 5000 }, 2000);
  assert.equal(scrolled('plain'), 2);
});
