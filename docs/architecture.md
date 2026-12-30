# Architecture

```
 Browser (web/)                         Vicar (src/)                                Every server with agents (host/)
 ─────────────────                      ──────────────────────────                  ────────────────────────────────
 Threads, chat   ◄── JSON API ───────►  app.js  (routes, auth, wiring)
 Voice dock      ◄── WebSocket /ws ──►  hub.js  (events, items, audio)
   mic 16 kHz ──────────────────────►   voice/pipeline.js ─► voice/kroko.js ─► kroko-worker, parakeet-worker (sherpa-onnx)
   speaker 24 kHz ◄─────────────────    voice/tts.js (Kokoro for English; voice/pocket.js or voice/supertonic.js for German)
                                        fleet/fleet.js ─ machine.js ─ host-client.js ─► host.sock ─ server.js ─ host.js
                                                         transports.js: local │ ssh2 │ ssh -L          │
                                        orchestrator/ ── brain.js (a thread like any other)            thread.js ─ store.js
                                          toolset.js ◄──────────── MCP (host/src/mcp.js) ◄─────        agents/claude.js      Agent SDK
                                          tools.js ◄ policy.js                                                codex.js       codex app-server
                                        memory/ (memory, gate, reflect)                                       antigravity.js agy acp
                                        souffleur/ (rules, engine, store) ─► host: think                      opencode.js    opencode serve
                                        vault.js, auth.js, crypto.js
 Phone app (app/)                       phone.js (pairing, routes) ─ devices.js ─ notify.js
   web view ─► proxy on 127.0.0.1 ──►   the same JSON API and /ws, with the phone's token
   NotifyService ◄── /api/notify/stream (server-sent events, notifications only)
```

There are two programs. **Vicar** is the one web server you open. The **Vicar host** (`host/`) runs on every server whose agents you want to use: it starts the agents, keeps their threads on disk and answers Vicar on a unix socket. Agents belong to the host, so they go on working while Vicar restarts or is away.

## The host

`host/` is a Node.js package of its own, without anything from `src/`.

- **Where it runs:** on Vicar's own server Vicar starts it when it is not there yet (`vicar host install` makes it a service). On others, *Settings → Machines → Install* copies it over Vicar's SSH connection (`fleet/install.js`): a Node.js of its own if the server has none that is new enough (checked against its SHA-256), its packages, and a systemd service. A new version is unpacked next to the old one, which comes back if the new one does not start.
- **How Vicar talks to it:** newline-delimited JSON over `~/.local/state/vicar-host/host.sock` (mode 0600), requests and events on one lasting connection (`host/src/server.js`, `fleet/host-client.js`). From another server the socket is reached with OpenSSH stream-local forwarding: the host never listens on the network.
- **Threads on disk:** `threads/<id>/thread.json` is what the list shows, `items.jsonl` the conversation. A changed item is appended again; the last line of an id counts. A thread is read when somebody looks at it and dropped from memory when nobody does.
- **Subagents in the background:** a turn that ends while they work is an interim one (`more`). The task stays open and goes on in the turn the agent starts when they are done.
- **What else runs on:** `background` in a thread's summary says whether ending the agent's process would end more than a process at rest: a command or subagent in the background, or the turn in which the agent takes up one that just ended (up to a minute). Ultra asks before it deletes such a thread.
- **While Vicar is away** agents work on. When it is connected again, it closes and reports the tasks that ended meanwhile, and the unread threads without a task (the ten newest). `data/heard.json` holds up to when it heard of ends, per machine and by that machine's clock, so this also works over a restart of Vicar. What comes while the orchestrator's own agent cannot run is shown as a notice and told to it with its next turn.
- **After a restart of the host:** the agent's own session id is in `thread.json`, so the agent picks up its conversation. A turn that was cut short is told to go on, at most twice.

### Agents

Every agent is spoken to through the interface its maker built for programs, never through its terminal:

| Agent | Interface | File |
|---|---|---|
| Claude Code | Claude Agent SDK, driving the installed `claude` | `agents/claude.js` |
| Codex | `codex app-server` (JSON-RPC over stdio) | `agents/codex.js` |
| Antigravity CLI | `agy acp` (Agent Client Protocol over stdio) | `agents/antigravity.js` |
| OpenCode | `opencode serve` on `127.0.0.1` with a random password | `agents/opencode.js` |

They are signed in with your own accounts, as in the terminal; no API key passes through Vicar. A driver translates what its agent reports into the same items for all (`host/src/thread.js`):

`user`, `text`, `thinking`, `tool` (command, edit, read, search, …), `ask` (approval or question), `plan`, `todos`, `subagent` (its own steps carry it as `parent`), `changes`, `compaction`, `notice`, `turn` (its end).

**A new agent** is one file with its facts (`id`, `label`, `modes`, `signedIn`, `models`, optionally `limits`, `past`, `commands`) and a `Driver` with `send`, `steer`, `interrupt`, `configure`, `close`, entered in `agents/index.js`.

### Commands

`commands.list` says what `/` offers, in one shape for all agents (`host/src/commands.js`): `name`, `note`, `hint`, `aliases`. While an agent runs, its driver reports the list; before that `def.commands(cwd)` asks for it without a model call and without the folder's hooks, MCP servers or plugins, kept for a minute.

