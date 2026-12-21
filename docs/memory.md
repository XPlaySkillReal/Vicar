# Memory and self-improvement

The orchestrator should get better at working *for you*: your words for things, your projects, the agent you prefer for which job, the workflows you repeat. Vicar does this with a small, inspectable memory and a cautious learning loop.

## What it remembers

| Tier | Examples | When the model sees it |
|---|---|---|
| **Preferences and rules** | "Keep spoken answers short." "Use codex for database migrations." | Once per conversation, within a 1,400-character budget |
| **Projects** | `shop: ~/projects/shop on build (usually claude)` | Learned automatically from session folders. The most recent few at the start of a conversation, plus any you mention |
| **Playbooks** | "Release the blog: tests, build, tag, push, tell me the URL." | One index line when your request matches; full steps via `recall` |
| **Notes** | "The staging server is called stage-2." | Only via `recall` |
| **Journal** | Every turn: what you said, the tools used, errors | Never directly; it feeds reflection |

The orchestrator also has three tools: `remember` (when you ask it to), `recall` and `forget`.

## How it learns

1. **Signals.** Each turn is scored for salience. Corrections ("no, I meant…") and explicit requests ("from now on…") weigh most. Declined confirmations, failed tools, recoveries after a failure, multi-step workflows and repeated requests add smaller amounts.
2. **Credit.** If the next turn corrects or repeats the previous one, the memory items that were in play get a *hurt* mark. If it moves on, they get a *helped* mark.
3. **Reflection.** Once enough salience has built up and you have been idle for a minute (and at most every ten minutes), the orchestrator agent gets a scrubbed digest of the unreviewed journal as a quiet maintenance message (nothing is spoken, and anything you say stops it) and answers with `vicar submit`. It may propose **at most two** operations: add a preference, rule, note or playbook, update an item, or archive one. Each must quote evidence from the digest and state a confidence.
4. **Gate.** Proposals are rejected if they lack evidence, have low confidence, contain secrets or injection patterns, would weaken safety (auto-approve, skip confirmations, destructive commands), touch pinned items or items you wrote, or try to add a preference or rule without your own words behind it.
5. **Trial.** Learned items start as *candidates*. Two helpful uses with no harm promote them. Items that hurt more than they help, go unused for 60 days, or rank too low are archived.
6. **Ledger.** Every change, by you or by Vicar, is appended to a ledger with the before and after state. *Memory → Recent changes* lets you undo any of Vicar's changes.

Modes: **Automatic** (the default), **Ask first** (proposals wait for your approval) and **Off** (only what you explicitly ask to remember).

## Memory and the Souffleur

They are separate on purpose. Memory shapes how the *orchestrator* acts; the Souffleur's notes and learned rules shape the *wording of prompts* for Claude, and only what you approve is used. The Souffleur reads the projects memory knows, to offer them in the workshop, and never writes to memory. See [Architecture](architecture.md#souffleur).

## Why it's built this way

- **Small and always cheap.** The always-loaded part has a hard budget, so memory never makes every turn expensive.
- **Evidence over intuition.** A model reflecting on its own work tends to invent lessons. Requiring quotes, user-originated evidence for rules, and a trial period keeps the memory grounded.
- **Inspectable and reversible.** Everything is plain JSON in `data/memory/`, every change is in the ledger, and nothing is hidden from the UI.

## Prior art

Before designing this, we read the public documentation of two agents with self-improving memory. One research pass summarized how they work at the level of concepts; no code from either project was read or used. Vicar's design, data model and code are original.

- OpenClaw: [memory](https://docs.openclaw.ai/concepts/memory.md), [dreaming](https://docs.openclaw.ai/concepts/dreaming), [self-learning](https://docs.openclaw.ai/tools/self-learning), [skills](https://docs.openclaw.ai/tools/skills)
- Hermes Agent: [memory](https://hermesagent.com/docs/user-guide/features/memory), [skills](https://hermesagent.com/docs/user-guide/features/skills), [curator](https://hermesagent.com/docs/user-guide/features/curator)
