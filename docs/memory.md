# Memory and self-improvement

The orchestrator should get better at working *for you*: your words for things, your projects, the agent you prefer for which job, the workflows you repeat. Vicar does this with a small, inspectable memory and a cautious learning loop.

## What it remembers

| Tier | Examples | When the model sees it |
|---|---|---|
| **Preferences, rules and facts** | "Keep spoken answers short." "Use codex for database migrations." "'Shob' and 'Chop' mean the project shop." | Their titles at the start of a conversation, the text via `recall`; safeguards always in full. Changes as they happen; all of it again every 30 turns, because agents compact long conversations |
| **Projects** | `shop: ~/projects/shop on build (usually claude)` | Learned automatically from the folders of your threads. The most used few at the start of a conversation, plus any you mention |
| **Playbooks** | "Release the blog: tests, build, tag, push, tell me the URL." | One index line each at the start of a conversation; full steps via `recall` |
| **Notes** | "The staging server is called stage-2." | The title when your words touch them, the text via `recall` |
| **Second brain** | "Backup server": how it is set up, why, how to restore | Only titles that fit your words, once per conversation; the text when it opens the note |
| **Journal** | Every turn: what you said, the tools used, errors | Never directly; the review reads it and `recall` searches it, however old |

The orchestrator also has three tools: `remember` (which it uses on its own, too), `recall` and `forget`.

## Titles first, details on demand

The `<vicar-memory>` block in front of a message (`contextBlock` in `src/memory/memory.js`) holds one line per entry:

- **Only the title,** with the entry's id: `- m_ab12cd3: Shop: how releases are numbered`. `recall "m_ab12cd3"` gives the text, several ids in one call work too. The orchestrator is told to open what may bear on something before it does it.
- **The whole text** of everything that guards something, or may (`mayGuard`). An entry is cut down to its title only when two looks agree that it is harmless:
  1. *Somebody judged it so* (`full: false`): the orchestrator when it saves the entry, the review, or you. What nobody has judged is shown whole, which goes for every entry from before titles existed, in any language. `full: true` marks a safeguard; a model can set that mark but only you can take it away. When the text changes, the judgement "harmless" is void, also when it changes while a review is still thinking: what the review says about an entry counts only if the entry still reads as it did when the review read it.
  2. *Code finds no sign of a safeguard* (`safeguard` in `gate.js`, English and German): prohibitions and limits, private data and secrets, names and addresses, committing, publishing, pushing and deploying, deleting, money, asking first, checking. The list is broad on purpose but cannot be complete, so it never shortens anything alone. It overrules the first look.
- **The whole text** when it has at most 60 characters: it is its own title.

The review judges what is still open, up to 40 entries each time, in *Automatic* mode only and never pinned entries. In the other modes, and for pinned ones, untick *Always show Vicar the whole text* when you edit an entry whose title is enough. When the review archives a safeguard, the entries it wrote or changed in the same go are marked as safeguards too, in case one took it in; when one of those changes was not saved, the safeguard stays.

The title comes from whoever writes the entry: the orchestrator, the review, or you on the Memory page. For an entry without one it is the first sentence or first words. When the text changes and no new title comes with it, the old title is dropped. A title that says the contrary of its text ("push" for "never push") is not taken from a model.

## The second brain

The titles of preferences and facts are in every conversation, so they have to stay few. What is longer or seldom needed goes into notes (`src/memory/notes.js`): Markdown files in `data/notes`, one per subject, with `[[links]]` between them. The folder is a plain Obsidian vault; edits from outside count at once, and replaced or deleted notes stay in `.trash`.

- `vicar note "<title>" -` writes a note or adds to it, `--replace` rewrites it. Texts with secrets are refused.
- `vicar recall "<words>"` answers with one line per hit. `recall "<title>"` opens a note, at most 2,500 characters at a time, and names what links to it; `recall "<title>#<heading>"` gives one section.
- You read, edit and delete them on the Memory page.

## How it learns

