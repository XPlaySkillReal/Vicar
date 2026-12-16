<h1 align="center">
  <img src=".github/assets/banner.svg" alt="Vicar: talk to all your coding agents" width="100%">
</h1>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#using-it">Using it</a> ·
  <a href="#supported-agents">Agents</a> ·
  <a href="#memory-and-self-improvement">Memory</a> ·
  <a href="#security">Security</a> ·
  <a href="#configuration">Configuration</a>
</p>

**Vicar is a voice-first command center for the coding agents you run in [herdr](https://herdr.dev).**

Claude Code in one pane, Codex in another, OpenCode on the build server, Antigravity CLI on your laptop: soon you spend your day hunting for the terminal that is waiting for you. Vicar puts every one of those sessions in a single web page, across as many machines as you like. Then you talk to it. One orchestrator agent listens, hands tasks to the right session, keeps track of them, and tells you, out loud, when something is done or needs you.

![The orchestrator view: all sessions on the left, the conversation in the middle, open questions and delegated tasks on the right](.github/assets/orchestrator.png)

<sub>All screenshots show invented demo data.</sub>

## What you get

| | |
|---|---|
| 🗂️ **All sessions, one sidebar** | Every agent from every herdr instance, local and over SSH, with its live status: working, needs you, done, idle. |
| 🎙️ **Talk to the orchestrator** | Hold the mic button (or Space) and say what you want. Replies are spoken back to you. |
| ⌨️ **Or go direct** | Click any session to see its terminal live and type to that agent yourself. |
| ✋ **Questions get answered** | When an agent stops for an approval, its question shows up as a card with its own options as buttons. |
| 🤖 **Any agent can orchestrate** | Claude Code, Codex, OpenCode, Antigravity CLI, pi, Copilot CLI, Cursor CLI and [many more](#supported-agents), signed in with your own account. No API keys, no adapters. |
| 🧠 **It learns** | A memory of your preferences, projects and workflows that improves from your corrections. Every change is listed and can be undone. |
| 🔒 **No plain-text secrets** | SSH keys and passwords live in a vault encrypted with a key derived from your password. |
| 🪶 **Cheap to run** | One compact command, trimmed screen reads, diffed snapshots, memory only when it is relevant. |

## How it works

![Your browser talks to the Vicar server, which connects to herdr on each machine. The orchestrator is itself an agent in a herdr pane.](.github/assets/architecture.svg)

Three things are worth knowing:

1. **herdr is the foundation.** It already runs your agents in panes and knows whether each one is working, done or blocked. Vicar connects to the herdr on every machine (local socket, its built-in SSH client, or your system `ssh`) and merges them into one list.
2. **The orchestrator is just another agent.** Vicar starts a coding agent you already use in a herdr workspace called *Vicar*, types your words into it, and reads what it does. It acts through one shell command, `vicar`. That is why every agent herdr knows works the same way.
3. **Speech stays at home.** [Kroko](https://huggingface.co/Banafo/Kroko-ASR) turns your voice into text and [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) speaks the replies, both on the machine Vicar runs on. Until the Kroko model is downloaded, your browser's recognizer fills in (which may use the browser vendor's cloud service).

### From your voice to a finished task

```mermaid
sequenceDiagram
    actor You
    participant V as Vicar
    participant O as Orchestrator agent
    participant W as Worker agent (Codex)

    You->>V: "Tell codex to test the rate limiter"
    Note over V: Kroko: speech to text
    V->>O: types your words plus what changed
    O->>V: vicar send api "Write unit tests for…"
    V->>W: prompt through herdr
    O->>V: vicar say "Codex is on it."
    V-->>You: spoken by Kokoro
    Note over W: works on its own
    W-->>V: herdr status: done
    V->>O: [Vicar event] the task finished
    O->>V: vicar read api
    O->>V: vicar say "Tests are in, all passing."
    V-->>You: spoken by Kokoro
```

More detail: [docs/architecture.md](docs/architecture.md).

## Quick start

You need **Node.js 20.11 or newer**, and **[herdr](https://herdr.dev) 0.9 or newer** on each machine whose agents you want to see.

```sh
git clone https://github.com/XPlaySkillReal/Vicar.git
cd Vicar
npm install
npm start
```

Then:

1. **Open `https://<your-server>:3077`** and set a password. Vicar uses a self-signed certificate, because browsers only allow the microphone on secure pages, so your browser warns once. You can also bring your own certificate (see [Configuration](#configuration)).
2. **Get the voice models.** Open *Settings → Voice*, pick the language you speak and click *Download*. The Kroko model (about 156 MB) is fetched once from Hugging Face. The Kokoro voice (about 330 MB) downloads on first use.
3. **Say something.** "What's everyone working on?" is a good start.

Prefer the command line? `npm run setup:voice -- --stt-lang de` downloads the German recognizer and the voice in one go. Kroko has models for English, German, French, Spanish, Italian, Dutch, Portuguese, Swedish, Turkish and Hebrew.

To run Vicar as a service, see [deploy/vicar.service](deploy/vicar.service).

## Using it

### Talk

| Mode | How it works |
|---|---|
| **Push to talk** | Hold the microphone button or Space while you speak. Let go, and Vicar answers. A tap instead of a hold keeps listening until the next tap. |
| **Hands-free** | Vicar listens continuously and replies whenever you pause. |

Talk over it to interrupt; Esc stops it.

Things you can say:

| You say | What happens |
|---|---|
| "What's everyone working on?" | Vicar looks at all sessions and sums them up. |
| "Start Claude in the shop project and have it fix the failing tests." | A new session starts with that task. |
| "Tell the codex agent to commit, then summarize the diff for me." | The task is sent, and you hear the result when it is done. |
| "Who needs my input? … Tell it yes." | You hear the open questions, and your answer is passed on. |
| "Remember that I always want pnpm, never npm." | It goes into Vicar's memory. |

**Risky actions need your yes.** Before interrupting or closing a session, running a command, or answering an agent when you did not just say what to pick, Vicar asks first. Say "yes" or "no", or click. Only a plain yes runs it ("yes, go ahead"). A yes with anything more ("ok, but first run the tests") runs nothing and goes to the orchestrator as your next message.

### Look for yourself

Click a session in the sidebar to see its terminal live. Switch between the current screen and the scrollback history, send it a message, or press keys like Enter, Esc, Ctrl+C, arrows or 1, 2, 3. No orchestrator involved. Click *Orchestrator* at the top of the sidebar to get back.

![A single session: its live terminal, the question it asks with one button per option, a message box and key buttons](.github/assets/session.png)

### When an agent asks something

herdr marks an agent as *blocked* when it waits for you: a permission to run a command, a folder-trust question, or a multiple-choice question of its own. Vicar reads the question from the screen, shows it in *Needs you* and above that session's terminal, and says it out loud. When the agent works on a task the orchestrator gave it, the orchestrator tells you instead and answers once you decide: "allow it once", "take the second one".

Choosing an option works like doing it by hand, with a safety check at every step. Vicar never picks an option on its own.

```mermaid
flowchart TD
    A["Agent is blocked:<br/>Vicar reads its screen"] --> B{"A list of options?"}
    B -- no --> E["Screen excerpt and<br/>a way to the terminal"]
    B -- yes --> D["Card with buttons,<br/>question spoken aloud"]
    D -- you decide --> G{"Same options<br/>still shown?"}
    G -- yes --> H["Arrow keys move the highlight"]
    H --> I{"Highlight on<br/>your choice?"}
    I -- yes --> J["Enter"]
    G -- no --> X["Nothing is confirmed"]
    I -- no --> X
```

Tested with Claude Code, Antigravity CLI and OpenCode. Other agents whose menus use a `❯` / `›` / `>` pointer, or a button row like OpenCode's, work the same way.

### Add machines

The herdr on the Vicar server shows up by itself. For other machines, go to *Settings → Machines → Add machine*:

| Type | How it connects | Credentials |
|---|---|---|
| **SSH** (built in) | Vicar's own SSH client. You confirm the server's host key fingerprint on first connect, like with `ssh`. | Easiest is *A Vicar key*: Vicar makes a key pair and shows you one line to paste on the remote machine. A private key, password or your SSH agent work too. |
| **System ssh** | Your `ssh` command, with `~/.ssh/config`, agent, ProxyJump and so on, like `herdr --remote`. | Vicar stores none. |
| **This server** | Another herdr session on the same machine. | None. |

### English and German

*Settings → Appearance → Language* switches all of Vicar: interface, spoken notices and questions, speech recognition, the language the orchestrator replies in, and what counts as yes or no. German needs the German Kroko model (*Settings → Voice*); until it is downloaded the browser recognizes your speech. Kokoro speaks English only, so German is spoken by the browser's voice.

### Six themes

From warm dark to high contrast.

![The same view in the six themes Vestry, Parchment, Nocturne, Phosphor, Slate and Contrast](.github/assets/themes.png)

## The orchestrator

Whatever you say is typed into the orchestrator agent; it answers and acts through one shell command:

```sh
vicar sessions                      # all agent sessions on all machines
vicar read <session>                # recent output of one of them
vicar send <session> "<prompt>"     # hand it a task
vicar start <kind> <folder>         # start a new agent
vicar say "<reply>"                 # speak to you
```

Vicar puts that command into the agent's own folder (`~/.cache/vicar/brain`) together with its instructions (`AGENTS.md`, plus `CLAUDE.md` and `GEMINI.md` pointing to it). You can open its terminal any time (*Terminal* at the top of the orchestrator view) and talk to it directly.

Out of the box it is set to *Automatic*: the agent that machine already uses most, otherwise the first one installed. In *Settings → Orchestrator* you can pick one yourself, add start options (for example `--model haiku`), or let it run on one of your servers.

| Where it runs | What you need |
|---|---|
| Where Vicar runs | The agent installed and signed in there |
| On a server | Connected with Vicar's built-in SSH (not *System ssh*), the agent installed and signed in there, and `curl` |

On a server, the `vicar` command reaches Vicar through a port forward on that same SSH connection; nothing is opened to the network.

The orchestrator agent keeps its usual tools, and its own permission rules apply. Vicar tells it to use only the `vicar` command and, where the agent allows it, pre-approves exactly that command. If the agent still stops at a permission question of its own, Vicar shows the question with its options, waits, and goes on as soon as you answer.

## Supported agents

Every agent works as a session you see and control, and **every one of these can also be the orchestrator**. Tested live in that role: Claude Code, OpenCode and Antigravity CLI. The others follow their published documentation. Gemini CLI is not supported.

<details>
<summary><b>Full list</b>, with how each one is allowed to run <code>vicar</code> without asking</summary>

<br>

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

Settings files are written only into the orchestrator's own folder, never into your projects.

</details>

## How it keeps token use low

An orchestrator that reads terminals all day can burn through tokens. Vicar follows the context-engineering advice Anthropic published for production agents ([Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)):

| Technique | What it means |
|---|---|
| **One small command** | Token-efficient results. `vicar read` returns cleaned, trimmed output, not raw terminal bytes. |
| **Diffed fleet snapshot** | Unchanged since last time? The model gets one line instead of the whole list. |
| **Memory on demand** | Only your short core preferences are always present, and only once per conversation. Projects and playbooks come in when your request mentions them. |
| **Short messages** | Instructions are read once from `AGENTS.md`; each message carries only what changed. *New conversation* starts the agent fresh. |
| **Agents do the work** | The orchestrator delegates with clear, self-contained instructions and waits for status events instead of polling. |
| **Summaries when they matter** | By default only results of tasks it dispatched are summarized. Other agents finishing get a short notice, with no model call. |

## Memory and self-improvement

Vicar's memory holds preferences and rules (always in mind, under a hard size budget), playbooks (workflows it picked up), notes, a project atlas learned from your sessions, and a journal of turns. It improves from evidence, not guesses:

```mermaid
flowchart TD
    S["Signals: corrections, 'remember…',<br/>declined or failed actions, repeats"] -- enough of them, and you are idle --> R["Reflection: at most 2 proposals,<br/>each with a quote"]
    R --> G{"Safety gate"}
    G -- rejected --> X["Dropped"]
    G -- passes --> C["On trial"]
    C -- helps twice --> P["Kept"]
    C -- hurts or unused --> Z["Archived"]
    P -- hurts or unused --> Z
```

The gate rejects proposals without evidence, with secrets, or that would weaken safety. You can switch learning to *Ask first* or *Off*, and undo anything in *Memory → Recent changes*. Details: [docs/memory.md](docs/memory.md).

<details>
<summary>What the Memory page looks like</summary>

<br>

![The Memory page with preferences, rules, a playbook and a note](.github/assets/memory.png)

</details>

## Security

> [!IMPORTANT]
> Vicar can type into every coding agent you run, on every machine you connect. Treat access to it like SSH access to those machines. If you expose it beyond your LAN, put it behind a VPN or an authenticating reverse proxy as well.

One password protects everything:

```mermaid
flowchart LR
    P["Your password"] -- scrypt --> K["64 bytes"]
    K -- first half --> V["Vault key<br/>(only in memory)"]
    K -- second half --> A["Auth key"]
    V -- AES-256-GCM --> F[("vault.json<br/>SSH keys, passwords,<br/>machines, host keys")]
    A -- SHA-256 --> H[("auth.json<br/>only checks<br/>your password")]
```

- **Nothing secret on disk in plain text.** Neither the password nor the vault key is ever written. Vicar starts locked and unlocks when you sign in.
- **Sign-in sessions** are random tokens held in memory, in `HttpOnly; SameSite=Strict` cookies (plus `Secure` over HTTPS), with login rate limiting. State-changing requests and WebSockets must come from the same origin.
- **The orchestrator's command is token-protected.** `vicar` talks to Vicar on `127.0.0.1` only, with a random token kept in a `0600` file; it changes every time Vicar starts. Risky actions still need your yes.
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

**Forgot the password?** `npx vicar reset-password` deletes the password and the vault. Saved machines and keys are lost then; memory and settings stay.

## Requirements and footprint

Node.js 20.11+, herdr 0.9+, and a coding agent signed in where the orchestrator runs (plus `curl` if that is a server).

| Speech model | Download | RAM | Speed |
|---|---|---|---|
| Kroko (speech to text) | about 156 MB | about 300 MB | several times faster than real time on 2 CPU cores |
| Kokoro (voice), full precision | about 330 MB | about 900 MB | about twice as fast as real time on 3 CPU cores |
| Kokoro (voice), *Compact* | smaller | about 500 MB | slower |

Speech recognition runs on Linux, macOS and Windows (x64 and arm64) through sherpa-onnx's prebuilt packages. Both models load only when you open Vicar in a browser, and are freed again after 15 minutes without speech (*Settings → Voice*), so an idle Vicar stays small.

## Development

```sh
npm test          # unit and integration tests (vault, auth, herdr protocol, SSH, orchestrator, memory, speech)
npm run check     # syntax check of every file
npm run dev       # restart on changes
```

The code is plain Node.js ES modules on the server and plain ES modules in the browser, with no build step.

```text
Vicar/
├── bin/                 vicar (start, reset-password) and the CLI the orchestrator runs
├── src/
│   ├── herdr/           sockets and SSH to herdr, the fleet, reading questions
│   ├── orchestrator/    the orchestrator agent, its tools and tasks
│   ├── memory/          memory, safety gate, reflection
│   ├── voice/           Kroko and Kokoro
│   ├── http/            a small HTTP server and router
│   └── app.js           wires everything together
├── web/                 the browser app
├── test/                node:test suites with a fake herdr
└── docs/                architecture, memory, security
```

New interface text goes through `tr()` (`web/js/i18n.js`) with its German entry in `web/js/de.js`; `npm test` fails if one is missing. Architecture overview: [docs/architecture.md](docs/architecture.md).

## Licenses

Vicar is [MIT licensed](LICENSE). It downloads, but does not ship, these models, and uses these libraries:

- [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) voice model: Apache 2.0, run through [kokoro-js](https://www.npmjs.com/package/kokoro-js).
- [Kroko ASR](https://huggingface.co/Banafo/Kroko-ASR) community models: CC BY-SA 4.0 by Banafo ([kroko-onnx](https://github.com/kroko-ai/kroko-onnx)). Vicar unpacks the model file into its ONNX parts and runs them with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache 2.0).
- [ONNX Runtime](https://github.com/microsoft/onnxruntime): MIT.
