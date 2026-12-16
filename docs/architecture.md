# Architecture

```
 Browser (web/)                         Vicar server (src/)                         Machines
 ─────────────────                      ──────────────────────────                  ─────────────────
 Sidebar, views  ◄── JSON API ───────►  app.js  (routes, auth, wiring)
 Voice dock      ◄── WebSocket /ws ──►  hub.js  (events, audio, screens)
   mic 16 kHz ──────────────────────►   voice/pipeline.js ─► voice/kroko.js ─► kroko-worker (sherpa-onnx)
   speaker 24 kHz ◄─────────────────    voice/tts.js (Kokoro, ONNX)
                                        orchestrator/ ── brain.js ─► herdr: agent "vicar" in workspace "Vicar"
                                          tools.js ◄ cli.js ◄ bridge.js ◄── `vicar` command (bin/vicar-cli.js,
                                                                              or sh + curl over an SSH forward)
                                        herdr/fleet.js ─ machine.js ─ transports.js ─► herdr socket
                                                                         local │ ssh2 │ ssh -L
                                        memory/ (memory, gate, reflect)
                                        vault.js, auth.js, crypto.js
```

## herdr

herdr exposes a JSON API on a unix socket: newline-delimited JSON, one request per connection, plus long-lived `events.subscribe` streams. Vicar keeps one `Machine` per herdr instance:

1. Connect the transport (local socket, the built-in SSH client with stream-local forwarding to the remote socket, or the system `ssh -N -L`).
2. `ping`, then `session.snapshot` for workspaces, tabs, panes and agents.
3. Subscribe to structure events (debounced re-snapshot) and to `pane.agent_status_changed` for every agent pane. A 20 s poll catches anything missed.
4. On failure, reconnect with backoff. Host key problems wait longer and are shown to the user.

`Fleet` merges all machines, gives every agent a global id `<machineId>/<paneId>`, resolves loose references ("api", "build/claude") and emits throttled change events.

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

Then `brain.js` opens a tab in the herdr workspace *Vicar* (or creates it) and runs `agent.start` with name `vicar`, the chosen kind (`orchestrator.agent`; *auto* = the kind already running most on that machine, else the first installed from `harnesses.js`), and per-harness start options (`harnesses.js`, plus `orchestrator.args`). `launch.js` waits for the agent: herdr reports a start as soon as it typed the command, so "command not found" in the pane is turned into a clear "not installed" error, and a first message that a still-settling agent swallowed (`agent_prompt_stalled`) is sent again, or submitted with Enter if it is still in the input box. A folder-trust question about its own folder is answered; any other startup screen is left to you. If an agent named `vicar` already runs in that folder (for example after Vicar restarted), it is adopted with its conversation.

When the agent stops at a permission question during a turn, the turn stays open: Vicar tells the user once, polls until the question is answered in the terminal, and then waits for the turn to finish. Maintenance turns dismiss such a question instead.

**The `vicar` command.** Locally it is a small shell wrapper around `bin/vicar-cli.js`, which POSTs `{argv, stdin}` as JSON to `http://127.0.0.1:<port>/cli`. On a server it is a POSIX `sh` script that posts the same as form fields with `curl`, reading the bearer token from a header file (`curl -H @file`), through an SSH remote forward from that server's `127.0.0.1:<random>` back to Vicar's bridge. `vicar submit -` is reserved for maintenance messages (memory reflection), whose answer is JSON rather than speech.

The orchestrator's own pane is hidden from "your sessions" (`Fleet.setHidden`): it is not listed to the agent, gets no status announcements and is reachable in the UI through the orchestrator view.

## Questions

