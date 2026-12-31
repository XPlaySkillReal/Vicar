# Design: a new orchestrator

Status: built, 30 December 2026. [architecture.md](architecture.md) describes how it works now; this document says why. It replaced **Ultra** entirely: jobs, rounds, *Try again*, the independent review and everything around them. "Today" below means the time before the change. Where the code showed something better than the design, the text was changed; [what became different](#what-became-different-when-it-was-built) lists it.

**In one paragraph.** One wish is one thread. The orchestrator passes the wish on in one short turn and is done. When the agent finishes, code runs the project's checks, a small model takes one look at the diff, and what either finds goes back to the same agent once. Then you get the result, with one button to bring it in. Nobody plans, supervises, reviews in rounds or reports in between, and there is no mode to switch on.

## Where the tokens and the complexity come from today

| Cause | Cost |
|---|---|
| Instructions and 27 tools are read again with **every model call** of the orchestrator | 13,100 tokens per call (measured), about a third of the instructions only for Ultra |
| The orchestrator gets a turn for every event: an agent finished, a stall, "is it on the right way?" after 10 minutes and then every 20, "all checked" | at least one call each, with its whole conversation |
| A reviewer explores the project from scratch, twice for "delicate" files or more than 20, again after every round, and again for the merged whole | 58,000 to 81,000 tokens per review of a 334-line change (measured) |
| Splitting: every part is an agent that starts from nothing, and then somebody has to merge | +95 % tokens for the same result (measured) |
| Up to 3 rounds and one last attempt with a fresh agent | another review each, and an agent that reads everything anew |

The complexity has one root: **Vicar acts without you, so it has to be sure what you would have said.** From that follow a state machine with six states per part and a second one per job, rounds that must survive restarts, a parser for "do not deploy" in two languages, a scope for event turns, a memory of merges that were kept back, and its own judgement of permission questions. The seven files that go have 3,744 lines, more than half of `src/orchestrator/`, and five test files with 3,082 more. Many of the latest commits repair the seams between these parts.

## What was tried

One small Node.js project and a task in four parts (durations, CSV, overdue loans, and a command line that uses all three), with 25 hidden tests. All agents: Claude Sonnet 5.6 in Claude Code 2.1.358, without user settings. Tokens are input, cache writes, cache reads and output added up; dollars are what the CLI reports at API prices.

**Who does the work?**

| Approach | Tokens | Cost | Working time | Hidden tests |
|---|---|---|---|---|
| **One agent**, two runs | 279,000 and 562,000 | $0.33 and $0.44 | 106 s, 141 s | 25/25, 25/25 |
| **Fan-out**: 3 agents in worktrees, a 4th merges and finishes | 819,000 | $0.58 | about 93 s | 25/25 |
| **Lead agent** that delegates to its own subagents | 873,000 | $0.66 | 80 s | 25/25 |

Splitting saved up to a minute and cost 50 to 70 % more money, with no gain in quality.

**Who finds mistakes?** Six defects were put into the finished code (a wrong boundary, a lost case, a reversed order and the like), and the test lines that caught them were taken out.

| Check | Tokens | Cost | Found | False alarms on the good version |
|---|---|---|---|---|
| Today's reviewer: its instructions, reads files, runs tests (Sonnet) | 75,000 and 58,000; good version 81,000 | $0.12 to 0.15 | 6/6, 6/6 | 0 |
| **One look** at task and diff, no tools (Sonnet) | 21,000 and 20,000; good version 21,000 | $0.055 to 0.061 | 6/6, 6/6 | 0 |
| **One look**, small model (Haiku 5.5) | 24,000; good version 33,000 | $0.005 to 0.010 | 6/6 | 1, far-fetched (the year 0) |

Before those test lines were taken out, the author's own tests caught all six defects (five tests failed). Running the project's checks costs no tokens, so it comes first.

**Is a short prompt enough?** Eight typical messages, answered as a dry run by today's prompt and tools and by a draft with 2,300 characters and 14 tools. The draft chose a fitting action for all eight: one thread for a wish with three steps, two for two projects, the right thread for a follow-up. Its prefix has 3,800 tokens instead of 13,100, and its answers had half as many (1,500 instead of 2,900).

**What this does not show.** These are one or two runs each, on one small project, with a precise task. All approaches passed every hidden test, so the test cannot rank them on quality. All six defects were visible in the diff; a look without tools can miss what a change breaks in code outside of it. Large projects were not measured.

## The approaches

| | A. Slimmer Ultra | B. Lead agent with subagents | C. Fan-out by default | D. One thread, facts, one look |
|---|---|---|---|---|
| Idea | Keep jobs, one reviewer, fewer rounds | The agent delegates, as on Anthropic's page | Vicar plans, splits and merges | The agent does it, code checks it |
| Tokens (one agent = 1) | 1, and a review of about 0.2 per round | 2.1 | 1.9, before any review | 1, and a look of about 0.07 |
| State in Vicar | Jobs, items, rounds | None, but works only with agents that can delegate | Plan, order, merges | A few fields on the task |
| Verdict | The same machine with fewer parts | An agent may do this inside its thread; Vicar does not ask for it | Only when wishes are independent | **Chosen** |

## The flow

```
you ─► orchestrator ─► thread in its own copy ─► checks ─► one look ─► ready ─► land ─► landed
        one turn          the agent works         code     small model    │      code
                               ▲                    │           │         └─ you, or what you
                               └──── what they found, once ─────┘            set for the project
```

1. **Hand over.** The orchestrator calls `work`: the wish in your sense, what must be true at the end, project or thread. One wish is one thread, also with several steps. Several threads only for wishes that have nothing to do with each other. No plan, no dependencies, no job.
2. **Work.** The thread is an ordinary one, in its own copy of the project. It can ask you, and you can write in it. To the task Vicar adds only: commit here, run the tests, do not push or deploy, begin the last answer with one sentence on the outcome.
3. **Gate.** When its turn ends and files changed, code does the following:
   - commit what is left over, and note commit and files as the state that was checked;
   - run the project's `check` commands that you allowed;
   - if they pass, one look at the diff.
4. **Back, once.** A failed check or the look's defects go to the same thread as one message: "Fix what is right, say what is wrong about the rest." The gate runs again after it. What is left then is shown to you. A new message of yours is a new instruction and gives the gate its one message back.
5. **Ready.** The card shows the agent's sentence, the changed files, the checks and what is still open. The sentence is spoken, and phones get it. This costs no orchestrator turn: it sees the results in its next snapshot, with what Vicar told you meanwhile, when you speak to it.
6. **Land.** *Merge*, *Push* or *Deploy*, each including the ones before, as a button or by saying so. Code does it, step by step, and stops at the first thing that is not plain.

The orchestrator only ever runs because you said something, or because something you planned for later is due. So no text of an agent can start a turn.

### States

| State | Means | Next |
|---|---|---|
| **working** | The agent works, or the gate does | ready, needs you |
| **needs you** | It asks, has a plan, was stopped, hit an error or a limit, or there are still findings after the one message | working, ready |
| **ready** | There is a result (without changed files that is the end) | landed, working |
| **landed** | Merged, pushed or deployed, as far as you wanted | |

The state is not stored but read from the thread and these fields of its entry in `data/tasks.json`, so it cannot disagree with reality after a restart:

```
gate:   { turn, at, head, tree, files, checks: [{ name, ok, flaky, tail }], look: 'clean' | 'skipped' | [defect], ask, problems, unchecked }
sent:   true once findings went back
found:  [text]   what the last look said, for the next one to judge
began:  how the project's folder looked before work in it began (only without a copy; null: could not be read)
land:   { to, step, merged, pushed, deployed, run, error | ask }
merges: [{ commit, head, since }]   what of the project's history was checked
```

`gate` is `null` while the check is due, and missing on tasks Vicar does not look after. `web/js/results.js` works out the state, for the server, the page and the notifications.

No supervisor and no minute tick. The gate begins when a turn ends. After a restart, the hosts already report what ended meanwhile, and a finished turn without a `gate` for its state gets one.

### Tools of the orchestrator

`work`, `look` (a thread or its changes), `answer`, `thread` (stop, settle, rename, delete), `land`, and as today `run_command`, `ask_user`, `automate`, `remember`, `recall`, `forget`, `write_note`, `usage_limits`, `list_tasks`. That is 14 instead of 27.

Its conversation starts afresh by itself when its cache is cold and it has more than 20,000 tokens, with the last six exchanges as text; the rest is in the snapshot, the memory and `recall`. The question "send it anyway?" goes away for the orchestrator. For agents it stays.

## Quality

What it rests on, cheapest first:

1. **One agent with the whole context.** Nothing is lost between a planner, workers and a merger.
2. **The project's checks**, run by code: 0 tokens. They are the only thing that may call work "checked". A failure is run once more; if that passes, the card says that the check is unreliable.
3. **One look**, about 28,000 tokens and $0.01. It is not the old review in small: no thread, no tools, no criteria with proofs, no verdict that blocks, no second reviewer, no waiting for a free one.
4. **You**, with the diff and comments on lines, as today.

Is the look worth it? It found six of six defects that passing tests had let through, for about 7 % of the tokens and 2 % of the cost of the work. The reviewer found the same six for about 2.5 times the tokens and 17 times the money. Fixing one missed defect later costs a new message, and usually more than ten looks.

- It uses the call that Souffleur uses (`think` in the host): Claude Code without tools or a saved session, with a JSON schema. The model is a setting, *Small* by default; *Off* is possible.
- It gets the task, your messages in the thread and the diff. Diffs over 200,000 characters and changes to texts only are skipped, and the card says so. Where Claude Code is not ready on that machine, Codex takes the look. When neither can, or at a usage limit, it is skipped: nothing waits for it.
- With another agent as author, the diff goes to your Claude or Codex account all the same. The setting says that.
- It sorts what it finds: against the task, wrong in ordinary use, rare input, there before, a matter of taste. Only the first two count, and code decides that, not the model. After findings went back, the next look gets them with the agent's answer and says which are settled; it does not start a new search for ever smaller things.
- `leaks.js` looks at the diff first. If it finds credentials, the diff is not sent, and the card names the file.

A *Look again* button does the same on demand, also in threads you started yourself, which the gate otherwise leaves alone. If you want a deep review, start a thread for it: that is a wish like any other.

## Landing

- **Merge** takes only the state the gate saw; if files changed since, the checks run again first. If the project moved on, its commits are merged into the copy and the checks run again. A conflict stops it, with *Let the agent solve it* as a button.
- **Push** uses `fleet/autopush.js` and `fleet/leaks.js` as they are: never by force, and never with private data in it.
- **Deploy** runs the project's `deploy` command once, in the host, noted before it begins. The card shows how it ended, and `health` if the project has one. Nothing is tried again. After a restart Vicar reads the outcome from the thread; if there is none, it says that it does not know.
- **By itself** only if you chose *Always for this project* in the menu of a card, which asks for the password. That is kept in Vicar's data, not in the repository, where an agent could change it. It holds only when checks ran and passed, none was unreliable, nothing is open from the look, and every commit that would go out belongs to this task. Otherwise the card asks and lists the commits. This one rule replaces the parser for your words and the memory of merges that were kept back.
- One landing per project at a time.

What you lose against Ultra: work goes live on its own only where you set that, and a service is not watched after a deployment beyond its one `health` check.

## Token budget

Tokens beyond the agent's own work, for a change of the measured size (334 lines) and 10,000 tokens of conversation. Per call the orchestrator reads its prefix and the conversation: 23,100 tokens today, 13,800 in the design.

| Request | Today | New | |
|---|---|---|---|
| One part, all well | 164,000 | 56,000 | −66 % |
| Delicate file (two reviewers) | 236,000 | 56,000 | −76 % |
| More than 10 minutes of work | 210,000 | 56,000 | −73 % |
| One round of defects | 236,000 | 84,000 | −64 % |
| An ordinary agent reports that it is done | 23,000 | 0 | −100 % |

With the work itself (421,000 on average), a request with one part goes from about 585,000 to 477,000, or **−18 %**: the agent's work is most of it, and no orchestrator makes that cheaper. A request cut into four parts goes from about 1,270,000 to 477,000, or **−62 %**.

**Basis.** Measured: both prefixes, the reviewer (72,000 on average), the look with the small model (28,000) and the work. Counted from the code, at the least possible: 4 orchestrator calls today (start the job, say so, finish it, say so), 2 more for the look after 10 minutes, 5 reviews for four parts; 2 calls in the design. Assumed: the length of the conversation. The fix itself after a round costs the same in both and is left out. Most of these tokens are cache reads, which cost less than others, so money falls by other percentages. Real use of an installation was not read for this.

**Limits that keep it small**, as tests: instructions and tools of the orchestrator together at most 13,000 characters (built: 12,819, the draft had 11,400, before 41,200); a finished agent causes no orchestrator turn; the gate makes at most one model call per turn and sends at most one message per instruction.

## Compared with T3 Code

Read on 30 December 2026: README and the user guide's pages on source control, permissions and subagents.

| | T3 Code | Vicar, new |
|---|---|---|
| Unit | Thread, optionally in a new worktree | The same |
| Parallel work | Several threads; delegation when you ask the agent for it | The same |
| Commit, push, PR | Buttons | The same, or said aloud |
| Review | Diff with comments on lines that go to the agent | The same, with checks and one look before it |
| Independent review, retries or deployment by itself | Not found in what was read | None; deployment only where you set it |
| Orchestrator | Not found as a part of its own | One turn that understands speech, picks project and thread, and remembers |

Vicar adds what fits its use by voice and phone, and otherwise stays with that model. T3's watching of pull requests, where a failed CI run wakes the agent, is a good later addition: a CI result would be one more check of the gate.

## Anthropic's page on multiagent orchestration

[The page](https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration) could be read in full. It describes Managed Agents, a beta of the API; Vicar drives the CLIs with your own accounts, so its ideas count here, not its interface.

| From the page | Here |
|---|---|
| Delegation suits "complex tasks" across many surfaces or of "multiple well-scoped tasks" | **Taken** as the limit: separate threads only for separate wishes |
| One level of delegation | **Taken**: the orchestrator starts threads, threads start none through Vicar |
| A subagent's thread is persistent and keeps its earlier turns | **Taken**: findings and follow-ups go to the same thread, never to a fresh agent |
| Context-isolated threads, results reported back | **Taken**, and shorter: one sentence reaches the orchestrator |
| An advisor: one agent does the work, another model reviews at key moments; if it fails, the work goes on | **Taken as the idea of the look**, but started by code, with the diff instead of the conversation, and with a small model |
| A budget, since every agent in a run uses tokens | **Taken** as fixed limits instead of a sum of money |
| Agents share one file system | **Rejected**: every thread has its own worktree |
| Dynamic workflows: the agent writes a program that runs many agents | **Rejected** for Vicar: this is for work with many pieces. An agent that can do it may do it inside its thread |
| Its example for a run: a second agent reviews everything, and "anything that fails the review gets redone and reviewed again" | **Rejected**: that is Ultra's loop. One look found the same defects here for a fraction of the tokens, and they go back once |
| Specialists with their own prompts (reviewer, test writer) | **Rejected**: more handovers. The [article the page links to](https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them) reports 3 to 10 times the tokens for multi-agent systems, and that agents split by role spent more on coordination than on the work |

## What is removed

| Goes | Lines | What stays of it |
|---|---|---|
| `supervisor.js` | 1,440 | Nothing |
| `deploy.js` | 744 | Running one command and reading its outcome, new in `land.js` |
| `verify.js` | 462 | `snapshot`, `sameStamp` and running a check, moved to `fleet/changes.js` and the gate |
| `jobs.js` | 368 | Reading the old file once, for the update |
| `scope.js`, `words.js` | 520 | Nothing |
| `approvals.js` | 210 | `routineGit` for `run_command` |

- **Tools:** `job`, `verify_job`, `finish_job`, `wait_for_thread`, `card`, `list_threads`, `check_threads`; `start_thread`, `send_message` and `implement_plan` become `work` and `answer`; `read_thread` and `thread_changes` become `look`; `interrupt_thread`, `settle_thread`, `rename_thread`, `delete_thread` and `delete_finished` become `thread`. `automate` names the new tools.
- **Policy:** all rules for event turns, jobs and "Ultra is on".
- **Interface:** the Ultra switch, `views/jobs.js`, *hands off*, *Stop everything* for jobs, the choice of who reports, the routes `/api/ultra/*`, `/api/jobs/*` and `/api/threads/:id/ultra`, and their texts in `de.js`.
- **Tests:** `ultra`, `verify`, `scope`, `deploy` and `jobs-closed`, together with what they test. Cases about parts that stay (snapshots, private data, pushing, git commands) move along first and are not dropped.
- **Docs:** the parts about Ultra in the README, `architecture.md`, `security.md` and `CLAUDE.md`.

**Stays:** hosts, threads, worktrees, voice, memory, Souffleur, plans and schedules, `autopush.js`, `leaks.js`. `tidy.js` stays without its rules about jobs: `thread` with `delete` asks it, and the snapshot shows its reasons. Deleting after some hours no longer depends on a mode.

**Comes:** `gate.js` and `land.js`, new instructions and tools. The aim was under 700 lines; the numbers are [below](#what-became-different-when-it-was-built).

## Update of an installation

At its first start the new version reads `data/jobs.json` once. It writes the result to `tasks.json` and then renames the file to `jobs.old.json`; if it is cut off before that, it does the same again without making anything twice. **No thread, copy, branch or commit is deleted, no agent is stopped, and nothing is merged, pushed or deployed by the update.**

| In the old system | Becomes |
|---|---|
| Part not started | One message in the conversation with project and full task, to send if you still want it |
| Part at work | An ordinary task; the agent notices nothing, and the gate runs at the end |
| Being checked, or waiting for a reviewer | The gate runs; reviewer threads, which are Vicar's own, are deleted |
| Checked, not merged | **ready**, if the files are still as they were checked, else the gate runs |
| Given up with defects | **needs you**, with the findings; nothing starts by itself |
| Several parts of one job | One task each; merging the second one takes in the first |
| Open question about merge, push or deploy | **ready** with the buttons. Never taken for a yes |
| Question of an agent | Stays in its thread as it is |
| Merged but kept back | One message per project. *Push* and *Deploy* list all commits that would go out, so none goes along unnoticed |
| Deployment at work, also the one that brings this update | Read from the thread: ended well, failed, or not known. Never started again |
| "Do not deploy" said for later | Dropped, since nothing is deployed by itself any more |
| Planned without asking you under Ultra | Taken off and listed in the message. Your own plans stay, with their tools under the new names |
| A deployment you once answered for a project | Kept as its command. *Always for this project* starts off, for everybody |

Settings: `orchestrator.ultra` and `notifications.report` are dropped. `tidyHours` is kept where Ultra was on and set to *never* where it was off, so that no installation begins to delete sessions with the update. An answer from an old notification on a phone gets "no longer open", as today. The new orchestrator itself needs nothing new from the host. Its version 0.5.7 brings what the [trial with real agents](#tried-with-real-agents) found, and that a question about a plan leaves it open. To go back to the old version, rename `jobs.old.json` to `jobs.json`.

## What became different when it was built

| Design | Built | Why |
|---|---|---|
| Only Claude Code takes the look | Codex where Claude Code is not ready | An installation with Codex alone would have none |
| Every `work` in a copy | In the folder itself without git or before the first commit, with `reads_only`, or with `here` when you say so | There is nothing to copy, or nothing is to change. If files changed there after all, the card says that nothing was checked |
| Checks you did not allow yet were not mentioned | They hold nothing up; the card offers to allow them, or to never ask again | Else the first result of every project would wait |
| Whatever the look finds counts | Only what is against the task or wrong in ordinary use | See the trial below |
| The gate runs after every turn | After a turn that changed no file the earlier findings stand, without checks or a look | A question to the agent would cost a look |
| *Always for this project* as a box on the card | In the card's menu, with the password | It is the one setting that lets Vicar act without you, and should not be hit by accident |
| Old merges that were kept back: one message | Also `merges` on each task | A push has to know which commits were checked |
| Permission questions | Always go to you | The list of harmless commands was a safeguard of its own to maintain; *Auto* is the agent's own |
| Reports on agents you started yourself were left open | A plain notice, spoken unless you switch it off | It costs no model call |

**Size.** Lines of JavaScript:

| | Before | After |
|---|---|---|
| `src/orchestrator/` | 7,402 | 3,979 |
| Tests | 13,197 | 10,901 |
| New files: `gate.js`, `land.js`, `report.js` | | 615 |
| New file `takeover.js`, only for the update | | 113 |
| Stored states of a piece of work | 6 per part, 8 per job, 8 per deployment | none; 4 are worked out |
| Tools | 27 | 14 |
| Instructions and tools | 41,200 characters | 12,819 characters |

## Tried with real agents

30 and 31 December 2026, in a throwaway project of a few small files with 9 to 25 tests, on a test instance. Orchestrator and agents were Claude Haiku 5.5, before that a few turns with Antigravity until its quota ran out. Plans were written by Sonnet, which Claude Code chose by itself. The figures were counted from the usage records and results of these runs, but there are few of them: they show what goes wrong, not how often.

**What went wrong, and is fixed**

| Seen | Now |
|---|---|
| Antigravity reports a used up quota as an ordinary answer. The result was *ready*, and the orchestrator's own turn *done* | An error with the reason and the reset time, so *needs you* |
| The look found something in both good results it saw, and after the fix it found new, smaller things: both ended in *needs you* | It sorts what it finds (above). Five looked-at results after that, no false alarm |
| Asked for a commit with a failing test, the orchestrator worked in the folder itself, where nothing is checked: *ready*, on the main branch, twice | `reads_only` for questions, `here` only when you say so. The same wish then ran in a copy, went back once and ended in *needs you* |
| "Go ahead" to a plan went out as new work | Held back, with a hint to use `answer` |
| An answer to an agent's question failed because the id was missing | The only open question is meant |

**The look on cases with known defects** (Haiku; false alarms per run on good versions, defects found per run on bad ones)

| | False alarms | Found | Tokens per look |
|---|---|---|---|
| Before | 4 of 6 | 7 of 7 | 4,500 |
| Only told to be stricter | 5 of 24 | 14 of 14 | 7,100 |
| Sorted by kind, text instead of JSON, 60 lines around a change | 0 of 18 | 14 of 14 | 7,000 |
| The second look, before | 5 of 6 | 4 of 4 | |
| The second look, sorted, with the earlier findings | 0 of 9 | 6 of 6 | 11,400 |
| Cases the instructions were not written on: before | 2 of 6 | 6 of 6 | 3,500 |
| The same cases, sorted by kind | 1 of 12 | 12 of 12 | 4,000 |

The cases are small and were made up for this. The last two rows count most, since the instructions were written while looking at the others.

**Tokens** (with cache reads, which are most of them)

| | |
|---|---|
| Orchestrator, one wish | 17,000 to 22,000 while its conversation is short |
| Orchestrator, 24 turns with everything tried | 39,500 on average, 163,000 at most |
| Agent, a report over two files with one correction | 499,000 |
| Agent, small changes and questions | 68,000 to 299,000 |
| Look, 9 of them | 13,300 on average, $0.003 |
| Checks | 0 |

For the report that is about 4 % for the orchestrator, 5 % for two looks and 91 % for the agent (calculated; the orchestrator's part from its usual turn). The estimate above had two calls with 13,800 tokens each and a look with 28,000 for a larger change.

**Not tried with real agents:** push, deploy, Codex and OpenCode, and large projects. The limit case ran with Antigravity itself; for the other agents only the tests cover it.

**To watch:** how often the look is wrong on real work. If more than one finding in four is turned down by the agents, the look becomes a button only. Also whether a first sentence written by the agent is good enough to be spoken; if not, the small model can write it with the look.
