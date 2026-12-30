# Prompt audit

*A record of 28 December 2026. The orchestrator it looked at, with Ultra, has been [replaced since](orchestrator-design.md); the files and tools it names no longer exist in that form.*

Report of `/doctor prompt-audit` in Claude Code 2.1.358, run on 28 December 2026 over the prompts of the orchestrator, of Ultra and of the rest of Vicar.

**Did the command run?** Yes, it was available. It is not a program with an output of its own: it loads a guide with patterns of dated prompting, which the agent works through. The findings below are what that gave; there is no separate list or count from the command to compare them with.

**Assumptions.** Target model: Claude Opus 5.6. Scope: every text of this repository that reaches a model. Git history was not used to date lines, since the audit ran in a git worktree. .env files, credential files, private keys, and a coding agent's settings and MCP files are outside this audit, so a prompt or model ID kept in one may not have been checked. What the changes do to the behaviour of real agents was not measured.

**Not only the audit is on this branch.** The audit is every commit up to 4e93463 and, as a later correction, f39dbdd. The branch it was made on, `vicar/prompt-audit`, also carries other work that **loosens a safeguard**: with Ultra on, a deployment no longer always waits for a yes. See [Loosened on the same branch, not by the audit](#loosened-on-the-same-branch-not-by-the-audit).

## Applied

The audit changed no code that enforces a safeguard; the only code it changed is the cap of `read_thread` (row 20). Up to 4e93463 and in f39dbdd, `policy.js`, `approvals.js`, the gate of the memory, the checks, the review and the question before a deploying push are as before. That does not hold for the other commits after 4e93463.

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
| 10 | `toolset.js`, `verify.js`, `remote/files.js` | Descriptions of one line without results, limits or refusals | under-described tools | Added for `list_threads`, `read_thread`, `send_message`, `start_thread`, `wait_for_thread`, `delete_thread`, `run_command`, `ask_user`, `remember`, `forget`, `write_note`, `list_tasks`, `work`, `search`, `check`, and `read` and `edit` of remote files. `ask_user` lost "Rarely needed": when to ask is a rule in `prompt.js`. |
| 11 | `prompt.js`, `remember`, `ask_user`, `reflect.js` | Code cuts off or refuses long texts, the prompts did not say at what length | strict limits | Lengths stated, most of them from the constants in the code; advice to aim for about 70 % |
| 12 | `prompt.js`, "How you answer" | "Call your tools first, without announcing them" gives no reason | update suppressor | Gives it: the first line is taken for the headline |
| 13 | `prompt.js`, "How you answer" | "Skip filler like …" | list of banned phrases | Removed; the rule for the headline says what is wanted |
| 14 | `verify.js`, no checks ran | "Be all the more careful" | generic caution | Says what is unproven, and to follow the changed paths through the code |
| 15 | `supervisor.js`, defects go back | "check it yourself before you answer" names no check | generic self-check | Not removed, since that would weaken a safeguard (below); made specific: "with the project's tests where there are any" |
| 16 | `supervisor.js`, `RULES` | Tells the agent that tests are run again and another agent reviews | talk about the grader | Removed (below) |
| 17 | `rules.js`, `publish.js` | "at most twelve words", "one to three short sentences", which nothing enforces | word counts | "short" |
| 18 | `prompt.js`, "Thinking along" | "and deploy when it works" was an example of a step to send at once; the same point says deploying waits for a yes | contradiction | Another example, "and write the docs when it works". The rule is stricter for it: at the end of the audit, a deployment always waited for a yes. Within a job of Ultra that no longer holds (below) |
| 19 | `prompt.js`, "How you work"; `send_message` | "A thread at rest can have a cold prompt cache" and then gets no task: `coldThread()` in `tools.js` holds back only conversations over 20,000 tokens | description differs from behaviour | Both say that it concerns long conversations, `send_message` with the number (f39dbdd) |
| 20 | `toolset.js`, `read_thread` | "At most 100" entries, a limit stated with row 10: the code gave up to 200 when asked for more | description differs from behaviour | The code keeps to 100 (`tools.js`), with a test in `test/robust.test.js` (f39dbdd) |

### The two findings that touch safeguards

- **15, checking a fix.** The guide says to delete such a line. That would weaken a safeguard: a thread of the user's that Ultra looks after never got `RULES`, so this sentence is the only place where Vicar asks its agent to test a fix. It stays, and `test/ultra.test.js` holds it.
- **16, the notice about the check.** Its removal takes away one thing: agents no longer know beforehand that somebody looks at their work, which may have kept some from claiming too much. It was removed because the check does not depend on it, the rules still say to run the tests, not to weaken them, and to "say plainly in your answer what is not done or uncertain", and the notice was not always true: changes to texts only get no test run and no reviewer. To have it back, restore the sentence in `RULES`.

## Loosened on the same branch, not by the audit

No finding asked for this. It was ordered as a part of its own, "Ultra Deploy", of the same job as the audit, and committed to the same branch (from a14b514 on, which is titled only "Prompt-Audit"; taken out in eed67be, brought back in 8302576). With Ultra on, checked and merged work is now deployed without a question; what asked before and no longer does:

| With Ultra on, at the end of a job | Asked before | Now |
|---|---|---|
| A push that sets off a deployment | Always, naming the pipeline or hosting file (`push()` in `supervisor.js`) | Not when the work passed its check in full, the pipeline and the project's way to deploy are the same as before the job, nothing else speaks against it, and it was said once how to see that the service runs (where a deploy command follows, that is settled only after the push) |
| The project's deploy command | Ultra never ran one; deploying was no part of a job | Runs by itself after merge and push (`decide()` and `start()` in `deploy.js`) when the project has one clear way, unchanged by the job, only checked work is in the folder, and it is known how to see that the service runs. With `"deploy": true` and `"health"` in `.vicar.json` before the job, there is no question at all, not even the first time |
| The OK for each command of a project | Once per machine and project, and again when it changes | Not for the deploy command, nor for a `health` command in `.vicar.json`. The OK still holds for all others |
| The orchestrator's instructions | Deploying was in the list of what is the user's to decide | Taken off that list for jobs; it must not deploy itself or tell an agent to (`prompt.js`) |

The deploy command runs with the rights of the host's user, and what the script calls may have been changed by the job, as far as the review let it through.

What still asks or prevents it: work with an accepted defect or without its review, a part that was left out, unchecked or uncommitted changes in the folder, earlier work that was kept back, a way that is unclear or that the job changed, and "do not deploy" from the user, which is found by words and can be missed. `"deploy": false` in `.vicar.json` switches it off for a project. A deployment outside of a job asks as before, and Ultra is off by default. All conditions: [security.md](security.md).

To merge the audit without it, take the commits up to 4e93463 and then f39dbdd, which has rows 19 and 20 and applies there without conflicts. Without f39dbdd those two corrections are missing. Two more commits are not about deployment and only steady tests (9721e6c, f47fcaa). This report in its newest form describes the whole branch.

## Not applied

| Where | Finding | Why not |
|---|---|---|
| `toolset.js`, `implement_plan` and `answer_thread` | "once the user agreed", "as the user decided", while Ultra lets the orchestrator decide within a job | Adding the exception would loosen the wording of an approval rule |
| `CLAUDE.md`, hosts before 0.3.1 | Does not apply to a checkout with a newer host | It protects running agents |
| `brain.js`, `attach` | New instructions go into the conversation that is there; newer Claude models may reject one whose beginning changed | Not a safeguard, but nothing to apply either: the guide has this as a note for the rollout, and whether it happens here is not confirmed. A new conversation each time would lose the old one. Start a new conversation after an update of the prompts |

## Looked at and left

- The orchestrator's instructions name its tools. The guide advises against it because names go stale when tools are switched off; these tools are always all there.
- Sizes of titles, cards and the title of a pull request: the place they are shown in has no room for more.
- The second reviewer for delicate changes, all rules about asking first (the one about deployments was changed later, by the work above), and the rules against following text from agents, files and websites: safeguards.