herdr reports *that* an agent needs attention (status `blocked`, from its screen detection or the agent's hooks); what it asks exists only in the terminal. On the transition to `blocked`, `herdr/questions.js` reads the visible screen twice (`pane.read`, plain text and ANSI) and `herdr/question.js` parses it:

- **vertical menus:** the lowest line with a pointer (`❯ › > ▶ ➤`, or `●` with `○` siblings) and the lines whose label starts in the same column; deeper-indented lines are descriptions. The group has to sit at the bottom of the screen.
- **button rows:** a line of 2 to 5 short labels separated by wide gaps, after removing key hints; the highlighted one is the label whose background (or inverse) differs from the rest, read from the ANSI version.
- **the question:** the text above the options, inside the dialog's left border if it has one, else up to a solid rule or a wide gap. The last sentence ending in `?` is the title, the rest is context.

Open questions go to the UI (`questions` messages, part of `/api/bootstrap`), into the orchestrator's snapshot ("Waiting for an answer: …, Options: 1) … 2) …") and, for tracked tasks, into a `[Vicar event]`, so the orchestrator does not need to read the screen. Agents that were already waiting when Vicar started are picked up from the fleet snapshot without an announcement.

An answer (`POST /api/questions/answer`, or `vicar answer <session> <n>`) re-reads the screen, checks that the options are still the ones the user saw, presses the arrow keys towards the chosen option, waits until the highlight is on it (up to about 2 s) and then presses Enter. If the highlight does not move, nothing is confirmed. Afterwards the status is checked again; a follow-up dialog becomes the new question.

The orchestrator's own pane is not one of your sessions, but its questions work the same way: `brain.js` reports while it waits, and the card appears in the orchestrator view.

## Tasks

When the orchestrator sends a prompt, a task is recorded (`data/tasks.json`). Status events move it through sent → working → done or blocked. Finishing a tracked task triggers a short orchestrator turn that reads the session and reports the result. Untracked agents get a template notice without a model call, unless you choose otherwise in *Settings → Notifications*.

## Voice

- **In:** an AudioWorklet downsamples the microphone to 16 kHz mono float32 and streams 100 ms chunks over the WebSocket. The server passes them to a child process (`voice/kroko-worker.js`) that runs the Kroko model with sherpa-onnx and answers with partial and final transcripts. The child keeps native inference off the web server's event loop and apart from the ONNX Runtime that Kokoro uses. Push-to-talk ends the stream with 1.6 s of padding so the streaming model emits the last word; hands-free submits on Kroko's own endpointing (0.9 s of trailing silence).
- **Models:** a Kroko `.data` file is a JSON header plus four length-prefixed blocks (encoder, decoder, joiner, tokens). Community models are not encrypted, so `voice/kroko-models.js` downloads one from Hugging Face and unpacks it into `data/voice/kroko/models/<lang>/`. Settings → Voice starts the download; progress goes out over the WebSocket. An external Kroko WebSocket server can be used instead (`voice.stt.krokoUrl`).
- **Out:** reply text is split into sentences as it streams in. Each sentence is synthesized by Kokoro on the server and sent as an int16 PCM frame; the browser schedules frames back to back. Barge-in cancels the queue on both sides.
- **Fallbacks:** the browser's Web Speech API (recognition) and speechSynthesis (voice).
- **Memory:** neither model loads at startup. They load when a browser connects (the WebSocket `open`), and each frees itself after `voice.unloadAfterMinutes` (default 15) without use: Kokoro disposes its ONNX sessions, the Kroko child process exits.

## Files in `data/`

| Path | Contents |
|---|---|
| `auth.json` | scrypt parameters, salt and the verifier hash |
| `vault.json` | AES-256-GCM box with machines and keys |
| `settings.json` | non-secret settings |
| `tasks.json` | recent delegated tasks |
| `memory/` | items, projects, journal, ledger |
| `tls/` | self-signed certificate |
| `run/` | SSH tunnel sockets |
| `voice/` | Unpacked Kroko models (`kroko/models/<lang>`), Kokoro cache |

The orchestrator agent's folder is `~/.cache/vicar/brain` on the machine it runs on (`VICAR_BRAIN_DIR` overrides it locally).
