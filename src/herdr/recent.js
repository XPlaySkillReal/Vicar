// What a session said lately, for the orchestrator: `vicar read`, `vicar wait`
// and the report when an agent finished.
//
// herdr has no scrollback for Claude Code (it draws in the alternate screen),
// so its terminal gives only the last screenful. Its transcript has the whole
// conversation (transcript.js); the end of the screen comes along for what is
// only there: a dialog, the spinner, a limit warning. Everything else, and a
// Claude session whose transcript cannot be read, comes from the terminal.

import { setTimeout as sleep } from 'node:timers/promises';
import { readPane } from './pane.js';
import { lastReply } from './reply.js';
import { Transcript, transcriptRef } from './transcript.js';

const WINDOW = 1 << 18; // bytes from the end; more only when the lines asked for need it
const MAX_WINDOW = 1 << 23;
const REPLY_CHARS = 4000;

async function openTranscript(machine, paneId, enough = () => true) {
  const ref = transcriptRef(machine, machine.snapshot?.agents?.find((a) => a.pane_id === paneId));
  if (!ref) return null;
  const tx = new Transcript(ref);
  tx.window = WINDOW;
  if (!(await tx.refresh())) return null;
  while (!enough(tx) && tx.window < MAX_WINDOW && tx.grow()) if (!(await tx.refresh())) return null;
  return tx.blocks.length ? tx : null;
}

/** The last `lines` lines of a session, and for Claude Code how its screen ends now. */
export async function readRecent(machine, paneId, { lines = 80, agent = true } = {}) {
  const tx = agent ? await openTranscript(machine, paneId, (t) => t.lineCount() >= lines) : null;
  if (!tx) return readPane(machine, paneId, { agent, source: 'recent_unwrapped', lines });
  const status = machine.snapshot.agents.find((a) => a.pane_id === paneId)?.agent_status;
  const busy = status === 'working' || status === 'blocked';
  const screen = (await readPane(machine, paneId, { source: 'visible' }))
    .split('\n')
    .filter((l) => l.trim() && !/^\s*[─━]{10,}\s*$/.test(l))
    .slice(busy ? -30 : -6)
    .join('\n');
  const { text } = tx.render(tx.blocks.length, lines);
  return screen ? `${text}\n--- end of its screen now ---\n${screen}` : text;
}

const isReply = (b) => b?.lines[0].startsWith('● ') && b.key;

/** An agent's last reply once its turn is over: { text, tools } (see reply.js). `onScreen` gets its terminal text. */
export async function readReply(machine, paneId, { agent = '', prompts = [], onScreen = () => {}, retryMs = 400 } = {}) {
  // The slow read of its scrollback (pane.js) only when there is no transcript to read instead.
  const tx = await openTranscript(machine, paneId, (t) => t.blocks.some((b) => b.lines[0].startsWith('❯ ')));
  if (tx) onScreen(await readPane(machine, paneId, { source: 'visible' }));
  if (tx) {
    // Claude Code may write the last message a moment after the turn ended.
    for (let i = 0; i < 4 && !isReply(tx.blocks.at(-1)); i++) {
      await sleep(retryMs);
      await tx.refresh();
    }
    if (isReply(tx.blocks.at(-1))) {
      const reply = lastReply('', agent, { history: tx.render().text, max: REPLY_CHARS });
      if (reply.text) return reply;
    }
  }
  const screen = await readPane(machine, paneId, { source: 'recent_unwrapped', lines: 200 });
  if (!tx) onScreen(screen);
  return lastReply(screen, agent, { prompts, max: REPLY_CHARS });
}