| Agent | List | How a command runs |
|---|---|---|
| Claude Code | `supportedCommands()`, `commands_changed` | as the text of a message |
| Codex | `skills/list`, and a fixed list | `/compact`, `/review` and `/goal` are calls of their own, `/init` is a prompt, a skill goes along as an input item |
| Antigravity | `available_commands_update`, only in a conversation: kept per folder in `commands.json`, before that a fixed list | as the text of a message |
| OpenCode | `GET /command`, and `/compact` | `POST /session/:id/command`, `…/summarize` |

`/model`, `/effort`, `/plan`, `/rename` and `/clear` are about the thread, so the host carries them out itself (`runOwn`) and the settings on the page stay true. If an agent has a command of that name, that one counts; only Claude Code's built-in `/model`, `/effort` and `/rename` are replaced. A command never goes into a running turn, where it would be mere text. The orchestrator's messages are left as they are.

### How much an agent may do

| Mode | Claude Code | Codex | Antigravity | OpenCode |
|---|---|---|---|---|
| **Supervised** (`ask`) | `default` | read-only sandbox, asks for the rest | `default` | asks for commands and edits |
| **Accept edits** (`edits`) | `acceptEdits` | writes in the project, asks beyond | `accept-edits` | edits run, commands ask |
| **Auto** (`auto`, the default) | `auto` (its own check; `default` for models without it) | as before, its reviewer decides | `auto` | not offered, runs as *Supervised* |
| **Full access** (`full`) | `bypassPermissions` (not as root) | no sandbox, never asks | `--dangerously-skip-permissions` | everything |

*Plan first* is separate from the mode: the agent reads and proposes a plan as a card. *Implement* carries it out in the same thread, *Implement in a new thread* starts one with nothing but the plan. A plan can be carried out once. Until you carry it out or answer it, the thread's summary names it as `proposed` and the end of its turn carries it, whether the thread plans first or the agent made it unasked: the orchestrator tells you and has it in its snapshot.

Antigravity runs with a settings folder of its own (`--cli_dir_name vicar`), since rules you allowed in its terminal would otherwise let it skip questions here.

### Turns, queue and changes

- **While an agent works**, a message either waits in the queue (sent when the turn is done) or goes in at once (*steer*). After a stop or an error the queue waits until you say so.
- **At a usage limit** the thread notes when it resets. With *After a usage limit resets* it goes on by itself then.
- **Changed files:** before and after a turn the host writes the project's files as git trees, with an index of its own (`git.js`), and shows the difference. Nothing of your staging area, branch or history is touched.
- **What was used** is one line per turn and model in `usage.jsonl`; the Usage page sums it up. Costs are what the tokens would cost at API prices: from the agent where it says so, otherwise not shown.

### Earlier conversations

*New thread → Continue an earlier conversation* lists what you talked about with Claude Code or Codex outside of Vicar (`past.list`). `thread.adopt` reads one and turns it into items with the same code that handles live messages (`past.js`: a `Recording` in the place of the thread); after that the thread goes on in the agent's own session.

## The fleet

`fleet/machine.js` keeps one connection per server and mirrors its threads. On failure it reconnects with backoff; host key problems wait longer and are shown. `Fleet` merges the machines, gives every thread the id `<machineId>/<threadId>`, resolves loose references ("api", "build/claude") and emits throttled change events.

**Machines whose agents run here** (`fleet/remotes.js`) have neither a host nor an agent: the thread belongs to the local host and carries `via`. Its agent is started through `src/remote/enter.sh`, which builds a file system view with the project's path in it and puts `shell.sh` in the place of bash: `bash -c …`, which is how agents run commands, goes to the other machine over one shared SSH connection. Files go through `files.js`, an MCP server with read, write and edit; the agent's own file tools are switched off. Claude Code and Codex can do this. Claude runs *Supervised* there (or with full access): its own check for *Auto* turns down plain commands when its file tools are off.

## The web UI

Plain ES modules without a build step. `store.js` holds the state, `find.js` sorts the sidebar: what asks you, the active threads by server and project, and those put aside (`settled` in `thread.json`), `blocks.js` puts a thread's items into the order and groups the chat shows (steps of a finished turn fold into "Worked for …"), `views/items.js` draws them and changes only what changed. An open thread is watched over the WebSocket (`thread.watch`), text arrives as it is written. `git-diff.js` and `views/changes.js` show a folder's changes; comments on lines (`review.js`) live in the browser tab until they are sent as one message. `commands.js` asks for and ranks what `/` offers (`GET /api/threads/:id/commands`, `GET /api/commands` before there is a thread). `mention.js` finds what `@` offers in a message box: files from `GET /api/files` (`fleet/files.js`, what git knows and does not ignore) and threads, whose conversation is attached as Markdown.

## Orchestrator

The orchestrator is a thread like any other, on the machine chosen in the settings, with Vicar's tools: no shell, no file changes, no MCP servers of yours; it can only open files, for what you attach. The tools (`orchestrator/toolset.js`) reach its agent over MCP: the agent starts `host/src/mcp.js`, which passes calls through the host to Vicar.

`Orchestrator` serializes messages: what you say, and events such as "an agent finished your task", go into one queue. For each one it

