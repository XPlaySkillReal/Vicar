# Architecture

```
 Browser (web/)                         Vicar server (src/)                         Machines
 ─────────────────                      ──────────────────────────                  ─────────────────
 Sidebar, views  ◄── JSON API ───────►  app.js  (routes, auth, wiring)
 Voice dock      ◄── WebSocket /ws ──►  hub.js  (events, audio, screens)
   mic 16 kHz ──────────────────────►   voice/pipeline.js ─► voice/kroko.js ─► kroko-worker (sherpa-onnx)
   speaker 24 kHz ◄─────────────────    voice/tts.js (Kokoro for English, voice/supertonic.js for German; ONNX)
                                        orchestrator/ ── brain.js ─► herdr: agent "vicar" in workspace "Vicar"
                                          tools.js ◄ cli.js ◄ bridge.js ◄── `vicar` command (bin/vicar-cli.js,
                                                                              or sh + curl over an SSH forward)
                                        herdr/fleet.js ─ machine.js ─ transports.js ─► herdr socket
                                                                         local │ ssh2 │ ssh -L
                                        memory/ (memory, gate, reflect)
                                        souffleur/ (rules, engine, store) ─► `claude -p`
                                        vault.js, auth.js, crypto.js
 Phone app (app/)                       phone.js (pairing, routes) ─ devices.js ─ notify.js
   web view ─► proxy on 127.0.0.1 ──►   the same JSON API and /ws, with the phone's token
   NotifyService ◄── /api/notify/stream (server-sent events, notifications only)
```

## Agents that run here and work elsewhere

`herdr/remotes.js` adds machines that have no herdr: a `RemoteMachine` looks like a `Machine`, but its sessions are panes of the local herdr, told apart by herdr's terminal ids (`data/remote-panes.json`). `Machine.all` is everything herdr has, `Machine.snapshot` the machine's own part.

A new pane first runs `src/remote/enter.sh`, which builds a file system view with the project's path in it and puts `shell.sh` in the place of bash: `bash -c …`, which is how agents run commands, goes to the other machine over one shared SSH connection. Files go through `files.js`, an MCP server with read, write and edit; the agent's own file tools are switched off.

## herdr

herdr exposes a JSON API on a unix socket: newline-delimited JSON, one request per connection, plus long-lived `events.subscribe` streams. Vicar keeps one `Machine` per herdr instance:

1. Connect the transport (local socket, the built-in SSH client with stream-local forwarding to the remote socket, or the system `ssh -N -L`).
2. `ping`, then `session.snapshot` for workspaces, tabs, panes and agents.
3. Subscribe to structure events (debounced re-snapshot) and to `pane.agent_status_changed` for every agent pane. A 20 s poll catches anything missed.
4. On failure, reconnect with backoff. Host key problems wait longer and are shown to the user.

`Fleet` merges all machines, gives every agent a global id `<machineId>/<paneId>`, resolves loose references ("api", "build/claude") and emits throttled change events.

**Session view.** `hub.js` reads a watched pane every 700 ms and sends only changes. herdr returns colors only for the visible screen; scrollback comes as plain text. So *Terminal* is the colored screen plus, above it, the plain lines that scrolled off (read again only when the screen changed, placed by matching the screen's first lines, and kept through the moment an agent clears its scrollback to redraw). At first 500 lines are shown; scrolling to the top asks for four times as many, up to 32,000, and back at the bottom for a while the usual amount returns. herdr keeps 10 MB per pane.

**The herdr tab.** The session's terminal itself, drawn by xterm.js (`web/vendor/xterm`, loaded when first opened). `herdr/terminal.js` runs `herdr terminal session control <pane>` on the session's machine (here, or over its SSH connection) and passes its frames to the browser and your input back, both over `/ws` (`term.*` messages, one terminal per browser). Everything you press goes in unchanged, Vicar's own shortcuts included; only arrow keys go through `pane.send_keys`, because herdr knows which form the program expects. Several pasted lines are marked as a paste, Shift+Enter is sent as Alt+Enter (a new line for agents), Ctrl+C copies when text is marked, and the wheel scrolls in herdr. Input is dropped, never queued, while there is no connection. While the tab is open the pane has the size of the browser's; afterwards the old size comes back. herdr lets one client control a terminal: if another has it, the tab says so and offers to take it over.

**Chat.** For agents the session view starts as *Chat*: the same text, laid out as a conversation. `web/js/chat-parse.js` splits it into blocks by the marks agents draw, not by agent: `● • ✦ ⛬` and the like before a message or tool call, `❯ › >` before a prompt, `⎿ └` before a tool's output, rounded boxes around tool calls (Gemini-style agents), spinner lines and "esc to cancel", plus what a few agents add (Claude Code's folded tool runs and spinner line, Codex, OpenCode and Kilo with their `┃` blocks and `→ ✱` tool lines, Antigravity's unmarked answers). Prompts sent through Vicar are kept per pane (`Machine.notePrompt`, the last 30) and found on the screen by their text, so they become bubbles even where an agent draws them without any mark. Prompts become bubbles, replies formatted text (the transcript's markdown as written; on a terminal the lines it wrapped are joined again), tool calls a run of compact steps with the first lines of their output, and Claude's folded "Read 2 files, ran 3 shell commands" a step of its own. Unmarked prose becomes text; other lines it does not recognize stay as they are, in a plain block. The agent's own input area and its dialogs (from the rule above them, as Claude Code and Antigravity draw it, Codex's `›` line, OpenCode's `┃` block, a Gemini-style input box, or at least the line of keys at the bottom) are shown below as the terminal draws them. The blocks are kept in the page by a key, so a new screen changes only what changed and the block you are reading stays in place while more is loaded above. The choice of view is kept in the browser.

