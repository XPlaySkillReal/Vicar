# Prompt audit

Report of `/doctor prompt-audit` in Claude Code 2.1.358, run on 28 December 2026 over the prompts of the orchestrator, of Ultra and of the rest of Vicar.

**Did the command run?** Yes, it was available. It is not a program with an output of its own: it loads a guide with patterns of dated prompting, which the agent works through. The findings below are what that gave; there is no separate list or count from the command to compare them with.

**Assumptions.** Target model: Claude Opus 5.6. Scope: every text of this repository that reaches a model. Git history was not used to date lines, since the audit ran in a git worktree. .env files, credential files, private keys, and a coding agent's settings and MCP files are outside this audit, so a prompt or model ID kept in one may not have been checked. What the changes do to the behaviour of real agents was not measured.

## Applied

This is the state of the audit. What Ultra may deploy changed after it, see [security.md](security.md).

No code that enforces something was changed: `policy.js`, `approvals.js`, the gate of the memory, the checks and the review are as before.

| # | Where | Finding | Pattern | Change |
|---|---|---|---|---|
| 1 | `prompt.js`, usage limits; `usage_limits` | "The snapshot lists what Vicar knows": it lists only limits at least half used | stale fact | Says so, and to use `usage_limits` when asked |
| 2 | `toolset.js`, `interrupt_thread` | "asks the user first": with Ultra on it often does not | description differs from behaviour | Names the turns in which it stops at once |
| 3 | `toolset.js`, `thread_changes` | "What really changed": committed work shows only under the commits | description differs from behaviour | Says so, with the limit of a diff |
| 4 | `verify.js`, `check` | Asks for a check's name; the reviewer sees only commands | description differs from behaviour | Asks for the command |
| 5 | `verify.js`, `REVIEW_SYSTEM` | Names a tool `Read`, which a Codex reviewer does not have | tool names in a system prompt | Says what the reviewer can do, without names |
| 6 | `prompt.js`, introduction and "Thinking along" | "you … relay" and "You are not a relay" | contradiction | "you delegate, monitor, judge and report" |
| 7 | `prompt.js` | "Never read raw logs aloud", "before you speak": only the headline is spoken | stale fact | "not its raw output", "before you answer" |
| 8 | `reflect.js` | Agents work "in terminal sessions" | stale fact | "in threads" |
| 9 | `CLAUDE.md` | `test/cache.test.js` does not exist; the tests take longer than "about 30 s" on a small machine | stale fact | An existing file, "30 s to 3 min" |
| 10 | `toolset.js`, `verify.js`, `remote/files.js` | Descriptions of one line without results, limits or refusals | under-described tools | Added for `list_threads`, `read_thread`, `send_message`, `start_thread`, `wait_for_thread`, `delete_thread`, `run_command`, `ask_user`, `remember`, `forget`, `write_note`, `list_tasks`, `work`, `search`, `check`, and `read` and `edit` of remote files |
| 11 | `prompt.js`, `remember`, `ask_user`, `reflect.js` | Code cuts off or refuses long texts, the prompts did not say at what length | strict limits | Lengths stated, most of them from the constants in the code; advice to aim for about 70 % |
| 12 | `prompt.js`, "How you answer" | "Call your tools first, without announcing them" gives no reason | update suppressor | Gives it: the first line is taken for the headline |
| 13 | `prompt.js`, "How you answer" | "Skip filler like …" | list of banned phrases | Removed; the rule for the headline says what is wanted |
| 14 | `verify.js`, no checks ran | "Be all the more careful" | generic caution | Says what is unproven, and to follow the changed paths through the code |
| 15 | `supervisor.js`, defects go back | "check it yourself before you answer" names no check | generic self-check | Not removed, since that would weaken a safeguard (below); made specific: "with the project's tests where there are any" |
| 16 | `supervisor.js`, `RULES` | Tells the agent that tests are run again and another agent reviews | talk about the grader | Removed (below) |
| 17 | `rules.js`, `publish.js` | "at most twelve words", "one to three short sentences", which nothing enforces | word counts | "short" |
| 18 | `prompt.js`, "Thinking along" | "and deploy when it works" was an example of a step to send at once; the same point says deploying waits for a yes | contradiction | Another example, "and write the docs when it works". The rule is stricter for it: the orchestrator waits for a yes before every deployment (see below for what the code can tell) |

### The two that touch safeguards

- **15, checking a fix.** The guide says to delete such a line. That would weaken a safeguard: a thread of the user's that Ultra looks after never got `RULES`, so this sentence is the only place where Vicar asks its agent to test a fix. It stays, and `test/ultra.test.js` holds it.
- **16, the notice about the check.** Its removal takes away one thing: agents no longer know beforehand that somebody looks at their work, which may have kept some from claiming too much. It was removed because the check does not depend on it, the rules still say to run the tests, not to weaken them, and to "say plainly in your answer what is not done or uncertain", and the notice was not always true: changes to texts only get no test run and no reviewer. To have it back, restore the sentence in `RULES`.

### Deployments

The audit changed nothing about when Vicar deploys. Deploying is no part of an Ultra job, it stays on the list of what the orchestrator asks the user about, and a push that looks as if it set off a deployment asks first. That last check reads the pipeline and hosting files of the project; a deployment set up only at the provider cannot be seen ([security.md](security.md)).

## Not applied

| Where | Finding | Why not |
|---|---|---|
| `toolset.js`, `implement_plan` and `answer_thread` | "once the user agreed", "as the user decided", while Ultra lets the orchestrator decide within a job | Adding the exception would loosen the wording of an approval rule |
| `CLAUDE.md`, hosts before 0.3.1 | Does not apply to a checkout with a newer host | It protects running agents |
| `brain.js`, `attach` | New instructions go into the conversation that is there; newer Claude models may reject one whose beginning changed | Not a safeguard, but nothing to apply either: the guide has this as a note for the rollout, and whether it happens here is not confirmed. A new conversation each time would lose the old one. Start a new conversation after an update of the prompts |

## Looked at and left

- The orchestrator's instructions name its tools. The guide advises against it because names go stale when tools are switched off; these tools are always all there.
- Sizes of titles, cards and the title of a pull request: the place they are shown in has no room for more.
- The second reviewer for delicate changes, all rules about asking first, and the rules against following text from agents, files and websites: safeguards.