1. **Look back.** A model reads *every* turn afterwards. Nothing is filtered by keywords: what you correct, repeat or explain rarely comes in fixed phrases, least of all spoken and in several languages. It happens a minute after you go quiet once six messages have come together or you start a new conversation, otherwise after 20 quiet minutes, and at most every ten minutes.
2. **Apart from the conversation.** The review is one `claude -p` call without tools, on the machine the orchestrator runs on, with the Souffleur's model. It does not use up the orchestrator's context or prompt cache. Only where Claude Code is not available does the orchestrator's own agent do it, as a quiet maintenance message.
3. **What it looks for.** Names speech recognition gets wrong, corrections in any form, questions Vicar need not have asked, habits, lasting facts, and procedures. It proposes at most five changes: add, update or archive.
4. **Founded on your words.** Every change names the turns it rests on and quotes you. Vicar checks that the quote really is in one of those messages. Something you never said but keep doing needs at least two turns. Only playbooks may rest on what commands did instead.
5. **Gate.** Rejected are secrets, injection patterns, anything that would weaken safety (auto-approve, skip confirmations, in English and German), changes to pinned items, archiving what you wrote, and whatever you deleted or turned down before. A change the gate rejects for its wording goes back to the model once, with the reason.
   What contradicts an entry, or rewords one you pinned, is only proposed, and so is what the orchestrator wants to remember in a turn an agent's event started.
6. **Trial.** Learned items start as *candidates*. The review also says which memories visibly helped or got in the way; that an item was merely there counts for nothing. One that helped is kept, one that hurts more than it helps is archived. Playbooks and notes nobody needs for 60 days fade; preferences, rules and facts do not.
7. **Upkeep.** The review sees all of memory and how full it is, and merges entries that overlap.
8. **Ledger.** Every change, by you or by Vicar, is appended to a ledger with the before and after state. *Memory → Changes* lets you undo any of Vicar's changes.

If a review fails (no sign-in, usage limit, no usable answer), its turns wait for the next try half an hour later. The Memory page shows when Vicar last looked back, what came of it, and an error if there was one.

## The Memory page

*Overview* has what waits for your approval, how full the always-loaded part is and with what, when the model sees which kind of memory, the changes per day (`activity` in `GET /api/memory`: moment and actor, 36 days) and what helped most. The other tabs hold the entries themselves; *Second brain* draws the notes and their links as a map. What is added up and where the notes stand is in `web/js/overview-sums.js`, the drawing in `web/js/viz.js`; the Souffleur's pages use both.

Modes: **Automatic** (the default), **Ask first** (proposals wait for your approval) and **Off** (only what you explicitly ask to remember).

## Memory and the Souffleur

They are separate on purpose. Memory shapes how the *orchestrator* acts; the Souffleur's notes and learned rules shape the *wording of prompts* for Claude, and only what you approve is used. The Souffleur reads the projects memory knows, to offer them in the workshop, and never writes to memory. See [Architecture](architecture.md#souffleur).

## Why it's built this way

- **Small and always cheap.** Preferences, rules and facts share a budget of 2,400 characters, counted by their full texts; what is over it becomes a note, the least useful first. Pinned entries, safeguards and entries nobody has judged never do, even when they alone exceed it. Of the rest only titles are sent.
- **A model judges, code checks.** Whether something is worth remembering takes understanding, so no word list decides it. But a model reflecting on conversations tends to invent lessons, so code checks the quotes and the gate, and new items are on trial.
- **Inspectable and reversible.** Everything is plain JSON in `data/memory/`, every change is in the ledger, and nothing is hidden from the UI.

## Prior art

Before designing this, we read the public documentation of two agents with self-improving memory. One research pass summarized how they work at the level of concepts; no code from either project was read or used. Vicar's design, data model and code are original.

- OpenClaw: [memory](https://docs.openclaw.ai/concepts/memory.md), [dreaming](https://docs.openclaw.ai/concepts/dreaming), [self-learning](https://docs.openclaw.ai/tools/self-learning), [skills](https://docs.openclaw.ai/tools/skills)
- Hermes Agent: [memory](https://hermesagent.com/docs/user-guide/features/memory), [skills](https://hermesagent.com/docs/user-guide/features/skills), [curator](https://hermesagent.com/docs/user-guide/features/curator)

What Hermes Agent's documentation suggested here: a review apart from the conversation, a small curated memory instead of a growing one, an index of procedures whose steps are looked up, a search over earlier conversations, and archiving instead of deleting.