**Claude Code's conversation.** Claude Code draws in the terminal's alternate screen, so herdr has no scrollback for it. herdr does report Claude's session id, and the conversation is in Claude's transcript, `~/.claude/projects/<folder>/<session id>.jsonl` on the agent's machine. `herdr/transcript.js` reads it directly here, or with a command over Vicar's own SSH connection (not with system ssh): the last megabyte first, then only what was added, and a window four times larger whenever you scroll past what is loaded. It renders prompts, replies and tool calls the way Claude shows them (`❯`, `●`, folded `⎿` results) and places the screen in it by its first prompt or message line. Other agents with a view of their own (OpenCode) keep older output there: scrolling up past the top sends Page Up to the agent, *Back to the latest* returns it. herdr names no page keys, so `POST /api/sessions/:id/keys` sends `pageup`, `pagedown` and `ctrl+end` as escape sequences.

**Send when done.** `herdr/later.js` holds prompts for an agent until its turn ends (`idle` or `done`; a question in between holds them), one per finished turn. They are kept in `data/later.json`. After a restart they are held back until you say in the session that they still go out: the agent may have moved on meanwhile. Before each send Vicar looks at the agent's screen: stopped at its usage limit (`limitStop`), the prompt waits until a minute after the reset the agent names (`resetTime`; an hour if it names none). A stopped session offers *Go on then*, which queues "Continue where you left off."; the setting *After a usage limit resets* (off) does that for every agent. Agents that say they continue by themselves are left alone. The orchestrator uses the same queue with `vicar later`.

## Orchestrator

The orchestrator's brain is an ordinary coding agent in a herdr pane, and Vicar drives it the way you would: it types messages in and reads what comes out. There is no SDK, adapter, API key or protocol per agent, so every agent herdr recognises works the same way.

`Orchestrator` serializes messages: what you say, and events such as "agent X finished your task", go into one queue. For each one it:

1. Builds a compact message: the memory block (only if changed), a fleet snapshot (only if changed), and your words.
2. Hands it to `HerdrBrain.turn`, which types it in with `agent.prompt` and waits until herdr sees the agent settle.
3. While the agent works, it calls the `vicar` command in its shell. Each call reaches `bridge.js`, `cli.js` parses it into a tool call, and `ToolRunner` runs it. Risky tools first ask you via a confirmation card and a spoken question. `vicar say` text goes to the transcript and the voice right away.
4. If the agent never ran `vicar say`, Vicar diffs the pane before and after and takes the last new paragraph as the answer (best effort).
5. Records the turn in the memory journal for credit assignment and reflection.

**Starting the agent** (`brain.js`). On the machine chosen in `orchestrator.machine` (local, or one connected with the built-in SSH client), `hosts.js` writes the agent's folder (`~/.cache/vicar/brain`):

- `AGENTS.md` with its instructions (`prompt.js`), and `CLAUDE.md` / `GEMINI.md` (read by Claude Code and Antigravity CLI) that import it;
- the `vicar` command, and the token it uses in a `0600` file;

- per-harness settings files that pre-approve the `vicar` command (`harnesses.js`, for example `opencode.json` or `.cursor/cli.json`).

Then `brain.js` opens a tab in the herdr workspace *Vicar* (or creates it) and runs `agent.start` with name `vicar`, the chosen kind (`orchestrator.agent`; *auto* = the kind already running most on that machine, else the first installed from `harnesses.js`), and per-harness start options (`harnesses.js`, plus `orchestrator.args`). `launch.js` waits for the agent: herdr reports a start as soon as it typed the command, so "command not found" in the pane is turned into a clear "not installed" error, and a first message that a still-settling agent swallowed (`agent_prompt_stalled`) is sent again, or submitted with Enter if it is still in the input box. A folder-trust question about its own folder is answered (`readyAfterTrust`, also used by `vicar start` for the folder you named); any other startup screen is left to you. If an agent named `vicar` already runs in that folder (for example after Vicar restarted), it is adopted with its conversation.

When the agent stops at a permission question during a turn, the turn stays open: Vicar tells the user once, polls until the question is answered in the terminal, and then waits for the turn to finish. Maintenance turns dismiss such a question instead.

**The `vicar` command.** Locally it is a small shell wrapper around `bin/vicar-cli.js`, which POSTs `{argv, stdin}` as JSON to `http://127.0.0.1:<port>/cli`. On a server it is a POSIX `sh` script that posts the same as form fields with `curl`, reading the bearer token from a header file (`curl -H @file`), through an SSH remote forward from that server's `127.0.0.1:<random>` back to Vicar's bridge. `vicar submit -` is reserved for maintenance messages (memory reflection), whose answer is JSON rather than speech.

