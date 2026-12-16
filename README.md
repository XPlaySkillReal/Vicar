# Vicar

**A voice-first command center for the coding agents you run in [herdr](https://herdr.dev).**

Claude Code in one pane, Codex in another, OpenCode on the build server, Antigravity CLI on your laptop: Vicar puts every one of those sessions in a single web page, across as many machines as you like. Then you talk to it. One orchestrator agent listens, delegates tasks to the right session, keeps track of them, and tells you, out loud, when something is done or needs you.

- **All sessions, one sidebar.** Every agent from every herdr instance (local and over SSH) with its live status: working, needs you, done, idle.
- **Talk to the orchestrator.** Hold the mic button (or Space), say what you want. Speech recognition is Kroko, running wherever Vicar runs: on your server, or on your own PC. Replies are spoken by Kokoro, a small open voice model. No audio leaves your machine.
- **Or go direct.** Click any session to see its terminal live and type to that agent yourself. No orchestrator involved.
- **Questions get answered.** When an agent stops for an approval or a question, Vicar reads it off the screen and shows it as a card with the agent's own options as buttons. It also says it out loud, so you can just answer: "allow it once".
- **Any agent can be the orchestrator.** The orchestrator is itself a herdr session running the agent you pick (Claude Code, Codex, OpenCode, Antigravity CLI, pi, Copilot CLI, Cursor CLI and [many more](#supported-agents)), signed in with your own account. No API keys, no adapters.
- **Cheap to run.** The orchestrator is built for low token use: one compact command for everything, trimmed screen reads, diffed fleet snapshots and memory only when it is relevant.
- **It learns.** A memory of your preferences, projects and workflows that improves itself from your corrections. Every change is listed, explained, and can be undone.
- **No plain-text secrets.** SSH keys and passwords live in a vault encrypted with a key derived from your password. The password itself is never stored.
- **Six themes**, from warm dark to high contrast.

## Quick start

You need Node.js 20.11 or newer and [herdr](https://herdr.dev) 0.9 or newer on each machine whose agents you want to see.

```sh
git clone https://github.com/XPlaySkillReal/Vicar.git
cd Vicar
npm install
npm start
```

Open `https://<your-server>:3077`. The first visit asks you to set a password. Vicar uses a self-signed certificate, because browsers only allow the microphone on secure pages, so your browser warns once. You can also bring your own certificate (see [Configuration](#configuration)).

**Voice models.** Open *Settings → Voice*, pick the language you speak and click *Download*. The Kroko model (about 156 MB) is fetched once from Hugging Face and runs on the machine Vicar runs on, whether that is a Linux server or your Windows, macOS or Linux PC. The Kokoro voice (about 330 MB) downloads on first use. Kroko has models for English, German, French, Spanish, Italian, Dutch, Portuguese, Swedish, Turkish and Hebrew.

Prefer the command line? `npm run setup:voice -- --stt-lang de` downloads the German recognizer and the voice in one go.

## Using it

**The orchestrator is an agent in herdr.** Vicar starts a coding agent you already use and are signed in to, in a herdr workspace called *Vicar*, in its own folder (`~/.cache/vicar/brain`). Whatever you say is typed into it; it answers and acts through one shell command, `vicar` (`vicar sessions`, `vicar send`, `vicar start`, `vicar say`, …), which Vicar puts in that folder together with its instructions (`AGENTS.md`, plus `CLAUDE.md` and `GEMINI.md` pointing to it). Because Vicar only types and reads like you would, every agent herdr knows works the same way. You can open its terminal any time (*Terminal* at the top of the orchestrator view) and talk to it directly.

Out of the box it is set to *Automatic*: the agent that machine already uses most, otherwise the first one installed (Claude Code, Codex, OpenCode, Antigravity CLI, pi, …). In *Settings → Orchestrator* you can pick one yourself, add start options (for example `--model haiku`), or let it run on one of your servers.

| Where it runs | What you need |
|---|---|
| Where Vicar runs | The agent installed and signed in there |
| On a server | Connected with Vicar's built-in SSH (not *System ssh*), the agent installed and signed in there, and `curl` |

On a server, the `vicar` command reaches Vicar through a port forward on that same SSH connection; nothing is opened to the network.

The orchestrator agent keeps its usual tools, and its harness's own permission rules apply. Vicar tells it to use only the `vicar` command and, where the agent allows it, pre-approves exactly that command (see below). If the agent still stops at a permission question of its own, Vicar shows the question with its options, waits, and goes on as soon as you answer.

### When an agent asks something

herdr marks an agent as *blocked* when it waits for you: a permission to run a command, a folder-trust question, or a multiple-choice question of its own. Vicar then reads what it asks from the screen and shows it in *Needs you*, and above that session's terminal, with the agent's options as buttons. It also says it out loud. When the agent works on a task the orchestrator gave it, the orchestrator tells you instead and answers for you once you decide: "allow it once", "take the second one".

Choosing an option works like doing it by hand: Vicar moves the highlight with the arrow keys, checks on the screen that the right option is highlighted, and only then presses Enter. Vicar never picks an option on its own. Dialogs it cannot read as a list (for example a free-text answer) show the bottom of the screen and a way to the terminal. Tested with Claude Code, Antigravity CLI and OpenCode; other agents whose menus use a `❯` / `›` / `>` pointer, or a button row like OpenCode's, work the same way.

### Supported agents

Every agent works as a session you see and control, and every one of these can also be the orchestrator. The last column says how Vicar lets the orchestrator run `vicar` without asking; everything else keeps the agent's own rules.

| Agent | herdr kind | Command | `vicar` pre-approved by |
|---|---|---|---|
| Claude Code | `claude` | `claude` | `--allowedTools "Bash(<folder>/vicar:*)"` |
| Codex | `codex` | `codex` | its `workspace-write` sandbox without prompts |
| OpenCode | `opencode` | `opencode` | `opencode.json` (other shell commands ask) |
| Antigravity CLI | `agy` | `agy` | session-only `--settings` rule `command(<folder>/vicar)` |
| pi, oh-my-pi | `pi`, `omp` | `pi`, `omp` | no permission prompts |
| GitHub Copilot CLI | `copilot` | `copilot` | `--allow-tool "shell(<folder>/vicar:*)"` |
| Cursor CLI | `cursor` | `cursor-agent` | `.cursor/cli.json` |
| Qwen Code | `qwen` | `qwen` | `--allowed-tools "Bash(<folder>/vicar *)"` |
| Amp | `amp` | `amp` | `.amp/settings.json` |
| Factory Droid | `droid` | `droid` | `.factory/settings.json` (`commandAllowlist`) |
| Kilo CLI | `kilo` | `kilo` | `.kilo/kilo.json` |
| Letta Code | `letta` | `letta` | `.letta/settings.json` |
| Qoder CLI | `qodercli` | `qodercli` | `.qoder/settings.json` |
| Devin CLI | `devin` | `devin` | `.devin/config.json` |
| Hermes Agent | `hermes` | `hermes` | only asks for dangerous commands |
| Kimi Code, Kiro CLI, Grok Build, Cline CLI, Mastra Code, Maki, Muse Code | `kimi`, `kiro`, `grok`, `cline`, `mastracode`, `maki`, `muse` | `kimi`, `kiro-cli`, `grok`, `cline`, `mastracode`, `maki`, `muse` | asks once in its terminal (choose "allow for this session") |

Settings files are written only into the orchestrator's own folder, never into your projects. Tested live as the orchestrator: Claude Code, OpenCode and Antigravity CLI. The others follow their published documentation. Gemini CLI is not supported.

**Add machines.** The herdr on the Vicar server shows up by itself. For other machines, go to *Settings → Machines → Add machine*:

- **SSH** is the built-in client. The easiest login is *A Vicar key*: Vicar generates a key pair and shows you one line to paste on the remote machine. On first connect it shows the server's host key fingerprint for you to confirm, like `ssh` does.
- **System ssh** uses the `ssh` command with your `~/.ssh/config`, agent, ProxyJump and so on, like `herdr --remote`. Vicar stores no credentials for these.
- **This server** adds another herdr session on the same machine.

**Talk.** Hold the microphone button, or hold Space, while you speak. Let go, and Vicar answers. Tap instead of holding to keep listening until the next tap. In *Hands-free* mode Vicar listens continuously and replies whenever you pause. Talk over it to interrupt; Esc stops it.

Things you can say:

- "What's everyone working on?"
- "Start Claude in the shop project and have it fix the failing tests."
- "Tell the codex agent to commit, then summarize the diff for me."
- "Who needs my input? … Tell it yes."
- "Remember that I always want pnpm, never npm."

Before risky actions (interrupting, closing a session, running a command, or answering an agent when you did not just say what to pick) Vicar asks first. Say "yes" or "no", or click.

**Look yourself.** Click a session in the sidebar to see its terminal live, switch between the current screen and scrollback history, send it a message, or press keys like Enter, Esc, Ctrl+C, 1, 2, 3. Click *Orchestrator* at the top of the sidebar to get back.

## How it keeps token use low

An orchestrator that reads terminals all day can burn through tokens. Vicar follows the context-engineering advice Anthropic published for production agents ([Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)):

- **One small command** with token-efficient results. `vicar read` returns cleaned, trimmed output, not raw terminal bytes.
- **A fleet snapshot per turn, diffed.** Unchanged since last time? The model gets one line instead of the whole list.
- **Memory on demand.** Only your short core preferences are always present, and only once per conversation. Projects and playbooks are pulled in when your request mentions them.
- **Short messages.** Instructions are read once from `AGENTS.md`; each message carries only what changed. The agent's own context management (compaction) handles long conversations, and *New conversation* starts it fresh.
- **Agents do the work.** The orchestrator delegates with clear, self-contained instructions and waits for status events instead of polling.
- **Summaries only when they matter.** By default the orchestrator only reports results of tasks it dispatched; other agents finishing get a short notice, with no model call.

## Memory and self-improvement

Vicar's memory is its own design: preferences and rules (always in mind, under a hard size budget), playbooks (workflows it picked up), notes, a project atlas learned from your sessions, and a journal of turns.

It improves from evidence, not guesses. Corrections ("no, I meant…"), explicit requests ("remember…"), declined actions, failed tools and repeated workflows raise a *salience* score. Past a threshold, and when you are idle, the orchestrator agent reviews the journal in a quiet maintenance message and proposes at most two changes, each with quoted evidence. Every change is gated (no secrets, no instructions that weaken safety), new items start on trial, items that keep helping are promoted, and unhelpful or stale ones fade out. You can switch learning to *Ask first* or *Off*, and undo anything in *Memory → Recent changes*. Details: [docs/memory.md](docs/memory.md).

## Security

- **One password.** It's run through scrypt to derive two keys: one encrypts the vault (AES-256-GCM), the other is only verified. Neither the password nor the vault key is ever written to disk. Vicar starts locked and unlocks when you sign in.
- **What's in the vault:** SSH private keys, passphrases, passwords and the Vicar key pair. Host fingerprints and machine addresses are in there too.
- **Sign-in sessions** are random tokens held in memory, in `HttpOnly; SameSite=Strict` cookies (plus `Secure` over HTTPS), with login rate limiting. State-changing requests and WebSockets must come from the same origin.
- **The orchestrator's command is token-protected.** `vicar` talks to Vicar on `127.0.0.1` only, with a random token kept in a `0600` file in the orchestrator's folder; it changes every time Vicar starts. Risky actions still need your yes.
- **Strict CSP**, no third-party scripts, no CDN, no telemetry.

More in [docs/security.md](docs/security.md).

## Configuration

Settings live in `data/settings.json`, and most can be changed in the web UI. Environment variables:

| Variable | Default | |
|---|---|---|
| `VICAR_PORT` / `VICAR_HOST` | `3077` / `0.0.0.0` | Listen address |
| `VICAR_TLS` | on | `off` for plain HTTP behind a TLS reverse proxy |
| `VICAR_TLS_CERT` / `VICAR_TLS_KEY` | self-signed | Your own certificate files |
| `VICAR_DATA_DIR` | `./data` | Vault, settings, memory, models |
| `VICAR_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `VICAR_HERDR_SESSION` | default session | Named herdr session on this machine (`herdr --session <name>`) |
| `VICAR_BRAIN_DIR` | `~/.cache/vicar/brain` | The orchestrator agent's folder on this machine |

Forgot the password? `npx vicar reset-password` deletes the password and the vault. Saved machines and keys are lost then; memory and settings stay.

To run Vicar as a service, see [deploy/vicar.service](deploy/vicar.service).

## Requirements and footprint

- Node.js 20.11+, herdr 0.9+, and a coding agent signed in where the orchestrator runs (plus `curl` if that is a server).
- Speech recognition runs on Linux, macOS and Windows (x64 and arm64) through sherpa-onnx's prebuilt packages. A loaded Kroko model takes about 300 MB of RAM and recognizes speech several times faster than real time on two CPU cores.
- Kokoro needs about 900 MB of RAM in full precision (or about 500 MB in *Compact* mode) and speaks about twice as fast as real time on three CPU cores.
- Both models load only when you open Vicar in a browser, and are freed again after 15 minutes without speech (*Settings → Voice*), so an idle Vicar stays small.

## Development

```sh
npm test          # unit and integration tests (vault, auth, herdr protocol, SSH, orchestrator, memory, speech)
npm run check     # syntax check of every file
npm run dev       # restart on changes
```

The code is plain Node.js ES modules on the server and plain ES modules in the browser, with no build step. Architecture overview: [docs/architecture.md](docs/architecture.md).

## Licenses

Vicar is MIT licensed. It downloads, but does not ship, these models, and uses these libraries:

- [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) voice model: Apache 2.0, run through [kokoro-js](https://www.npmjs.com/package/kokoro-js).
- [Kroko ASR](https://huggingface.co/Banafo/Kroko-ASR) community models: CC BY-SA 4.0 by Banafo ([kroko-onnx](https://github.com/kroko-ai/kroko-onnx)). Vicar unpacks the model file into its ONNX parts and runs them with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache 2.0).
- [ONNX Runtime](https://github.com/microsoft/onnxruntime): MIT.
