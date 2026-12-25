// What an agent said at the end of its turn, read from its terminal the way
// the chat view lays it out: the text after the last prompt
// (or message from another session). The orchestrator
// gets it with the "finished" event, so it can report without reading the
// session itself.

import { parseChat } from '../../web/js/chat-parse.js';

/**
 * The agent's last reply in `screen` (plain text, scrollback included), at
 * most `max` characters (the end is kept: agents sum up last). Tool calls
 * in between are counted, not quoted. `final`: only its last message, whole, from
 * its start on, to show as the answer. `history`: Claude Code's transcript instead.
 */
export function lastReply(screen, agent = '', { max = 1500, prompts = [], history = '' } = {}) {
  const { blocks } = parseChat({ screen, agent, prompts, ...(history ? { history, source: 'transcript' } : {}) });
  const after = blocks.slice(blocks.findLastIndex((b) => b.kind === 'user' || b.kind === 'peer') + 1);
  // The screen can start in the middle of a long prompt nobody marked as one:
  // what stands above the agent's own first message is not its reply.
  if (after[0]?.kind === 'text' && after[0].cont && after.slice(1).some((b) => b.kind === 'text' && !b.cont)) after.shift();
  const said = (blocks) =>
    blocks
      .filter((b) => b.kind === 'text')
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join('\n\n');
  let text = said(after);
  // Without what it said between its tool calls on the way there.
  const final = said(after.slice(after.findLastIndex((b) => b.kind === 'tool') + 1)) || text;
  if (text.length > max) text = '…' + text.slice(-max).replace(/^\S*\s/, '');
  return { text, final, tools: after.filter((b) => b.kind === 'tool').length };
}