**Questions back.** `vicar ask "<question>" --why "…" [--option "…"]` takes the place of `say` when a task for an agent is really unclear and a wrong guess would cost you. The instructions (`prompt.js`) say when; `Orchestrator.ask` keeps it rare: one question open at a time and one per turn, none in the turn that answers one (then the agent decides and says what it assumed), and no work goes out in that turn afterwards. The question shows as a card with its answers, is spoken, and goes to the phones with up to three buttons. Your next message, whatever it is, goes to the agent together with the question; *Stop* drops it. When `send` held the task back as unclear or for a cold cache, it may ask even in the turn of an answer.

The orchestrator's own pane is hidden from "your sessions" (`Fleet.setHidden`): it is not listed to the agent, gets no status announcements and is reachable in the UI through the orchestrator view.

## Souffleur

`src/souffleur/` improves prompts: those you write in the workshop and, if `souffleur.orchestrator` is on, the tasks the orchestrator sends to Claude sessions. Both use the same path:

1. `rules.js` picks the rules that can apply from `rules.json` (every section of Anthropic's guide [Prompting Claude Opus 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6), plus a few from the [general best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) and the [Claude Code docs](https://code.claude.com/docs/en/best-practices); `basis` says which, `when` and `skip` when it applies), and adds the matching notes and approved learned rules.
2. `engine.js` runs `claude -p` once, without tools, MCP servers, settings files or a saved session, with a JSON schema for the answer. The text goes in over stdin, never on a command line. It runs where the orchestrator runs (`hosts.js`, locally or over Vicar's SSH connection), because Claude Code is signed in there. It cannot use the orchestrator itself: `vicar send` runs inside the orchestrator's own turn and would wait for itself.
3. `rules.js` checks the result and puts the parts together: notes in `<context>`, the prompt in `<task>`, the guide's own paragraphs for the rules that apply, word for word, in `<instructions>`. With neither notes nor paragraphs the prompt stays without tags, and a system prompt gets no `<task>`.

**Claude Code or your own application.** The guide writes its paragraphs for system prompts of applications that call the API and says that Claude Code does not need them. So research, progress, slow commands, check-ins and bulleted lists are out for tasks, and in the workshop they only apply to a system prompt (`targets`). With the purpose on *Automatic* the model decides what the prompt is for, and `ruleReport` drops rules for other kinds whatever the model said. The check-in paragraph stays out as well when the agent has approvals or hard limits to respect or shares files with others: Anthropic measured that it weakens exactly that.

**Revisions.** `takeOut` removes the guide's paragraphs from a saved prompt before the model sees it, and `assemble` puts back those that still apply. That way older prompts lose what no longer fits. If the instruction turns out to be a question, the answer comes back as `reply` and no version is made; an answer that has lost nearly the whole prompt is refused.

**Tasks.** `send_prompt` and `start_agent` (`tools.js`) ask `covers(agent)`; with the switch off or another agent the original code path runs. `classify` lets commands and short nudges through without a model call. For a task that is good as it is the model returns `keep` instead of the text, and the original wording goes out (mode `kept`, or `enhanced` if notes went with it). An improved task is only used if every path, URL, number, quote and code snippet of the original is still there and no path was made up. Otherwise, and on a timeout (`souffleur.timeoutSeconds`, 25), an error or a usage limit, the original goes out; the switch, a notice and the log show why. After three failures in a row it pauses for five minutes. Sends to one session keep their order. The task list keeps the orchestrator's own words.

Not touched: what you type into a session, *Send when done*, answers to questions, and the orchestrator's own instructions.

**Questions.** In the workshop the answer can carry up to three `questions` with suggested answers. The prompt is usable without them; `POST /enhance` with `answers` makes the next revision, and questions asked before are passed along (`asked`) so they do not come back. For a task the model may return one `question` instead: `prepare` gives mode `question`, nothing is sent, and the result tells the orchestrator to ask you and send the task again. After that, the next task for the same folder goes out without another question (for 15 minutes at most), so this cannot loop.

**Learning.** Edits, corrections, follow-up instructions and rating comments are kept as feedback. After two new ones and a minute of quiet (or on request) one call looks for a preference about how prompts are written (not about what a project should contain) that shows at least twice, and proposes a rule. It is used only after you approve it; every change is in a ledger and can be undone.

## Model and effort of new sessions

`vicar start` takes `--model` and `--effort`; what is missing comes from `settings.sessions` (default agent, model and level per agent). `startOptions` in `harnesses.js` turns the choice into what the agent understands, as documented by each agent: start options (most), a variable for the pane (Kimi's level, Mastra Code's model, OpenCode's and Kilo's inline config), a settings file in Vicar's own folder (Factory Droid), or a slash command typed once the agent is ready (levels of Qwen Code, Mastra Code and Maki; Qwen Code and Maki keep that level for later sessions, too). A model named for one session does not inherit the level meant for the default model. If the choice cannot be set, the agent starts with its own default and the orchestrator is told. The orchestrator's own model uses the same function.

## Questions

herdr reports *that* an agent needs attention (status `blocked`, from its screen detection or the agent's hooks); what it asks exists only in the terminal. On the transition to `blocked`, `herdr/questions.js` reads the visible screen twice (`pane.read`, plain text and ANSI) and `herdr/question.js` parses it:

- **vertical menus:** the lowest line with a pointer (`❯ › > ▶ ➤`, or `●` with `○` siblings) and the lines whose label starts in the same column; deeper-indented lines are descriptions. The group has to sit at the bottom of the screen.
- **numbered lists without a pointer** (OpenCode, Kilo): the highlighted row is the one styled unlike the others in the ANSI version.
- **button rows:** a line of 2 to 5 short labels separated by wide gaps, after removing key hints; the highlighted one is the label whose background (or inverse) differs from the rest, read from the ANSI version.
- **options to tick:** labels with `[ ]`, `[✔]`, `[x]` or `[✓]` are boxes. The key that ticks one and the way to send the lot come from the key hints below the options: Claude Code's *Next* row, Antigravity's Enter, OpenCode's Tab.
- **the question:** the text above the options, inside the dialog's left border if it has one, else up to a rule at the left edge or a wide gap (an indented rule, like the one between Claude Code's plan and its question, is part of the dialog). The last sentence ending in `?` outside code is the title. A short name on the first line (Claude Code's *Bash command*, OpenCode's *# Shell command*) or above the rule (Antigravity's *Pending edit*) becomes the heading. Tabs of several questions (Claude Code's `Ask  Colour ✔  Extras  Submit`, OpenCode's `… Confirm`) and Antigravity's `Question 2/3:` become a step; the highlighted tab is the current one, and the last tab is the review of the answers.
- **what it is about:** the rest, as blocks: code (between dashed rules, indented deeper, or a `$` command line), diffs (numbered lines with `+` and `-`), text (wrapped lines joined, as in the chat view) and, on a review, the answers given. Key names after labels (`(shift+tab)`, `(y)`) and lines that only explain keys are left out.

Some dialogs never turn the agent `blocked` in herdr (Antigravity's file edit approval leaves it `done`). So when an agent turns `done` or `idle`, Vicar looks at its screen first: a dialog at the bottom, drawn like one (options, a highlight and key hints under them), makes `Machine.markDialog` report the agent as blocked until herdr's status moves on or the dialog is gone from the screen.

Open questions go to the UI (`questions` messages, part of `/api/bootstrap`), into the orchestrator's snapshot ("Waiting for an answer: …, Options: 1) … 2) …") and into a `[Vicar event]` (see *Reports*), so the orchestrator does not need to read the screen. Agents that were already waiting when Vicar started are picked up from the fleet snapshot without an announcement.

An answer (`POST /api/questions/answer`, or `vicar answer <session> <n>`) names the question it is for (`id`: a hash over everything the dialog says and its options, `questionId` in `question.js`). Vicar re-reads the screen, refuses the answer if it asks something else by now (the same "Yes / No" about another command included), presses the arrow keys towards the chosen option, waits until the highlight is on it (up to about 2 s) and then presses Enter. If the highlight does not move, nothing is confirmed. An option that is a text field while highlighted (Claude Code's "Type something else" and "Tell Claude what to change", marked `free`) takes your own words (`text`, `vicar answer <session> <n> --text "…"`): they are typed once the highlight is there, and Enter follows only when they show up in place of the option. Where several options can be ticked, `pick` (`vicar answer <session> --pick "1 3"`) moves to each box that has to change, presses the agent's toggle key, checks that the box flipped, and then sends the lot the agent's way. Next to the ticks, `text` goes into Claude Code's own field among the boxes, which ticks itself. Text somebody already typed there is recognized (it replaces the label "Type something else") and cleared with Ctrl+U before anything else is typed or sent. With `askUserQuestionTimeout` set, Claude Code counts down ("auto-continue in 19s") and goes on without an answer; the card shows the seconds. Afterwards the status is checked again; a follow-up dialog (the next question, the review) becomes the new question.

Once over, Claude Code's own questions stay in the chat as a block with each question and its answer (or that they were declined, or left open), read from its screen (`Answered Claude's questions:`) or its transcript. While the card is open, the chat leaves out the terminal's copy of the dialog; the *Terminal* view still has it.

In the web UI a card shows the dialog's heading, which question of how many this is, the title and what it is about: code and diffs in the terminal's colors (added and removed lines marked), text formatted, the answers of a review as a list. Long content folds to a few lines with *Show all*. The options are a list with their descriptions; options that turn something down (No, Reject, Cancel, …) are set apart in color, boxes to tick are sent together with *Send selection*, the chosen one shows that it is on its way, and in a session view the keys 1–9 pick (or tick) an option while no text field has the focus. On the phone, a question with up to three choices gets buttons in its notification; one with boxes to tick opens the app.

The orchestrator can only answer a question it was shown (`Questions.shown`); otherwise it gets the question back to look at first.

The orchestrator's own pane is not one of your sessions, but its questions work the same way: `brain.js` reports while it waits, and the card appears in the orchestrator view.

## Tasks

When the orchestrator sends a prompt, a task is recorded (`data/tasks.json`). Status events move it through sent → working → done or blocked.

The list keeps the recent ones, shortened. `orchestrator/history.js` keeps every task with its whole text and answer, and the conversation, in one file per month (`data/history/`) for the History view and `vicar tasks --find`. Text that looks like credentials is left out.

## Changes, copies, overlaps

- `herdr/changes.js` reads a folder's changes and hands out a hash of what it read (`seen`). Commit and discard send it back, and nothing happens if the folder looks different by then. Discarding goes through `git stash push`. The orchestrator can read changes (`vicar changes <session>`), but has no command to commit or discard.
- `herdr/worktrees.js` gives a session its own git worktree (`<project>-worktrees/<name>`, branch `vicar/<name>`) and takes it away when the session is closed. It never forces: git refuses to remove one with uncommitted changes.
- `herdr/overlap.js` finds agents working in the same checkout. A worktree is a checkout of its own.
- Comments on lines live in the browser tab (`web/js/review.js`) until they are sent as one prompt.

## Reports

The orchestrator is the one you talk to: it tells you what the agents did and ask, and you answer it (*Settings → Notifications → Who tells you*: every agent, the default; only tasks it handed out; or short notices without a model).

- **An agent finished** (`working` → `done`, or `idle` when its pane was in view in herdr): Vicar reads the end of its terminal and takes its last reply from it the way the chat view lays it out (`herdr/reply.js`, at most 4000 characters). For Claude Code, whose terminal keeps only the last screenful, the reply comes from its transcript (`herdr/recent.js`), and so does what `vicar read` and `vicar wait` show. The `[Vicar event]` carries the task, if Vicar handed it out, and that reply, so the orchestrator reports without reading the session.
- **An agent asks** (see *Questions*), or **shows a limit warning** ("Usage limit reached · resets 4pm", see *Usage limits*).
- Events that arrive while the orchestrator is busy go into one turn. When their turn comes, those that no longer matter are dropped: a question answered meanwhile, an agent the orchestrator already waited for or read in its own turn. In the conversation each event is one line ("Claude Code on dev is done."); the instructions to the agent are not shown. Elsewhere in the web UI, the orchestrator's report comes as a toast with a way to open the conversation; on the phone as a "Vicar answered" notification.
- Its standing instructions (*Thinking along* in `prompt.js`) make it judge a result against the task, relay what an agent asks with a recommendation, start the next step of something you already asked for (and propose anything new or hard to undo first), say plainly what went wrong, and mention once what you would want to know (a limit almost used up, two agents on the same files).
- If the orchestrator's agent cannot run (not installed, signed out), plain notices take over.
- After an update, an orchestrator agent Vicar picks up from an earlier run is told once to read `AGENTS.md` again, since its instructions may have changed.

## Usage limits

Vicar reads the agents' usage limits the way it reads everything else, from what they show in their terminals (`herdr/usage.js`); no API, no tokens. Limits belong to a login and are kept per machine and agent kind; how full the context window is belongs to a session.

- **Passively**, from screens Vicar reads anyway (a session someone watches, an agent that just finished): the context window (Claude Code's "% until auto-compact", Codex's "% context left", OpenCode's and pi's footers), limit warnings in the last lines, and a usage view you opened in the terminal yourself (Claude Code and Antigravity CLI, whose view covers the screen while it is open).
- **On request**, from the agent's own usage view: `/usage` in Claude Code and Antigravity CLI, `/status` in Codex (`USAGE_VIEWS`). *Check* in the web UI, or `vicar usage <session> --check` when you ask the orchestrator, types the command into a session that is idle and whose input line is empty (or shows only its grey placeholder, read from the ANSI colors), reads the 5-hour, weekly and other windows with their resets, and closes the view again with Esc. Never on a timer: it types into your session, and some agents' terms do not allow scripted quota polling. Status changes in the seconds around it are Vicar's doing and are not reported. The orchestrator's own agent is read between its turns.
- The web UI shows them in a strip under a session's header (its context and its login's limits), in the orchestrator's side column, and in one overview (*Limits*). The orchestrator's snapshot lists them ("Usage limits: Claude Code on dev: Session 60% used, resets 4:40pm; …"), with reset times as clock times so the snapshot stays the same between turns.

## Session names

A session is called by its subject (`herdr/topic.js`): at most four words from the title the agent gives its terminal, or, without one, from its first prompt. A name given to it (`vicar start --name`, `vicar rename`, herdr) goes first, unless it only repeats the agent or the folder. No model is asked.

The pencil on a session (`POST /api/sessions/:id/rename`, `herdr/rename.js`) does ask one: the Souffleur's engine reads the agent's last reply and suggests two to four words. The result is made into a name herdr accepts (lowercase letters, digits and hyphens, at most 32 characters, unique on that server) and set with `agent.rename`, so it replaces the name the session had. If there is no reply, or the model cannot be reached, the old name stays. The orchestrator's own session cannot be renamed.

## At a usage limit

A limit an agent shows on its screen is reported once per session and reset time, in whatever words, and without Claude Code's companion (`/buddy`) that stands or speaks beside it. When the orchestrator's own agent is at its limit it cannot answer: the turn ends with that message, and for 20 minutes, or until it answers you again, events are only shown in the conversation and not sent to it.

## Unread answers

`herdr/unread.js` notes which finished sessions you have not read, for all your devices together. herdr's own "done" does not settle it: opening a session in Vicar leaves it at "done", and the pane with herdr's focus goes straight to "idle" even when nobody is attached. A turn that ends is unread until a browser shows the session (`seen` over the WebSocket, only from a visible tab), the agent works again, or its "done" turns "idle" in herdr. The notes are in `data/unread.json` with herdr's `state_change_seq`, so they survive a restart and a turn that ended meanwhile is still noticed.

## Prompt cache

Vicar measures itself whether a Claude session's prompt cache is still warm (`herdr/cache.js`). It does not use the lifetime or the timestamps Claude Code writes down.

- **Last use:** Vicar's own clock, when it sees a turn end with a new answer. Kept in `data/cache.json`. For a turn it did not see, the age of the transcript file is only a limit (Claude Code also writes notes there later): old enough means cold, anything else shows as not measured yet.
- **Lifetime:** after each pause of two minutes or more, the next answer shows whether the conversation was still in the cache (tokens read) or written again. From the last 60 pauses per machine, newer ones counting more, Vicar takes the limit that fits best. It assumes one hour until the pauses clearly say otherwise. Pauses before a compaction, a model change or in small conversations are left out.

It sends nothing to find out. The strip above a session and the orchestrator's header show the result. Other agents show nothing.

If the orchestrator's cache is cold, `Orchestrator.say` holds your message, typed or spoken, and asks: a new session, send it anyway, or not at all. Events and background jobs are not held. A new conversation started meanwhile takes the message along.

The orchestrator does not give a task to a resting session with a cold cache either: `send` and `later` (`tools.js`) send nothing and tell it to suggest a new session to you. If you want the old session all the same, it repeats the command with `--anyway`. Sessions that are working, or whose cache is not known, get their task as usual, and so does everything you type into a session yourself.

## Attachments

Files you attach to a prompt (a screenshot, a log, a spec) reach terminal agents the only way they can: as a file on their machine whose path is in the prompt (`src/attachments.js`).

- **Adding them:** the paperclip next to a composer, dropping files on the session or the conversation, or pasting a screenshot. Each file uploads at once (`POST /api/attachments?name=…`, the body is the file, at most 25 MB and 10 per message) and Vicar keeps it for a week in `data/attachments/<id>/`. Only pictures (PNG, JPEG, GIF, WebP) are ever served back inline, for the previews; anything else only as a download.
- **To an agent:** with the prompt, Vicar copies the files into the agent's working folder, under `.vicar/attachments/<id>-<name>`, and adds "Attached files:" with their paths. The working folder, because agents read it without asking (Claude Code asks before reading anything outside it); a `.gitignore` containing `*` keeps the folder out of the project's git, and files older than a week there are removed with the next delivery. On this computer Vicar writes the files itself; on other machines a short `sh` script over the machine's SSH connection does, with the file on stdin. If the folder is unknown or not writable: `~/.cache/vicar/.vicar/attachments/`. Plain shells get no attachments: the lines would run as commands. *Send when done* copies the files at once and lets the prompt wait.
- **To the orchestrator:** the files wait on the server for your next message, typed or spoken, so every open page shows them. With that message Vicar copies them into the orchestrator agent's own folder and tells it their names, attachment ids and paths; it may open them (its one exception to using only `vicar`) and hands them to an agent with `vicar send <session> "<prompt>" --attach <id,...>`.
- **Phone app:** Android web views open no file picker of their own, so the app answers the page's file input with the system picker (`file_picker`); iOS web views have one.

## Voice

- **In:** an AudioWorklet downsamples the microphone to 16 kHz mono float32 and streams 100 ms chunks over the WebSocket. The server passes them to a child process (`voice/kroko-worker.js`) that runs the Kroko model with sherpa-onnx and answers with partial and final transcripts. The child keeps native inference off the web server's event loop and apart from the ONNX Runtime that Kokoro uses. Push-to-talk ends the stream with 1.6 s of padding so the streaming model emits the last word, and the text goes into the message box for you to send (a yes or no to Vicar's own open question counts at once, except for what you dictate in a session's view: that only ever fills its message box); hands-free submits on Kroko's own endpointing (0.9 s of trailing silence).
- **Models:** a Kroko `.data` file is a JSON header plus four length-prefixed blocks (encoder, decoder, joiner, tokens). Community models are not encrypted, so `voice/kroko-models.js` downloads one from Hugging Face and unpacks it into `data/voice/kroko/models/<key>/`. Most languages have two of the same size: *fast* (key `de`, the 64-L model, 1.28 s per encoder step, first words after about 1.5 s) and *accurate* (key `de-accurate`, the 128-L model, 2.56 s per step: more context, first words after about 2.8 s); Swedish has only the fast one. Both keep the last word with the 1.6 s padding. Settings → Voice picks one (`voice.stt.model`) and starts the download; progress goes out over the WebSocket. An external Kroko WebSocket server can be used instead (`voice.stt.krokoUrl`).
- **Language:** *Answers in* (`voice.tts.language`) decides the language Vicar speaks and the orchestrator answers in, apart from the app's language: `''` follows the app, `en` or `de` stands alone (and sets `orchestrator.language` to match). With it unset, a reply language set by hand ("German") still counts. Vicar's own texts are shown in the app's language and said in the spoken one: what goes to `voice.speak` or `speech.say` is a function that calls `tr()`, not a finished text (`inLanguage` in `web/js/i18n.js`).

- **Out:** reply text is split into sentences as it streams in. Each sentence is synthesized on the server and sent as an int16 PCM frame; the browser schedules frames back to back. Barge-in cancels the queue on both sides. English uses Kokoro. German uses Supertonic 3 (ten voices in one model, 44.1 kHz; fetched by itself as soon as the language is German): `voice/supertonic.js` forks `voice/supertonic-worker.js`, which runs the int8 model with sherpa-onnx, at about a third of real time on three CPU cores and with about 370 MB in the child process, all given back when it unloads. It reads plain text; abbreviations, versions and file names are spelled out first (`spellOutGerman` in `voice/speech.js`). The files download once from Hugging Face, pinned to a revision and checked against their SHA-256.
- **Fallbacks:** the browser's Web Speech API (recognition) and speechSynthesis (voice).
- **Memory:** neither model loads at startup. They load when a browser connects (the WebSocket `open`), and each frees itself after `voice.unloadAfterMinutes` (default 15) without use: Kokoro disposes its ONNX sessions, the Kroko and Supertonic child processes exit.

## Overview

A finished task's card shows a short version of the answer: one to three points with the important words in bold. The orchestrator hands it over with the report it speaks anyway (`vicar say "…" --card '<task id> <point> | <point>'`), so it costs no model call of its own. Without one, `web/js/brief.js` takes the answer's start and up to three of its points.

## Plans

`vicar plan <conditions> -- <command>` runs one of the orchestrator's commands later (`orchestrator/plans.js`). Every 15 seconds Vicar looks whether all conditions of a plan hold: `--at`, `--in` and `--every` (in the time zone of the browser you last used), `--online` and `--offline` for a machine (offline = gone for a minute), `--reach` for any other address (a TCP connection or a web request from the Vicar server), `--done` for an agent, and `--after` for another plan: once it ran, the plan waits for the agent it started or sent to. If a step fails or is cancelled, the steps after it go too. Waiting makes no model calls.

- The command is checked when it is planned. What needs your OK (`run`, `close`, `interrupt`, `start` with `--args`) is asked then, not when it runs. So is repeating work the orchestrator plans on its own account.
- `start`, `send`, `later` and `say` run without the orchestrator; only `wake`, the output of `run` and whatever went wrong give it a turn.
- A plan leaves `data/plans.json` before it runs, so a restart never repeats it. One with only a time that is over an hour late does not run. Conditions are waited for 14 days unless `--until` says otherwise.
- Repeating plans run at most every 15 minutes, not while their last run still works and not close to the usage limit. Three failures in a row end them.

Claude Code as the orchestrator starts with its shell and `Read` only, without MCP servers or its own memory, and a hook ends the turn after `vicar say` or `vicar ask`, which saves a model call per turn (`leanClaude` in `harnesses.js`). It compacts its conversation at 100,000 tokens.

The snapshot of machines and sessions is sent whole at first and every 30 turns; in between only its changed lines (`contextChanges` in `tools.js`).

## Orchestrator model

Settings → Orchestrator → Model passes the agent's own model option (`--model` for most) when Vicar starts the orchestrator agent. OpenCode, Kilo and Antigravity CLI can list their models (`opencode models`, `agy models`), which Vicar runs on the orchestrator's machine and caches for ten minutes; for the others there are suggestions or free text. A change restarts the orchestrator agent; its memory stays.

## Phone app

`app/` is a Flutter app (Android and iOS). It pairs once and then shows the normal web UI; on Android it also shows notifications while it is closed.

- **Getting it:** `scripts/build-android.sh` builds the Android app (arm64) into `dist/vicar-android.apk`, which a deploy carries along. Settings → Phone app offers it for download, with a QR code of the download link for the phone; the login page links to it on Android. `VICAR_SERVER=host:port` at build time is the address the app suggests when you pair by hand. In the app's settings the address can be changed later (another network, a VPN); the new one is checked with the phone's token and pinned certificate before it is kept.
- **Pairing:** Settings → Phone app shows a QR code with Vicar's address, a one-time code (10 minutes) and, for the self-signed certificate, its SHA-256 fingerprint. The app trades the code (or the Vicar password) for a device token at `POST /api/devices/pair`. Vicar stores only the token's SHA-256 (`data/devices.json`); unpairing deletes it. The same phone shows the same machines as the web UI: its entry also holds the vault key sealed with a key from its token (`Devices.keepVault`), so after a restart its first request opens the vault, as signing in would ([security](security.md)).
- **Web view:** the app runs a small proxy on `127.0.0.1` (`app/lib/proxy.dart`). The web view loads the UI from it; the proxy forwards every request and the WebSocket to Vicar with the token as a bearer header and checks the pinned certificate. So the self-signed certificate works on both platforms, the page is a secure context (microphone) even when Vicar runs without TLS, and the token never reaches the page. Each request must carry a random key that only the web view has.
- **Notifications:** `GET /api/notify/stream` is a server-sent event stream with nothing but notifications, filtered by the phone's switches (attention, tasks, agents, replies). Attention items (questions, confirmations) are kept open under a key and cleared when answered elsewhere; after a reconnect the phone sends the last id it saw and gets what it missed (one hour, 200 events). A comment line every 2–15 minutes (the phone picks) lets it notice a dead connection. In quiet hours (`web/js/quiet.js`, also asked by the voice and the page) only urgent items go out; other questions wait for the end, failed plans and scheduled tasks too, finished work is summed up in one line. A reminder comes at the time you picked. `data/notify.json` keeps what a phone may have missed over a restart.
- **Android:** `NotifyService` is a foreground service (type `specialUse`) holding that stream with `HttpsURLConnection`. No wake locks and no polling: between events nothing travels. After a drop it backs off up to five minutes, and retries at once when a network comes back. Questions with up to three choices and confirmations get buttons that answer through the API without opening the app (an answer in your own words, or boxes to tick, are given in the app). It restarts after a reboot or an update.
- **iOS:** apps cannot keep a connection in the background there, and Vicar uses no push service, so the iOS app has no notifications while it is closed.

## Desktop app

`desktop/` is a small Rust program for Linux: a GTK window with a WebKitGTK web view that loads the web UI straight from Vicar. It asks for a password of its own; you sign in to Vicar as in a browser.

- **Installing:** `scripts/build-desktop.sh` puts the program into `dist/`. `scripts/desktop-installer.js`, run over SSH on Vicar's machine, prints a shell script for the PC that carries the program, Vicar's address (taken from `SSH_CONNECTION`) and its self-signed certificate.
- **Web view:** exactly that certificate is allowed for Vicar's host (WebSockets included), so the page is a secure context and the microphone works. Only Vicar's own origin loads in the window; other links open in the browser.

- **Vault:** WebKit runs in its ephemeral mode, without files on disk. Every few seconds and before locking, `session.rs` takes the session cookie and the page's local and session storage and `vault.rs` writes them, encrypted, to `~/.local/share/vicar-desktop/vault`; after unlocking they are put back before the page's scripts run. Locking ends WebKit's processes.
- **Notifications:** WebKit refuses them in ephemeral mode, so `notify.js` replaces the page's `Notification` and the app shows them; locking takes them back.

## What the orchestrator may do

`orchestrator/policy.js` decides per tool and kind of turn whether a command runs, asks you first or is refused: in a turn you started, in one an event started, for a plan you agreed to, and in a maintenance message (only `submit`). Confirmations are asked one at a time, with the command they are about, also when spoken. Every call goes to `data/audit.jsonl` (time, kind of turn, tool, arguments without secrets, outcome, whether you were asked); the last 5 MB and one older file are kept. You see it under *History → What Vicar ran*; no agent is shown it.

## Files in `data/`

| Path | Contents |
|---|---|
| `setup-code` | the code for the first password; gone once it is set |
| `auth.json` | scrypt parameters, salt and the verifier hash |
| `vault.json` | AES-256-GCM box with machines and keys |
| `settings.json` | non-secret settings |
| `tasks.json` | recent delegated tasks |
| `history/` | all tasks with their answers and the conversation, one file per month |
| `worktrees.json` | the copies of projects Vicar made for sessions |
| `remote/`, `remote-panes.json` | machines whose agents run here: keys, host keys, and which panes are theirs |
| `transcript.json` | the conversation with the orchestrator, the last 200 entries |
| `later.json` | prompts waiting for an agent (*Send when done*) |
| `memory/` | items, projects, journal, ledger |
| `notes/` | the second brain, one Markdown file per note |
| `plans.json` | what the orchestrator planned |
| `souffleur/` | prompts, notes and learned rules with their versions, ledger, feedback, log of sent tasks |
| `tls/` | self-signed certificate |
| `run/` | SSH tunnel sockets |
| `voice/` | Unpacked Kroko models (`kroko/models/<key>`: `de`, `de-accurate`, …), Kokoro cache, the German voice (`supertonic/`) |
| `attachments/` | files attached to prompts, one folder per file (`data`, `meta.json`), kept for a week |
| `vicar.pid` | the running Vicar, so that a restore does not work under its hands |
| `*.damaged-*` | a file Vicar could not read at its start and went on without |
| `audit.jsonl` | what the orchestrator did, one line per command |
| `notify.json` | notifications a phone may still have to get after a restart |
| `devices.json` | paired phones: name, notification switches, SHA-256 of each token, the vault key sealed with the phone's own key |

The orchestrator agent's folder is `~/.cache/vicar/brain` on the machine it runs on (`VICAR_BRAIN_DIR` overrides it locally).
