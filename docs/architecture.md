# Architecture

```
 Browser (web/)                         Vicar server (src/)                         Machines
 ─────────────────                      ──────────────────────────                  ─────────────────
 Sidebar, views  ◄── JSON API ───────►  app.js  (routes, auth, wiring)
 Voice dock      ◄── WebSocket /ws ──►  hub.js  (events, audio, screens)
   mic 16 kHz ──────────────────────►   voice/pipeline.js ─► voice/kroko.js ─► kroko-worker (sherpa-onnx)
   speaker 24 kHz ◄─────────────────    voice/tts.js (Kokoro, ONNX)
                                        orchestrator/ ──── brains/ ─► claude -p / ACP agents (local or over SSH) / APIs
                                          tools.js ◄── bridge.js ◄── bin/vicar-mcp.js (for CLI brains)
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

`Orchestrator` serializes turns: what you say, and events such as "agent X finished your task", go into one queue. Each turn:

1. Builds a compact user message: the memory block (only if changed), a fleet snapshot (or "unchanged"), and your words.
2. Runs one brain turn, streaming text to the transcript and the voice pipeline sentence by sentence.
3. Executes tool calls through `ToolRunner`. Risky tools first ask you via a confirmation card and a spoken question.
4. Records the turn in the memory journal for credit assignment and reflection.

**Which brain.** By default (`orchestrator.brain = auto`) `agents.js` looks for Claude Code, Codex, OpenCode, Antigravity and Gemini CLI on the chosen machine (`orchestrator.host`), checks sign-in where the CLI can tell (`claude auth status`, `codex login status`) and starts the first usable one. No API key is involved; the agent uses its own sign-in. `hosts.js` abstracts where it runs:

- `LocalHost` spawns the CLI next to Vicar (with the usual per-user bin folders added to `PATH`) and hands it `bin/vicar-mcp.js` over stdio.
- `RemoteHost` runs it over the machine's existing ssh2 connection (`exec`), and requests an SSH remote forward from the server's `127.0.0.1:<random>` to `bridge.js`, which also serves MCP over HTTP. Claude Code gets that as an `http` MCP server in a private config file; ACP agents get it in `session/new` if they support MCP over HTTP.

Brains:

- **anthropic**: the Messages API with streaming, a manual tool loop, prompt caching, tool-result clearing (context editing), low effort by default and server-side refusal fallbacks.
- **openai**: any `/chat/completions` endpoint with streaming tool calls.
- **claude-code**: a persistent `claude -p --input-format stream-json` process with no built-in tools. It reaches Vicar's tools through `bin/vicar-mcp.js`, a stdio MCP server that forwards to an internal HTTP bridge on a private unix socket, with a per-process token.
- **acp**: the Agent Client Protocol over stdio (OpenCode, Antigravity, Gemini CLI, Codex and Claude Code adapters), with the same MCP bridge passed in `session/new`.

## Tasks

When the orchestrator sends a prompt, a task is recorded (`data/tasks.json`). Status events move it through sent → working → done or blocked. Finishing a tracked task triggers a short orchestrator turn that reads the session and reports the result. Untracked agents get a template notice without a model call, unless you choose otherwise in *Settings → Notifications*.

## Voice

- **In:** an AudioWorklet downsamples the microphone to 16 kHz mono float32 and streams 100 ms chunks over the WebSocket. The server passes them to a child process (`voice/kroko-worker.js`) that runs the Kroko model with sherpa-onnx and answers with partial and final transcripts. The child keeps native inference off the web server's event loop and apart from the ONNX Runtime that Kokoro uses. Push-to-talk ends the stream with 1.6 s of padding so the streaming model emits the last word; hands-free submits on Kroko's own endpointing (0.9 s of trailing silence).
- **Models:** a Kroko `.data` file is a JSON header plus four length-prefixed blocks (encoder, decoder, joiner, tokens). Community models are not encrypted, so `voice/kroko-models.js` downloads one from Hugging Face and unpacks it into `data/voice/kroko/models/<lang>/`. Settings → Voice starts the download; progress goes out over the WebSocket. An external Kroko WebSocket server can be used instead (`voice.stt.krokoUrl`).
- **Out:** reply text is split into sentences as it streams in. Each sentence is synthesized by Kokoro on the server and sent as an int16 PCM frame; the browser schedules frames back to back. Barge-in cancels the queue on both sides.
- **Fallbacks:** the browser's Web Speech API (recognition) and speechSynthesis (voice).

## Files in `data/`

| Path | Contents |
|---|---|
| `auth.json` | scrypt parameters, salt and the verifier hash |
| `vault.json` | AES-256-GCM box with machines, keys and API keys |
| `settings.json` | non-secret settings |
| `tasks.json` | recent delegated tasks |
| `memory/` | items, projects, journal, ledger |
| `tls/` | self-signed certificate |
| `run/` | the bridge socket and SSH tunnel sockets |
| `voice/` | Unpacked Kroko models (`kroko/models/<lang>`), Kokoro cache |
| `brain/` | working directory of a local CLI brain (on a remote server: `~/.cache/vicar/brain`) |