1. builds a compact message: the memory block (only if changed; titles, and safeguards in full, see [memory](memory.md#titles-first-details-on-demand)), a snapshot of machines and threads (whole at first and every 30 turns, in between only changed lines), and your words;
2. sends it into the thread and waits for the turn to end;
3. runs the tools the agent calls. `policy.js` decides whether one runs, asks you first or is refused;
4. shows what the agent writes, speaks its headline, and notes the turn in the memory journal.

Its standing instructions are its system prompt (`prompt.js`). A changed version of them takes effect with the next start of its agent; the conversation stays.

**Headline and details.** The first line of an answer is its headline, the details follow after an empty line. Only the headline is spoken and shown in notifications (`web/js/headline.js`). The details are in the orchestrator's tab. A turn speaks its headline once details follow it, or at its end; a remark between tool calls is not spoken (`HeadlineStream` in `voice/speech.js`). An agent's request for permission is announced in fixed words (`spokenAsk` in `fleet/asks.js`) instead of the orchestrator's headline, and a confirmation by its title. A question from `ask_user` is spoken with its choices if both are short.

**The limit is in the code.** Whatever is to be spoken, by Vicar's own voice or the browser's, goes through `VoicePipeline.speak`, which takes one line of at most 140 characters of it (`spokenLine`).

**Questions back.** `ask_user` takes the place of an answer when a task is really unclear and a wrong guess would cost you: one question open at a time and one per turn, none in the turn that answers one. The question shows as a card with its answers, is spoken, and goes to the phones with up to three buttons. Your next message, whatever it is, goes to the agent together with the question; *Stop* drops it.

**Reports.** *Settings → Notifications → Who tells you*: every agent (the default), only tasks it handed out, or short notices without a model. An event carries the task and the agent's last reply (at most 4000 characters), so the orchestrator reports without reading the thread. Events that arrive while it is busy go into one turn; those that no longer matter by then are dropped. If its agent cannot run or is at its limit, plain notices take over.

**The short version** on a finished task's card comes from the orchestrator with its report (`card`), so it costs no call of its own. Without one, `web/js/brief.js` takes the answer's start and up to three of its points.

**Cold cache.** Hosts report until when the provider keeps a thread's conversation in its prompt cache. Before a message goes to an orchestrator whose cache is cold and whose conversation is long, Vicar asks: a new conversation, send it anyway, or not at all. The orchestrator in turn does not give work to a resting thread with a cold cache without asking you.

### Ultra

*To be replaced: see the [design of a new orchestrator](orchestrator-design.md).*

With `orchestrator.ultra` on, a request becomes a job that Vicar carries through to a checked result. The orchestrator's agent plans, answers and judges; what happens when is decided by code:

- `orchestrator/jobs.js` keeps the jobs (`data/jobs.json`): goal, criteria, items, evidence, and the decisions that wait for you ("needs"), which never expire.
- `orchestrator/supervisor.js` compares every minute, and whenever something happens, what the jobs say with what the threads really do. Events only make it look sooner, so a restart, a usage limit or switching Ultra off loses nothing. It starts up to three agents side by side, each in its own copy, and none on an account above 90 % of its limit. It wakes the orchestrator when an agent takes no new step for 5 minutes (15 while a command runs) or fails with the same step three times, and after 10 minutes of work, then every 20, to look whether it is on the right way. An agent that stays stuck is replaced once before you are asked.
- `orchestrator/verify.js` checks finished work: the real changes from git, the project's checks, then a reviewer (`role: reviewer`, preferably another agent than the author) that can only read, search and run those checks and has to prove every criterion. Only texts changed: no checks and no reviewer. Sensitive files or more than 20: two reviewers. The result counts for one commit and one state of the files; any later change makes it void.
- Defects go back to the agent. The same defect twice, or a cold cache: a fresh thread takes over in the same copy. After three rounds a fresh agent gets the list of defects for one last attempt with a different approach. What is still wrong then rests (`gave_up`): nothing of the job is merged, you are told once what is open, and nobody asks. The rounds are kept with the item in `jobs.json`, so neither a restart nor the orchestrator can add more (a round is noted in `handing` before the message goes out, and after a restart in between the host is asked whether it arrived); only you can have it go on (new rounds) or accept it, on its card or by saying so. The rounds also hold for your own threads: one that a fresh agent took over from is not taken up as new work until you write there again. That holds, too, once the job is stopped, off the list or pushed out by newer ones: `closed` in `jobs.json` keeps for each thread until when a job dealt with it, and after a stop a message the orchestrator sends of its own accord does not count. A message of yours in its thread gets its answer checked, without new rounds.
- Nobody free to review, because Claude Code and Codex are at 90 % of a usage limit, a reviewer ran into one, or none is installed and signed in: the item waits (`awaits`) and is checked by itself after the reset or the sign-in. That is no round, no question, and takes none of the three places for agents. Its card lets you go on without a review; Vicar never does that by itself. You are asked only when a review fails twice for another reason.
- A check that fails is run once more. Passes it then, it is flaky: you are told, and the work does not go back for it.
- Several results are merged into one copy and checked again as a whole. When the project moved on, its new commits are merged into the copy first, so the merge into the project (`worktrees.merge`) never meets a conflict.
- What passed is merged and pushed without a question. `fleet/autopush.js` finds out what a push would take along and set off, `fleet/leaks.js` searches the commits for private data; `mayMerge`, `beforePush` and `push` in the supervisor decide.
- `orchestrator/words.js` reads what you say about merging, pushing and deploying. For a deployment there are three outcomes: a "no" holds it, a clear go-ahead or silence lets it go, everything else leads to a question, also a "no" near a word for what is live (`barsLive`). What is no clear go-ahead is kept as `unclear` with each open job, or for the next one, and quoted in that question; when it turns out to be your answer to how the project is deployed, it is dropped again (`understood` in the supervisor).
- `orchestrator/deploy.js` brings it live after that. The way is what the project had before the job (`waysOf`), or what you answered once (`rememberDeploy` in `fleet/actions.js`, kept in `data/actions.json`). How to see that the service runs is kept for the way you said it about (`healthOf`): the pipeline of a push, or that command with what is behind it. The command runs in the host, as a step of the job's thread, and every step is noted in `jobs.json` first. So when Vicar deploys itself and is restarted, it finds the deployment at the next start, does not begin it again (it knows the command by the runs that were in the thread before, not by the clock of the other machine), checks the service and reports. If the update restarts the host as well, the command is cut off: then you are told whether the service answers, and that it is not certain which version runs. If Vicar does not come up again, nobody can report that. Switching Ultra off lets a deployment that began end and be reported; stopping the job stops the command. While it runs, no other job is merged into that folder. The time before is covered as well: from its last look at the project's folder to the end of the merge, or to the noted start of the deployment, the folder belongs to one job (`claim`), and others go on after it. Each state has a time limit that also holds when looking fails (`go`), so that this ends; a command that was handed over without an answer and left no trace is never started again by itself. `readPlace` keeps "not there" and "could not be read" apart, and only the first may count as nothing. A merged job takes no more items: a fix is a new job, and *Deploy again* on the old one then deploys the newer checked state. Merges that were kept back stay known in `jobs.json` (`keptBack` in `jobs.js`; `back` once the job is gone), since the next merge lies on top of them. When a push sets off a pipeline and the project names a command as well, the job goes on to the command after the pipeline. For a pipeline Vicar follows the runs of that commit through `gh`; elsewhere it says that it cannot see the outcome. The ways into a deployment are the command after a merge, the push that sets off a pipeline (also one of yours that took the merge along), the command after such a pipeline, and your answer to a question (*Deploy again*, *Deploy it all the same*, *Look again*): all of them pass `decide` or `byPush`. After a restart a deployment is only looked at.
- `orchestrator/tidy.js` deletes finished sessions after a while, and decides which ones the orchestrator may delete without a question (`disposable`). It asks git in the session's folder every time (`kept`) and takes everything but a plain "clean and merged" for a no. The same rules sort all sessions, settled ones included, into finished, needing something, kept and at work, each with its reason, an open question in the agent's words (`review`, the tool `check_threads`), and are asked once more for each one `delete_finished` is given (`remains`). A thread that was stopped counts as finished when a job had another agent do its part (`done` in `closed`, `jobs.js`) and nothing came in it since. That says nothing about its questions: those are read from the conversation alone (`said`), turn by turn, whatever state the thread is in.
- `orchestrator/scope.js` keeps where you had work given out (`asked` in `data/jobs.json`) and decides what the orchestrator may do there in a turn that an event or a planned wake started. The projects of a turn are fixed when it begins (`begin`). A plan remembers whose words it is (`from`), so a wake opens no more than the turn it was made in; one made in a turn about a job also remembers the job, and only that one is open to it. `retry` in a need marks the option that only tries again, which the orchestrator may choose, too; never one that would begin the rounds anew. `rests` and `stopped` keep it from having another agent take up what was given up.
- Milestones (`progress`) are lines in the conversation, the important ones also spoken.
- `orchestrator/approvals.js` says which permissions Vicar may give by itself.
- Threads you started are looked at, too, once their turn is over, you have not written there for ten minutes and they are not open anywhere.

The instructions always contain the section about Ultra; a line in the message says whether it is on. So the switch works at once and leaves the prompt cache warm. Turns about a job are quiet: they are in the conversation, but not spoken and not sent to a phone.

Not checked by a reviewer: work on machines whose agents run here (`remote/`), since those have no host of their own.

## Souffleur

`src/souffleur/` improves prompts: those you write in the workshop and, if `souffleur.orchestrator` is on, the tasks the orchestrator sends to Claude threads. Both use the same path:

1. `rules.js` picks the rules that can apply from `rules.json` (every section of Anthropic's guide [Prompting Claude Opus 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6), plus a few from the [general best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) and the [Claude Code docs](https://code.claude.com/docs/en/best-practices); `basis` says which, `when` and `skip` when it applies), and adds the matching notes and approved learned rules.
2. `engine.js` has the host run `claude -p` once (`think`), without tools, MCP servers, settings files or a saved session, with a JSON schema for the answer. The text goes in over stdin, never on a command line. It runs where the orchestrator runs, because Claude Code is signed in there.
3. `rules.js` checks the result and puts the parts together: notes in `<context>`, the prompt in `<task>`, the guide's own paragraphs for the rules that apply, word for word, in `<instructions>`. With neither notes nor paragraphs the prompt stays without tags, and a system prompt gets no `<task>`.

**Claude Code or your own application.** The guide writes its paragraphs for system prompts of applications that call the API and says that Claude Code does not need them. So research, progress, slow commands, check-ins and bulleted lists are out for tasks, and in the workshop they only apply to a system prompt (`targets`). With the purpose on *Automatic* the model decides what the prompt is for, and `ruleReport` drops rules for other kinds whatever the model said. The check-in paragraph stays out as well when the agent has approvals or hard limits to respect or shares files with others: Anthropic measured that it weakens exactly that.

**Revisions.** `takeOut` removes the guide's paragraphs from a saved prompt before the model sees it, and `assemble` puts back those that still apply. That way older prompts lose what no longer fits. If the instruction turns out to be a question, the answer comes back as `reply` and no version is made; an answer that has lost nearly the whole prompt is refused.

**Tasks.** `send_message` and `start_thread` (`tools.js`) ask `covers(agent)`; with the switch off or another agent the original code path runs. `classify` lets commands and short nudges through without a model call. For a task that is good as it is the model returns `keep` instead of the text, and the original wording goes out (mode `kept`, or `enhanced` if notes went with it). An improved task is only used if every path, URL, number, quote and code snippet of the original is still there and no path was made up. Otherwise, and on a timeout (`souffleur.timeoutSeconds`, 25), an error or a usage limit, the original goes out; the switch, a notice and the log show why. After three failures in a row it pauses for five minutes. Messages to one thread keep their order. The task list keeps the orchestrator's own words.

Not touched: what you type into a thread, answers to questions, and the orchestrator's own instructions. The feather in a thread's message box improves what you typed there, when you press it.

**Questions.** In the workshop the answer can carry up to three `questions` with suggested answers. The prompt is usable without them; `POST /enhance` with `answers` makes the next revision, and questions asked before are passed along (`asked`) so they do not come back. For a task the model may return one `question` instead: `prepare` gives mode `question`, nothing is sent, and the result tells the orchestrator to ask you and send the task again. After that, the next task for the same folder goes out without another question (for 15 minutes at most), so this cannot loop.

**Learning.** Edits, corrections, follow-up instructions and rating comments are kept as feedback. After two new ones and a minute of quiet (or on request) one call looks for a preference about how prompts are written (not about what a project should contain) that shows at least twice, and proposes a rule. It is used only after you approve it; every change is in a ledger and can be undone.

## Titles, limits, unread

- **Titles:** a thread starts with the first words of its first message. Then `agents/index.js` asks Claude Code's smallest model for two to five words (Codex, where Claude Code is not signed in). A title you or the orchestrator gave stays.
- **Usage limits** come from the agents' own interfaces (all but OpenCode, which has none of its own), per account and server. The orchestrator's snapshot lists what is above half. The host keeps the last good reading after a failure. Vicar reads them when a server comes online, every five minutes while a page is open, when the Usage page opens (at most every five minutes) and with its refresh button. `web/js/limits.js` puts the accounts of an agent together: the same address on several servers is one account, and plans of known size count by their size.
- **Unread:** a turn that ended is unread until a browser shows the thread in a visible tab. The host keeps it, so it holds for all your devices.

## Tasks and history

When the orchestrator gives out work, a task is recorded (`data/tasks.json`). The list keeps the recent ones, shortened. `orchestrator/history.js` keeps every task with its whole text and answer, and the conversation, in one file per month (`data/history/`) for the History view and `list_tasks`. The chart there gets its sums per day from `GET /api/history/days`; `web/js/outcomes.js` says what counts as done, stopped or failed. Text that looks like credentials is left out.

## Changes, copies, overlaps

- `fleet/changes.js` reads a folder's changes and hands out a hash of what it read (`seen`). Commit and discard send it back, and nothing happens if the folder looks different by then. Discarding goes through `git stash push`. The orchestrator can read changes, but has no tool to commit or discard.
- `fleet/publish.js` reads the whole branch (against the branch the copy was made from, else the remote's default branch), pushes it and opens a pull request: with `gh` where that is signed in, otherwise as the address of the provider's compare page. It pushes exactly the commit you saw, to the branch of the same name, never with force; a push git refuses changes nothing. Only the web UI can do it, the orchestrator has no tool for it.
- `fleet/actions.js` reads the project's commands from `.vicar.json` and keeps which of them you allowed (`data/actions.json`: SHA-256 per machine and project, so a changed command asks again). They run on the host (`host/src/run.js`) as steps of the thread, with their output and a stop button. The setup of a new copy goes along with `thread.create`; the host runs it before the agent starts (at most 15 minutes) and adds a failure to the agent's first message. Without your OK the copy starts without it and says so.
- `fleet/worktrees.js` gives a thread its own git worktree (`<project>-worktrees/<name>`, branch `vicar/<name>`) and takes it away when the thread is deleted. It never forces: one with uncommitted changes, commits on no branch or ignored files that exist nowhere else stays (`look`). Every ten minutes `clean` looks for copies nobody needs: one without a thread goes, and one whose work is merged goes after an hour of rest, when no process works in it. The next message to its thread makes it again (`restore`). Branches stay until they are merged. Worktrees Vicar did not make are never touched.
- `fleet/projects.js` says which project a folder belongs to: the main checkout for a worktree, a submodule or a folder inside, and outside git the nearest folder above with a project file. The server adds it as `project` to threads, usage, history, schedules and earlier conversations, and the UI groups by it (`projectOf` in `store.js`).
- `fleet/overlap.js` finds agents working in the same checkout. A worktree is a checkout of its own.

## Automations

Two kinds, on one page:

- **At a set time** (`schedules.js`): a task in a new thread, at most once a day, never while its last run is still busy.
- **Once something happens** (`orchestrator/plans.js`): one of the orchestrator's tools with conditions. Every 15 seconds Vicar looks whether all of them hold: a time, again and again, a machine online or offline (gone for a minute), any other address that answers, an agent that is done, another automation that ran. Waiting makes no model calls. What needs your OK is asked when it is planned. One leaves `data/plans.json` before it runs, so a restart never repeats it; one with only a time that is over an hour late does not run. Conditions are waited for 14 days unless told otherwise. Repeating ones run at most every 15 minutes, not while their last run still works and not close to the usage limit; three failures in a row end them.

## Attachments

Files you attach to a prompt (a screenshot, a log, a spec) reach an agent as a file on its machine whose path is in the prompt (`src/attachments.js`); that works the same for every agent.

- **Adding them:** the paperclip next to a composer, dropping files on the conversation, or pasting a screenshot. Each file uploads at once (`POST /api/attachments?name=…`, the body is the file, at most 25 MB and 10 per message) and Vicar keeps it for a week in `data/attachments/<id>/`. Only pictures (PNG, JPEG, GIF, WebP) are ever served back inline, for the previews; anything else only as a download.
- **To an agent:** with the prompt, Vicar copies the files into the agent's working folder, under `.vicar/attachments/<id>-<name>`, and adds "Attached files:" with their paths. The working folder, because agents read it without asking (Claude Code asks before reading anything outside it); a `.gitignore` containing `*` keeps the folder out of the project's git, and files older than a week there are removed with the next delivery. On this computer Vicar writes the files itself; on other machines a short `sh` script over the machine's SSH connection does, with the file on stdin. If the folder is unknown or not writable: `~/.cache/vicar/.vicar/attachments/`. A message that waits in the queue has its files copied at once.
- **To the orchestrator:** the files wait on the server for your next message, typed or spoken, so every open page shows them. With that message Vicar copies them into the orchestrator's own folder and tells it their names, attachment ids and paths; it may open them and passes them on with the `attachments` of `send_message` and `start_thread`.
- **Phone app:** Android web views open no file picker of their own, so the app answers the page's file input with the system picker (`file_picker`); iOS web views have one.

## Voice

- **In:** an AudioWorklet resamples the microphone to 16 kHz mono float32 (windowed sinc, so nothing above 8 kHz folds back into the speech) and streams 100 ms chunks over the WebSocket. The server passes them to a child process (`voice/kroko-worker.js`) that runs the Kroko model with sherpa-onnx and answers with partial and final transcripts. The child keeps native inference off the web server's event loop and apart from the ONNX Runtime that Kokoro uses. Push-to-talk ends the stream with 1.6 s of padding so the streaming model emits the last word, and the text goes into the message box for you to send (a yes or no to Vicar's own open question counts at once, except for what you dictate in a thread: that only ever fills its message box); hands-free submits on Kroko's own endpointing (0.9 s of trailing silence).
- **Models:** a Kroko `.data` file is a JSON header plus four length-prefixed blocks (encoder, decoder, joiner, tokens). Community models are not encrypted, so `voice/kroko-models.js` downloads one from Hugging Face and unpacks it into `data/voice/kroko/models/<key>/`. Most languages have two of the same size: *fast* (key `de`, the 64-L model, 1.28 s per encoder step, first words after about 1.5 s) and *accurate* (key `de-accurate`, the 128-L model, 2.56 s per step: more context, first words after about 2.8 s); Swedish has only the fast one. Both keep the last word with the 1.6 s padding. Settings → Voice → Advanced picks one (`voice.stt.model`), and the download is offered under *Your language*; progress goes out over the WebSocket. An external Kroko WebSocket server can be used instead (`voice.stt.krokoUrl`).
- **Second pass:** with `voice.stt.secondPass` (on by default) `voice/parakeet.js` runs Parakeet Ultra (0.6B parameters, int8, 672 MB) in a child process of its own. The Kroko worker keeps a segment's audio and sends it with the final text; Parakeet hears it as a whole and its text replaces Kroko's. On 31 recordings of the FLEURS German dev set the word error rate went from 11.6 % (Kroko fast) and 9.9 % (accurate) to 4.8 %, with noise or reverb from about 30 % to 12 %, for roughly 0.15 s of work per second of speech on two old CPU cores. Four rules: segments of fewer than four words stay as Kroko heard them (Parakeet guesses the language and gets single words wrong); a segment is only cut where the audio is really quiet, since Kroko sometimes takes the middle of a sentence for its end; if Parakeet fails, takes too long or less than 1.6 GB of memory is free, Kroko's text counts; `fixNames` in `voice/speech.js` writes names such as Claude Code correctly. The model is fetched by itself once Kroko is installed, on machines with about 3 GB of memory or more.
- **Language:** *Answers in* (`voice.tts.language`) decides the language Vicar speaks and the orchestrator answers in, apart from the app's language: `''` follows the app, `en` or `de` stands alone (and sets `orchestrator.language` to match). With it unset, a reply language set by hand ("German") still counts. Vicar's own texts are shown in the app's language and said in the spoken one: what goes to `voice.speak` or `speech.say` is a function that calls `tr()`, not a finished text (`inLanguage` in `web/js/i18n.js`).

- **Out:** the headline of a reply is taken from the stream. Each line is synthesized on the server and sent as an int16 PCM frame; the browser schedules frames back to back. Barge-in cancels the queue on both sides. English uses Kokoro. German uses the model of the voice picked, fetched by itself as soon as it is needed. The other choice is Pocket TTS (24 kHz): `voice/pocket.js` starts Kyutai's program on a local port, with one voice, int8 weights and local files only (about 450 MB). It streams, so the first sound is there after about 0.4 s on two CPU cores and a barge-in stops the work at once. It has no speed setting (`voice/stretch.js` changes the tempo at the same pitch) and garbles digits, so numbers are written out first (`voice/german-numbers.js`). Its bigger German model (24 layers) was slower than real time on two cores. The default is Supertonic 3 (voice F1; ten voices in one model, 44.1 kHz): `voice/supertonic.js` forks `voice/supertonic-worker.js`, which runs the model in full precision with sherpa-onnx, at about 0.4 of real time on two CPU cores and with about 530 MB in the child process (on CPUs without VNNI the int8 build is no faster and rated worse), all given back when it unloads. It reads plain text; abbreviations, versions and file names are spelled out first (`spellOutGerman` in `voice/speech.js`). The files download once from Hugging Face, pinned to a revision and checked against their SHA-256. `voice/worker-engine.js` is the request/answer channel to such a child process, shared with Parakeet and Kokoro (`voice/kokoro-worker.js`).
- **Fallbacks:** the browser's Web Speech API (recognition) and speechSynthesis (voice).
- **Memory:** no model loads at startup. They load when a page connects (the WebSocket `open`; the desktop and phone apps show the same page) and are freed a minute after the last one is gone (`voice/presence.js`). The hub pings every 30 s, so a device that went to sleep does not count for ever. While nobody is here nothing is loaded or spoken, also not after a download or a changed setting. While a page is open, each model also frees itself after `voice.unloadAfterMinutes` (default 15) without use: every model runs in a child process that exits, since the memory of an ONNX Runtime inside the server would not all come back.

## Phone app

`app/` is a Flutter app (Android and iOS). It pairs once and then shows the normal web UI; on Android it also shows notifications while it is closed.

- **Getting it:** `scripts/build-android.sh` builds the Android app (arm64) into `dist/vicar-android.apk`, which a deploy carries along. Settings → Phone app offers it for download, with a QR code of the download link for the phone; the login page links to it on Android. `VICAR_SERVER=host:port` at build time is the address the app suggests when you pair by hand. In the app's settings the address can be changed later (another network, a VPN); the new one is checked with the phone's token and pinned certificate before it is kept.
- **Updates (Android):** the build script also writes `dist/vicar-android.json` (version, size, SHA-256), and `GET /api/app` passes it on to whoever is signed in. When the app opens or comes back (at most once an hour) it compares the version code with its own (`app/lib/update.dart`) and offers a newer one above the page. `Updater.kt` loads it over the pinned connection into an Android install session and checks the SHA-256; Android accepts it only with the same signing key. The first time, Android asks to allow installs from Vicar. The page itself offers it too (`web/js/phone-app.js`: sidebar and Settings → Phone app): it reads the app's version from the user agent (`VicarApp/1.3.0+8 (android)`) and starts the update with the link `vicar-app://update`. Apps before 1.3 name no version; they get a link that opens the download in the phone's browser. So every release needs a higher number after the `+` in `app/pubspec.yaml`.
- **Pairing:** Settings → Phone app shows a QR code with Vicar's address, a one-time code (10 minutes) and, for the self-signed certificate, its SHA-256 fingerprint. The app trades the code (or the Vicar password) for a device token at `POST /api/devices/pair`. Vicar stores only the token's SHA-256 (`data/devices.json`); unpairing deletes it. The same phone shows the same machines as the web UI: its entry also holds the vault key sealed with a key from its token (`Devices.keepVault`), so after a restart its first request opens the vault, as signing in would ([security](security.md)).
- **Web view:** the app runs a small proxy on `127.0.0.1` (`app/lib/proxy.dart`). The web view loads the UI from it; the proxy forwards every request and the WebSocket to Vicar with the token as a bearer header and checks the pinned certificate. So the self-signed certificate works on both platforms, the page is a secure context (microphone) even when Vicar runs without TLS, and the token never reaches the page. Each request must carry a random key that only the web view has.
- **Its own screens** (pairing, settings) are Flutter, in the colors of the theme Vicar's page shows: the app asks the page for them when it has loaded and before the settings open (`Look` in `app/lib/theme.dart`); until then they are Neutral dark.
- **Notifications:** `GET /api/notify/stream` is a server-sent event stream with nothing but notifications, filtered by the phone's switches (attention, tasks, agents, replies). Attention items (questions, confirmations) are kept open under a key and cleared when answered elsewhere; after a reconnect the phone sends the last id it saw and gets what it missed (one hour, 200 events). A comment line every 2–15 minutes (the phone picks) lets it notice a dead connection. In quiet hours (`web/js/quiet.js`, also asked by the voice and the page) only urgent items go out; other questions wait for the end, failed plans and scheduled tasks too, finished work is summed up in one line. A reminder comes at the time you picked. `data/notify.json` keeps what a phone may have missed over a restart.
- **Android:** `NotifyService` is a foreground service (type `specialUse`) holding that stream with `HttpsURLConnection`. No wake locks and no polling: between events nothing travels. After a drop it backs off up to five minutes, and retries at once when a network comes back. Questions with up to three choices and confirmations get buttons that answer through the API without opening the app (an answer in your own words, or boxes to tick, are given in the app). It restarts after a reboot or an update.
- **iOS:** apps cannot keep a connection in the background there, and Vicar uses no push service, so the iOS app has no notifications while it is closed.

## Desktop app

`desktop/` is a small Rust program for Linux: a GTK window with a WebKitGTK web view that loads the web UI straight from Vicar. It asks for a password of its own; you sign in to Vicar as in a browser.

- **Installing:** `scripts/build-desktop.sh` puts the program into `dist/`. `scripts/desktop-installer.js` makes a shell script for the PC that carries the program, Vicar's address, its self-signed certificate and the app's own icon (`scripts/desktop-icon/`). A signed-in page downloads it (`GET /api/app/desktop/installer`, `src/desktop.js`) with the address it has open and the certificate that answered it. Run over SSH on Vicar's machine, the file prints the same script, with the address from `SSH_CONNECTION`.
- **Staying signed in:** Vicar's sessions are only in memory, so every restart ends them. After you signed in, the page has the app call `POST /api/desktop/pair` for a token of its own, an entry in `devices.json` like a phone's (platform `linux`). When the page is signed out, the app trades it at `POST /api/desktop/session` for a new session, which also opens the vault. The session belongs to that entry and ends with it.
- **Web view:** exactly that certificate is allowed for Vicar's host (WebSockets included), so the page is a secure context and the microphone works. Only Vicar's own origin loads in the window; other links open in the browser.

- **Vault:** WebKit runs in its ephemeral mode, without files on disk. Every few seconds and before locking, `session.rs` takes the session cookie and the page's local and session storage and `vault.rs` writes them, encrypted, to `~/.local/share/vicar-desktop/vault`; after unlocking they are put back before the page's scripts run. Locking ends WebKit's processes.
- **Updates:** the build script also writes `dist/vicar-desktop-x86_64.json` (version, size, SHA-256), and `GET /api/app/desktop` (`src/desktop.js`) passes it on. The page compares it with `window.vicarDesktop.version` (`web/js/desktop.js`) and shows a row in the sidebar and *Settings → Desktop app*. On the button, `update.rs` fetches the program itself, checks its sum, asks it for `--version` (which fails if a library is missing), renames it over the running one, saves, and starts it in the same process. The vault's key goes to it through a pipe, so it opens without the app password.
- **Notifications:** WebKit refuses them in ephemeral mode, so `notify.js` replaces the page's `Notification` and the app shows them; locking takes them back.

## What the orchestrator may do

`orchestrator/policy.js` decides per tool and kind of turn whether a call runs, asks you first or is refused: in a turn you started, in one an event started, and for an automation you agreed to. Confirmations are asked one at a time. Aloud only the title is said; the command or prompt is on the screen. Every call goes to `data/audit.jsonl` (time, kind of turn, tool, arguments without secrets, outcome, whether you were asked); the last 5 MB and one older file are kept. You see it under *History → What Vicar ran*; no agent is shown it.

## Files in `data/`

| Path | Contents |
|---|---|
| `setup-code` | the code for the first password; gone once it is set |
| `auth.json` | scrypt parameters, salt and the verifier hash |
| `vault.json` | AES-256-GCM box with machines and keys |
| `settings.json` | non-secret settings |
| `tasks.json` | recent delegated tasks |
| `history/` | all tasks with their answers and the conversation, one file per month |
| `worktrees.json` | the copies of projects Vicar made for threads |
| `projects.json` | which project each folder belongs to, per machine |
| `actions.json` | which project commands you allowed, as SHA-256 per machine and project, and what you answered about checking and deploying it |
| `jobs.json` | the jobs of Ultra with their evidence and open decisions, and which threads it leaves alone |
| `remote/` | machines whose agents run here: keys and host keys |
| `transcript.json` | the conversation with the orchestrator, the last 200 entries |
| `memory/` | items, projects, journal, ledger |
| `notes/` | the second brain, one Markdown file per note |
| `heard.json` | up to when Vicar heard of ended turns, per machine |
| `schedules.json`, `plans.json` | automations: at a set time, and once something happens |
| `souffleur/` | prompts, notes and learned rules with their versions, ledger, feedback, log of sent tasks |
| `tls/` | self-signed certificate |
| `run/` | SSH tunnel sockets |
| `voice/` | Unpacked Kroko models (`kroko/models/<key>`: `de`, `de-accurate`, …), `parakeet/`, Kokoro cache, the German voices (`pocket/`, `supertonic/`) |
| `attachments/` | files attached to prompts, one folder per file (`data`, `meta.json`), kept for a week |
| `vicar.pid` | the running Vicar, so that a restore does not work under its hands |
| `*.damaged-*` | a file Vicar could not read at its start and went on without |
| `audit.jsonl` | what the orchestrator did, one line per call |
| `notify.json` | notifications a phone may still have to get after a restart |
| `devices.json` | paired phones: name, notification switches, SHA-256 of each token, the vault key sealed with the phone's own key |

Threads are not in here: they are with the host of the server they run on, in `~/.local/state/vicar-host` (`VICAR_HOST_DIR`): `threads/`, `usage.jsonl`, `host.log` and the socket. The orchestrator works in `~/.cache/vicar/brain` (`VICAR_BRAIN_DIR`).
