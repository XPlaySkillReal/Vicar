<h1 align="center">
  <img src=".github/assets/banner.svg" alt="Vicar: talk to all your coding agents" width="100%">
</h1>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#using-it">Using it</a> ·
  <a href="#orchestrator-and-agents">Agents</a> ·
  <a href="#memory-and-security">Memory & security</a> ·
  <a href="#configuration">Configuration</a>
</p>

**Vicar is a voice-first command center for the coding agents you run in [herdr](https://herdr.dev).** Every session on every machine shows up in one web page. You talk to one orchestrator, which hands out tasks, keeps track of them and tells you out loud when something is done or needs you.

![The orchestrator view: sessions on the left, the conversation in the middle, open questions and tasks on the right](.github/assets/orchestrator.png)

- **All sessions in one place**, local and over SSH, with live status.
- **Talk or type**, to the orchestrator or straight into any agent's terminal.
- **Questions become buttons** when an agent waits for an approval or an answer.
- **Any agent can orchestrate**, signed in with your own account. No API keys.
- **Better prompts, if you want them:** the Souffleur turns rough ideas and delegated tasks into clear instructions for Claude.
- **Speech runs on your hardware**, secrets are encrypted, and Vicar learns your preferences.

## Quick start

You need Node.js 20.11+ and [herdr](https://herdr.dev) 0.9+ on each machine whose agents you want to see.

```sh
git clone https://github.com/XPlaySkillReal/Vicar.git
cd Vicar
npm install
npm start
```

Open `https://<your-server>:3077` and set a password. The page asks for the setup code that Vicar prints when it starts (or `npx vicar setup-code`). Your browser warns once about the self-signed certificate (the microphone needs HTTPS). Then download a speech model under *Settings → Voice*. To run Vicar as a service, see [deploy/vicar.service](deploy/vicar.service).

**As a Linux app:** build it once with `scripts/build-desktop.sh`, then install it on your PC with one command over SSH; see [desktop/README.md](desktop/README.md).

## How it works

![Your browser talks to the Vicar server, which connects to herdr on each machine. The orchestrator is itself an agent in a herdr pane.](.github/assets/architecture.svg)

herdr runs your agents and knows their status; Vicar merges all your herdr servers into one list. The orchestrator is itself an ordinary agent in a herdr pane: Vicar types your words into it, and it acts through the `vicar` command. [Kroko](https://huggingface.co/Banafo/Kroko-ASR) turns speech into text and [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) speaks the replies. More in [docs/architecture.md](docs/architecture.md).

<details>
<summary>A request, step by step</summary>

```mermaid
sequenceDiagram
    actor You
    participant V as Vicar
    participant O as Orchestrator agent
    participant W as Worker agent

    You->>V: "Tell codex to test the rate limiter"
    V->>O: your words as text
    O->>V: vicar send api "Write unit tests for…"
    V->>W: prompt through herdr
    O->>V: vicar say "Codex is on it."
    V-->>You: spoken
    W-->>V: status: done
    V->>O: the task finished
    O->>V: vicar read api, then vicar say
    V-->>You: "Tests are in, all passing."
```

</details>

## Using it

**Talk.** Hold the mic button or Space while you speak, or switch to *Hands-free*. What you said lands in the message box when you let go, to check and send; only hands-free sends by itself when you pause. The microphone in a session's view fills that agent's message box. Talk over Vicar to interrupt; Esc stops it. Try:

> "What's everyone working on?" · "Start Claude in the shop project and have it fix the failing tests." · "Who needs my input?" · "Remember that I always want pnpm."

Before risky actions (interrupting, closing, running a command) Vicar asks. Only a plain yes runs them; "ok, but first…" goes to the orchestrator instead.

**Rename a session** with the pencil in its header, or next to it in the list: Claude reads the agent's last reply and gives the session a short name such as `login-redirect-fix`.

**Delete a session** with the bin in its header, or next to it in the list. Vicar asks first; files stay as they are.

**Prompt cache.** For Claude Code, every session and the orchestrator show whether the prompt cache is still warm, as measured by Vicar. Before a message goes to an orchestrator with a cold cache, Vicar asks whether you would rather start a new session. The orchestrator does the same before it gives a task to a session whose cache is cold.

**Start an agent yourself** with the + next to *Sessions*: folder, machine, agent and, if you like, a first task. It works without the orchestrator.

**Delegated tasks** show what became of them: the agent's last answer, how long it took, and a filter for what is still open.

**Quiet hours** (*Settings → Notifications*) keep Vicar's voice, phones and browser notifications silent at night; questions that wait for you can still come through.

**Ctrl+F** finds a session or an action by a few letters; **Ctrl+G** jumps to the next session that waits for you or has an answer you have not read. Both work while you type.

**Scheduled tasks** (*Settings → Scheduled tasks*) give an agent a task at a set time, such as running the tests every morning and reporting. Each runs at most once a day, and never while its last run is still busy.

**Plan by talking.** Tell Vicar "run the tests tonight at ten", "when the build server is back, check the deploy" or "remind me in two hours". It plans one of its own commands for a time, again and again, when a machine or any address is reachable (or gone), or when an agent is done. Vicar waits without model calls; the plans are listed next to the conversation and in *Settings → Scheduled tasks*, where you can cancel them.

**Chain tasks yourself.** *When an agent is done…*, below the planned tasks, starts a new agent or sends a prompt to a session once another agent has finished. A step can follow another planned step.

**A copy of the project per agent.** Tick *Work in its own copy of the project* under *New session* (or say so to Vicar) and the agent gets a git worktree with a branch of its own, in `<project>-worktrees/` next to the project. Deleting the session removes the copy; one with changes that are not committed stays, and so do commits, on their branch. Vicar warns you when two agents work in the same checkout.

**History** finds earlier tasks with their answers, your conversations with Vicar, and every command it ran for you.

**Go direct.** Click a session to see its terminal live, send it a message or press keys. *Changes* shows what git says about its folder: changed files with their diffs, and the last commits. Click a line to comment on it, and send all comments to the agent as one message; or commit, or discard a file's changes (they stay in the git stash). A session with an answer you have not read is marked *New* until you open it, on all your devices.

**Type into a session directly.** The *herdr* tab of a session is its terminal itself: every key you press goes straight into it.

**Answer questions.** When an agent is blocked, Vicar reads the question off the screen, says it, and shows the options as buttons. It never picks one on its own.

**Choose the default** agent, model and effort level for new sessions under *Settings → New sessions*. It applies whenever you name none ("start Claude in the shop project"); "with Opus on high" wins for that session. This works for every supported agent; for Cursor, Devin and Letta the level is part of the model's name.

**Improve prompts** with the *Souffleur*, the prompter of the theatre. Its workshop turns a rough idea into a prompt and shows which rules it applied, which it left out and why. If something important is unclear, it asks you, with answers to pick from. Refine the prompt by hand or by saying what should change; a question about it gets an answer and leaves it as it is. Every version stays in the library.

- **The switch** next to *Souffleur* in the sidebar (and in the ⋯ menu of the orchestrator view) sends the orchestrator's tasks for Claude sessions through the same rules first. It is off by default, and off changes nothing. Short nudges, commands and tasks that are clear already go out as they are. If improving fails or takes over 25 seconds, the task goes out as written and Vicar says so. A task that cannot be done sensibly without an answer from you is held back, and the orchestrator asks you first.
- **Notes** about your projects and setup come along when a prompt is about them. Import and export as Markdown.
- **Learned** rules are suggested from your edits, ratings and instructions, and used only once you approve them.
- **Sent tasks** shows what the orchestrator wrote and what was sent, to compare, rate or correct.

It runs `claude -p` with your own Claude Code sign-in on the orchestrator's machine and counts towards your usage limits. What you type into a session yourself is never changed.

**Add machines** under *Settings → Machines*; the herdr on the Vicar server is there already.

| Type | Connects with | Credentials |
|---|---|---|
| **SSH** | Vicar's own client; you confirm the host key once | a Vicar key (easiest), private key, password or SSH agent |
| **System ssh** | your `ssh` command and `~/.ssh/config` | none stored |
| **This server** | another herdr session on the same machine | none |

**Machines without an agent of their own.** herdr with its agents on each machine is the normal way. For a machine where you do not want to install or sign in anything, `vicar remote` on the Vicar server sets up another one: Claude Code or Codex runs on the Vicar server with the sign-in there, and its commands and file changes go to that machine over SSH. It then shows up like every other machine. *Settings → Machines → Add machine without herdr* does the same in the browser. The server needs Linux with user namespaces, and the machine bash and GNU coreutils:

```sh
node bin/vicar.js remote key shop      # allow this key there
cat shop-host-keys | node bin/vicar.js remote add shop <address> --user deploy
node bin/vicar.js remote test shop /srv/shop
```

**Language.** English or German (*Settings → Appearance*). German speech is recognized by Kroko once its model is downloaded (a fast and an accurate model, *Settings → Voice*) and spoken by Supertonic 3, a small voice model with ten voices (145 MB), fetched when you switch to German. Six themes are included.

<details>
<summary>More screenshots: a single session, themes, memory</summary>

<br>

![A session with its live terminal and the question it asks, one button per option](.github/assets/session.png)

![The six themes: Vestry, Parchment, Nocturne, Phosphor, Slate and Contrast](.github/assets/themes.png)

![The Memory page with preferences, rules, a playbook and a note](.github/assets/memory.png)

<sub>All screenshots show invented demo data.</sub>

</details>

<details>
<summary>How answering a question stays safe</summary>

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

Tested with Claude Code, Antigravity CLI and OpenCode. Menus with a `❯` / `›` / `>` pointer or an OpenCode-style button row work the same way.

</details>

## Orchestrator and agents

By default Vicar picks the agent a machine already uses most. Change it under *Settings → Orchestrator*, where you can also add start options or run it on a server (needs Vicar's built-in SSH, the signed-in agent and `curl` there). Its terminal is one click away.

Every agent works as a session, and each one below can also orchestrate. Where the agent allows it, Vicar pre-approves exactly the `vicar` command; everything else keeps the agent's own permission rules.

<details>
<summary><b>Supported agents</b> (tested live as orchestrator: Claude Code, OpenCode, Antigravity CLI)</summary>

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

Settings files are written only into the orchestrator's own folder, never into your projects. Gemini CLI is not supported.

</details>

## Memory and security

> [!IMPORTANT]
> Vicar can type into every agent on every connected machine. Treat access to it like SSH access, and put it behind a VPN or authenticating proxy if you expose it beyond your LAN.

- **Memory** holds preferences, rules, workflows and projects. After a conversation Vicar looks back at it and keeps what helps next time, such as a name it kept mishearing; every change is gated, listed and undoable, and learning can be set to *Ask first* or *Off*. See [docs/memory.md](docs/memory.md).
- **Secrets** sit in a vault encrypted with a key derived from your password, which is never stored. No telemetry, no third-party scripts. See [docs/security.md](docs/security.md).
- **Second brain:** longer notes Vicar writes and links itself, in Markdown files you can also open with Obsidian (`data/notes`). Only titles that fit your words are shown to it; it opens a note, or one section, when it needs it.
- **Token use** stays low: one compact command, diffed status snapshots, memory only when relevant, notes only on demand, no polling ([why](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)).

<details>
<summary>Diagrams: how Vicar learns and how secrets are protected</summary>

```mermaid
flowchart TD
    S["All turns of the conversation"] -- once it is quiet --> R["Review by a model of its own:<br/>a few changes, each quoting you"]
    R --> G{"Quote real?<br/>Safety gate"}
    G -- rejected --> X["Dropped"]
    G -- passes --> C["On trial"]
    C -- helps --> P["Kept"]
    C -- hurts or unused --> Z["Archived"]
    P -- hurts or unused --> Z
```

```mermaid
flowchart LR
    P["Your password"] -- scrypt --> K["64 bytes"]
    K -- first half --> V["Vault key<br/>(only in memory)"]
    K -- second half --> A["Auth key"]
    V -- AES-256-GCM --> F[("vault.json<br/>SSH keys, passwords,<br/>machines, host keys")]
    A -- SHA-256 --> H[("auth.json<br/>only checks<br/>your password")]
```

</details>

## Configuration

Most settings are in the web UI, the Souffleur's model (default `sonnet`) behind the gear in its view. Speech models need about 156 MB (Kroko) and 330 MB (Kokoro) of disk, and 300 MB plus 900 MB of RAM (500 MB for Kokoro in *Compact* mode). They load when you open Vicar and are freed after 15 minutes without speech. Kroko runs on Linux, macOS and Windows and knows English, German, French, Spanish, Italian, Dutch, Portuguese, Swedish, Turkish and Hebrew.

<details>
<summary>Environment variables and voice setup from the command line</summary>

<br>

| Variable | Default | |
|---|---|---|
| `VICAR_PORT` / `VICAR_HOST` | `3077` / `0.0.0.0` | Listen address |
| `VICAR_TLS` | on | `off` for plain HTTP behind a TLS reverse proxy |
| `VICAR_TLS_CERT` / `VICAR_TLS_KEY` | self-signed | Your own certificate files |
| `VICAR_TRUSTED_PROXIES` | none | Addresses of reverse proxies whose `X-Forwarded-For` counts |
| `VICAR_ALLOWED_HOSTS` | any | Host names Vicar answers to (IP addresses always work) |
| `VICAR_DATA_DIR` | `./data` | Vault, settings, memory, models |
| `VICAR_SPEECH_MODELS` | on | `off` for test instances: no model is downloaded or loaded in advance, the browser speaks |
| `VICAR_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `VICAR_HERDR_SESSION` | default session | Named herdr session on this machine |
| `VICAR_BRAIN_DIR` | `~/.cache/vicar/brain` | The orchestrator agent's folder on this machine |

`npm run setup:voice -- --stt-lang de` downloads the German recognizer and the voice in one go.

</details>

**Backup.** `npx vicar backup vicar.backup` puts the vault, memory, notes, plans, history and settings into one file, encrypted with a password you choose for it. `npx vicar restore vicar.backup` brings them back while Vicar is stopped. Speech models and attached files are not in it.

**Forgot the password?** `npx vicar reset-password` deletes the password and the vault. Saved machines and keys are lost; memory and settings stay.

## Development

```sh
npm test          # unit and integration tests
npm run check     # syntax check of every file
npm run dev       # restart on changes
```

Plain Node.js and browser ES modules, no build step. New UI text goes through `tr()` with its German entry in `web/js/de.js`.

## License

[MIT](LICENSE). Downloaded, not shipped: [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache 2.0, via [kokoro-js](https://www.npmjs.com/package/kokoro-js)), for German [Supertonic 3](https://huggingface.co/Supertone/supertonic-3) by Supertone (OpenRAIL-M, with use restrictions; [int8 build](https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11) for sherpa-onnx) and the [Kroko ASR](https://huggingface.co/Banafo/Kroko-ASR) community models (CC BY-SA 4.0 by Banafo, [kroko-onnx](https://github.com/kroko-ai/kroko-onnx)), which Vicar unpacks and runs with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache 2.0) and [ONNX Runtime](https://github.com/microsoft/onnxruntime) (MIT).
