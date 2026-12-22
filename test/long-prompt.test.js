// A prompt longer than the screen: shown whole, as yours, never as the agent's
// words. Claude Code keeps it in tags of its own and scrolls its start away.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blocksAbove, entryBlocks } from '../src/herdr/transcript.js';
import { lastReply } from '../src/herdr/reply.js';
import { parseChat } from '../web/js/chat-parse.js';

const RULE = '─'.repeat(80);
const PROMPT = ['Please check the orders:', ...Array.from({ length: 40 }, (_, i) => `Rule ${i + 1}: every order is checked before it ships.`), '', '- one', '- two', '', '> a quote', '', 'That is all.'].join('\n');
const pasted = (t) => `\n\n<pasted_content id="1a2b">\n${t}\n</pasted_content id="1a2b">\n`;
const user = (content, extra = {}) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content }, ...extra });
const says = (t) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
const blocksOf = (...entries) => entries.flatMap((e) => entryBlocks(e));
const text = (...entries) => blocksOf(...entries).flatMap((b) => b.lines).join('\n');
const input = ['', RULE, '❯ ', RULE, '  ? for shortcuts'];
const drawn = PROMPT.split('\n').map((l, i) => (i ? '  ' : '❯ ') + l);
const shown = (blocks) => blocks.map((b) => [b.kind, b.text]);

test('pasted prompts are in the conversation, without their tags', () => {
  assert.equal(text(user(pasted('One\nTwo'))), '❯ One\n  Two');
  assert.equal(text(user(`Look at this:\n${pasted('a log')}\nWhat is wrong?`)), '❯ Look at this:\n  \n  a log\n  \n  What is wrong?');
  // A prompt may start with a tag; what Claude Code adds itself stays hidden.
  assert.equal(text(user('<task>\nAdd tests\n</task>')), '❯ <task>\n  Add tests\n  </task>');
  assert.equal(text(user(pasted('<task>\nAdd tests\n</task>'), { origin: undefined })), '❯ <task>\n  Add tests\n  </task>');
  for (const t of ['<system-reminder>x</system-reminder>', '<task-notification>x</task-notification>']) assert.equal(text(user(t)), '');
  assert.equal(text(user('<something>internal</something>', { origin: undefined })), '');
});

test('wherever the screen starts, the prompt is one message and the answer another', () => {
  for (const answer of ['Done, all orders are checked.', 'OK']) {
    const blocks = blocksOf(user(pasted(PROMPT)), says(answer));
    const lines = [...drawn, '', `● ${answer}`];
    for (let from = 0; from <= drawn.length; from++) {
      const screen = [...lines.slice(from), ...input].join('\n');
      const history = blocks.slice(0, blocksAbove(blocks, screen)).flatMap((b, i) => [...(i ? [''] : []), ...b.lines]).join('\n');
      for (const prompts of [[], [PROMPT]]) {
        const got = shown(parseChat({ history, screen, source: 'transcript', agent: 'claude', prompts }).blocks);
        assert.deepEqual(got.map((b) => b[0]), ['user', 'text'], `from line ${from}`);
        assert.equal(got[1][1], answer);
        assert.ok(got[0][1].startsWith('Please check') && got[0][1].endsWith('That is all.'));
        // What the orchestrator is told: only the answer.
        assert.equal(lastReply(screen, 'claude', { prompts }).text, answer);
      }
    }
  }
});

test('a prompt Vicar sent is known by its end when there is no transcript', () => {
  const screen = [...drawn.slice(-12), '', '● Done.', ...input].join('\n');
  assert.deepEqual(shown(parseChat({ screen, agent: 'claude', prompts: [PROMPT] }).blocks), [['user', PROMPT], ['text', 'Done.']]);
});

test('the middle Claude Code leaves out does not cut the prompt in two', () => {
  const short = [...drawn.slice(0, 8), `  ──── (30 lines hidden) ${'─'.repeat(40)}`, ...drawn.slice(38)];
  const screen = [...short, '', '● Done.', ...input].join('\n');
  assert.deepEqual(shown(parseChat({ screen, agent: 'claude', prompts: [PROMPT] }).blocks), [['user', PROMPT], ['text', 'Done.']]);
  const typed = shown(parseChat({ screen, agent: 'claude' }).blocks);
  assert.deepEqual(typed.map((b) => b[0]), ['user', 'text']);
  assert.match(typed[0][1], /… \(30 lines hidden\)[\s\S]*That is all\.$/);
});
