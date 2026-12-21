// What an agent said at the end of its turn, read from its terminal the way
// the chat view lays it out: the text after the last prompt
// (or message from another session). The orchestrator
// gets it with the "finished" event, so it can report without reading the
// session itself.

import { parseChat } from '../../web/js/chat-parse.js';

/**
 * The agent's last reply in `screen` (plain text, scrollback included), at
 * most `max` characters (the end is kept: agents sum up last). Tool calls
 * in between are counted, not quoted.
 */
export function lastReply(screen, agent = '', { max = 1500, prompts = [] } = {}) {
  const { blocks } = parseChat({ screen, agent, prompts });
  const after = blocks.slice(blocks.findLastIndex((b) => b.kind === 'user' || b.kind === 'peer') + 1);
  let text = after
    .filter((b) => b.kind === 'text')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n\n');
  if (text.length > max) text = '…' + text.slice(-max).replace(/^\S*\s/, '');
  return { text, tools: after.filter((b) => b.kind === 'tool').length };
}
