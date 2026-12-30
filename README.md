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

**Vicar is a voice-first command center for the coding agents on your servers.** Claude Code, Codex, Antigravity CLI and OpenCode work in threads, on every machine you have, in one web page. Write to them yourself, or talk to one orchestrator that hands out the work, keeps track of it and tells you out loud when something is done or needs you.

![A thread: the answer with its steps, the changed files and agents at work](.github/assets/thread.png)

- **Everything in the chat:** steps, diffs, plans, questions, approvals, subagents and what they changed. No terminal needed.
- **All machines in one place**, local and over SSH. Agents go on working while your browser, or Vicar, is off.
- **Talk or type**, to the orchestrator or straight to an agent.
- **Your own accounts.** The agents run as you installed them; Vicar needs no API keys.
- **Usage at a glance:** how much of each account's limits is used, and what went into which project.
- **Speech runs on your hardware**, secrets are encrypted, and Vicar learns your preferences.

## Quick start

You need Node.js 20.11+, git, and at least one agent that is installed and signed in: [Claude Code](https://code.claude.com), [Codex](https://github.com/openai/codex), [Antigravity CLI](https://antigravity.google) or [OpenCode](https://opencode.ai).

```sh
git clone https://github.com/XPlaySkillReal/Vicar.git
cd Vicar
npm install
npm start
```

Open `https://<your-server>:3077` and set a password. The page asks for the setup code that Vicar prints when it starts (or `npx vicar setup-code`). Your browser warns once about the self-signed certificate (the microphone needs HTTPS). Then download a speech model under *Settings → Voice*. To run Vicar as a service, see [deploy/](deploy/).

**As a Linux app:** build it once with `scripts/build-desktop.sh`, then install it on your PC with the installer from *Settings → Desktop app*; see [desktop/README.md](desktop/README.md).

## How it works

![Your browser talks to Vicar, which connects to the Vicar host on each machine. The host runs the agents and keeps their threads.](.github/assets/architecture.svg)

On every server a small program, the **Vicar host**, runs the agents and keeps their threads. It speaks to each one through the interface its maker built for apps (the Claude Agent SDK, `codex app-server`, the Agent Client Protocol, `opencode serve`). Vicar connects to the hosts, here directly and elsewhere over SSH, and shows all threads in one list. The orchestrator is a thread like any other, with tools to direct the rest. [Kroko](https://huggingface.co/Banafo/Kroko-ASR) turns speech into text while you talk, [Parakeet Ultra](https://huggingface.co/moondream/parakeet-ultra) corrects it, and [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) speaks the replies. More in [docs/architecture.md](docs/architecture.md).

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
    O->>V: start_thread(codex, api, "Write unit tests for…")
    V->>W: a new thread on that server
    O->>V: "Codex is on it."
    V-->>You: spoken
    W-->>V: the turn ended, with its answer
    V->>O: the task finished
    O->>V: "Tests are in, all passing."
    V-->>You: spoken
```

</details>

## Using it

**Start a thread** with *New thread* (Ctrl+J): say what to do, pick a folder and an agent. Below the box you choose the model, the effort level and how much the agent may do by itself:

| | |
|---|---|
| **Supervised** | asks before commands and changes |
| **Accept edits** | changes files by itself, asks before commands |
| **Auto** (the default) | decides by itself and asks when it looks risky |
| **Full access** | never asks |

**Plan first.** With *Plan* on, the agent looks around and proposes a plan as a card. *Implement* carries it out, *Implement in a new thread* starts fresh with nothing but the plan, and an answer in your own words changes it.

**Answer in the chat.** Approvals and questions are cards with buttons. Type instead of pressing one, and the agent hears why not and what to do. Those of subagents and other threads come up as well; *Needs you* in the sidebar collects them, and Ctrl+G jumps to the next.

**Keep writing while it works.** A message waits until the turn is done, or goes in at once. Esc or the square stops the agent. `@` names a file of the project or another thread, whose conversation then goes along as a file; ↑ in the empty box brings back what you sent before; a very long text you paste becomes an attachment.

**Commands.** `/` offers what the agent knows in this folder: its own commands (`/compact`, `/code-review`, …), your custom ones and its skills, with what they do. They run in the agent, as in its terminal; sent while it works, a command waits for the end of the turn. `/model`, `/effort`, `/plan`, `/rename` and `/clear` work with every agent. Codex names skills with `$`, also in the middle of a message. What needs a terminal, such as `/login`, is not there.

**Subagents** show as rows with what they are doing. Open one to follow its steps next to the chat, or stop it.

**What changed** stands under each answer, with the diff of that turn. *Changes* shows what git says about the folder: comment on lines and send all comments as one message, commit, or discard a file's changes (they stay in the git stash). *Whole branch* compares everything since the branch began.

**Push and pull request** stand above the changes once there are commits. Vicar suggests title and text, you change or confirm them. If [`gh`](https://cli.github.com) is signed in on that machine, it opens the pull request; otherwise Vicar opens your provider's page with both filled in (GitHub, GitLab, Bitbucket, Gitea). It never forces a push and stores no token.

**A copy of the project per agent.** *Own copy* gives the thread a git worktree with a branch of its own, in `<project>-worktrees/`. Deleting the thread removes the copy, and so does Vicar by itself an hour after its work is merged (your next message there brings it back). One with changes that are not committed stays, and a branch stays until it is merged. Vicar warns you when two agents work in the same checkout.

**Project commands.** A file `.vicar.json` in the project says how to set up a copy and what you run often:

```json
{
  "actions": [
    { "name": "Setup", "command": "npm ci", "onCopy": true },
    { "name": "Test", "command": "npm test", "check": true },
    { "name": "Deploy", "command": "npm run deploy", "deploy": true, "health": "https://shop.example.com/health" }
  ]
}
```

What has `onCopy` runs in every new copy before the agent begins; if it fails, its output is in the thread and the agent hears of it. `check` marks what tells whether the work is right: Ultra runs it (below). `deploy` marks how Ultra brings finished work live, and `health` is an address that has to answer afterwards (a self-signed certificate is fine, the report mentions it), or a command that has to succeed; `"deploy": false` next to `actions` says that the project is not deployed. The rest is in the thread's menu and in the search (Ctrl+K). Vicar shows you each command once per machine and project before it runs, and again when it changes; only the deployment runs without that at the end of a job of Ultra.

**Active and earlier sessions.** The sidebar lists your active threads by server and project; a thread in a worktree or a subfolder stands under its project. *Move to earlier sessions* in a thread's menu puts one aside; the next message, or *Make it active*, brings it back.

**Go on with earlier conversations.** *Continue an earlier conversation* on the *New thread* page, or *Earlier sessions* in the sidebar, lists what you did with Claude Code or Codex in a terminal, also by server and folder. One click makes an active thread of it.

**Usage** shows how much is used of the limits of each agent, over all of its accounts, whether they are used faster than their time passes (the line in the bar is where even use would be), and when they reset. The other tabs show tokens, turns and costs per day, model and project. With a subscription the costs are what the same work would cost at API prices.

**Talk.** Hold the mic button or Space while you speak, or switch to *Hands-free*. What you said lands in the message box when you let go; only hands-free sends by itself when you pause. Vicar speaks only the headline of its answer, and announces permissions and confirmations briefly; the details are on the screen. Talk over it to interrupt; Esc stops it. Try with the orchestrator:

> "What's everyone working on?" · "Start Claude in the shop project and have it fix the failing tests." · "Who needs my input?" · "Remember that I always want pnpm."

Before risky actions (interrupting, deleting, running a command, full access) Vicar asks. Only a plain yes runs them; "ok, but first…" goes to the orchestrator instead.

**Automations.** Tell Vicar "run the tests every morning at eight", "when the build server is back, check the deploy" or "remind me in two hours", or set it up yourself on that page: a task at a set time, or one that starts when another agent is done. Vicar waits without model calls. The page shows what runs in the next seven days, how the last runs went, and which steps follow each other.

**History** finds earlier tasks with their answers, your conversations with Vicar, and everything it ran for you, by day, with a chart of how it came out.

**Quiet hours** (*Settings → Notifications*) keep Vicar's voice, phones and browser notifications silent at night; questions that wait for you can still come through.

**Improve prompts** with the *Souffleur*, the prompter of the theatre. Its workshop turns a rough idea into a prompt and shows which rules it applied, which it left out and why. If something important is unclear, it asks you. The feather in a message box does the same for what you just typed; every version stays in the library.

- **The switch** next to *Souffleur* in the sidebar sends the orchestrator's tasks for Claude through the same rules first. It is off by default. Short nudges and tasks that are clear already go out as they are; if improving fails or takes over 25 seconds, the task goes out as written.
- **Notes** about your projects and setup come along when a prompt is about them. **Learned** rules are suggested from your edits and used only once you approve them.

It runs with your own Claude Code sign-in and counts towards your usage limits.

**Add machines** under *Settings → Machines*. Vicar puts its host there over SSH with one click and shows which agents are installed and signed in.

| Type | Connects with | Credentials |
|---|---|---|
| **SSH** | Vicar's own client; you confirm the host key once | a Vicar key (easiest), private key, password or SSH agent |
| **System ssh** | your `ssh` command and `~/.ssh/config` | none stored |

**Machines without an agent of their own.** Where you do not want to install or sign in anything, `vicar remote` sets up a machine whose agents run on the Vicar server: Claude Code or Codex with the sign-in there, its commands and file changes going to that machine over SSH. *Settings → Machines* does the same in the browser. The server needs Linux with user namespaces, and the machine bash and GNU coreutils:

```sh
node bin/vicar.js remote key shop      # allow this key there
cat shop-host-keys | node bin/vicar.js remote add shop <address> --user deploy
node bin/vicar.js remote test shop /srv/shop
```

**Language and looks.** English or German, black and white by default (following your device's light or dark mode), with six more themes. German speech is recognized by Kroko once its model is downloaded and spoken by Supertonic 3, a small voice model with ten voices (400 MB), fetched when you switch to German. Pocket TTS by Kyutai with five more voices (260 MB) can be picked instead; *Listen* in Settings → Voice lets you compare.

<details>
<summary>More screenshots: a plan, the usage page, the orchestrator</summary>

<br>

![A plan the agent proposes, to implement here or in a new thread](.github/assets/plan.png)

![The Usage page: how much is used of each limit, and when it resets](.github/assets/usage.png)

![The orchestrator, with what your agents ask and what is planned](.github/assets/orchestrator.png)

<sub>All screenshots show invented demo data.</sub>

</details>

## Orchestrator and agents

| Agent | Spoken to through | Plans | Subagents | Usage limits | Earlier conversations |
|---|---|---|---|---|---|
| **Claude Code** | Claude Agent SDK | ✓ | ✓ | ✓ | ✓ |
| **Codex** | `codex app-server` | ✓ | ✓ | ✓ | ✓ |
| **Antigravity CLI** | `agy acp` | ✓ | ✓ | ✓ | |
| **OpenCode** | `opencode serve` | ✓ | ✓ | | |

Each of them can be the orchestrator; by default Vicar takes the one that is ready on its own server. As the orchestrator an agent has only Vicar's tools: it cannot change files or run commands by itself. Change the agent, its model and the machine it runs on under *Settings → Orchestrator*, and the defaults for new threads under *Settings → Agents*.

**Ultra** lets the orchestrator work by itself: switch it on next to *Hands-free* in its message box, say what you want, and get a checked result back. It cuts the request into parts, starts agents in copies of the project, answers their questions, looks now and then whether they are on the right way, and gets stuck ones going. Nothing counts as done because an agent says so: Vicar looks at the real changes, runs the project's tests, and has another agent review every point; defects go back up to three times, then a fresh agent tries once another way; what is still wrong after that is left unmerged, and you are told once what is open. When all reviewers are at their usage limit, it waits for the reset and checks then; the same when none is signed in. What passed is merged and pushed without a question, after a search for private data in every commit that goes out; with a finding nothing is pushed. Then Ultra deploys it, too, once every part is checked and merged: only the way the project has itself (`.vicar.json`, a `deploy` script in `package.json`, a `deploy` target in the Makefile, or the pipeline a push sets off). Where none is clear, or nothing says how to see that the service runs, it asks once and remembers the answer for that way (*Project commands* in a thread's menu shows it and takes it back). Afterwards it checks the service and tells you whether it worked; that also holds when Vicar deploys itself and restarts. When you left out a part that did not get done, it asks before the rest goes live. Work you kept from going live, or accepted with defects, does not slip out with the next job either: then it asks. You are told how it goes, and asked only about what matters: credentials, money, commits nobody checked, deleting what is not safe elsewhere, a change of what you wanted. The next steps of what you asked for, trying again after a hitch and deleting finished sessions need no yes. Say "do not deploy", "do not push" or "do not merge" and it leaves that to you; with "ask me before you deploy" it asks. Finished sessions that nothing has happened in for 24 hours are deleted, as long as nothing in them is open and git says that everything in their folder is committed and merged (*Settings → Orchestrator* sets the time, or switches it off). At any time, also without Ultra, you can say "see which sessions still need something and delete all finished ones": the orchestrator looks at every session, also those you put aside, lets those go on whose task is not done, deletes the finished ones, and names each one that stays, with the reason: work that is not committed or merged, a question to you, a plan that waits. Threads you start yourself are checked too when you are away from them (*Ultra: hands off* in a thread's menu leaves one alone, and keeps it). It uses clearly more of your agents' limits.

## Memory and security

> [!IMPORTANT]
> Vicar directs every agent on every connected machine. Treat access to it like SSH access, and put it behind a VPN or authenticating proxy if you expose it beyond your LAN.

- **Memory** holds preferences, rules, workflows and projects. After a conversation Vicar looks back at it and keeps what helps next time, such as a name it kept mishearing; every change is gated, listed and undoable, and learning can be set to *Ask first* or *Off*. See [docs/memory.md](docs/memory.md).
- **Secrets** sit in a vault encrypted with a key derived from your password, which is never stored. No telemetry, no third-party scripts. See [docs/security.md](docs/security.md).
- **Second brain:** longer notes Vicar writes and links itself, in Markdown files you can also open with Obsidian (`data/notes`). Only titles that fit your words are shown to it; it opens a note, or one section, when it needs it.
- **Token use** stays low: one short set of tools, diffed status snapshots, memory only when relevant, notes only on demand, no polling ([why](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)).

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

Most settings are in the web UI, the Souffleur's model (default `sonnet`) behind the gear in its view. Speech models need about 156 MB (Kroko), 672 MB (Parakeet) and 330 MB (Kokoro; 400 MB for the German voice) of disk, and 300 MB, 1.3 GB and 900 MB of RAM (500 MB for Kokoro in *Compact* mode and for the German voice). Parakeet, the second pass that makes the text more accurate, is fetched by itself on machines with 3 GB of RAM or more, only loads when enough memory is free, and can be turned off in *Settings → Voice*; it knows all the languages below except Turkish and Hebrew. They load when you open Vicar (in a browser, the desktop app or the phone app) and are freed a minute after it is closed everywhere, or after 15 minutes without speech. Kroko runs on Linux, macOS and Windows and knows English, German, French, Spanish, Italian, Dutch, Portuguese, Swedish, Turkish and Hebrew.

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
| `VICAR_HOST_DIR` | `~/.local/state/vicar-host` | The threads of this machine (set it for `vicar host`, too) |
| `VICAR_BRAIN_DIR` | `~/.cache/vicar/brain` | The orchestrator's folder on this machine |

`npm run setup:voice -- --stt-lang de` downloads the German recognizer, the second pass (`--no-second` leaves it out) and the voice in one go.

</details>

**Backup.** `npx vicar backup vicar.backup` puts the vault, memory, notes, plans, history and settings into one file, encrypted with a password you choose for it. `npx vicar restore vicar.backup` brings them back while Vicar is stopped. Speech models, attached files and the threads themselves (they are with the hosts) are not in it.

**Forgot the password?** `npx vicar reset-password` deletes the password and the vault. Saved machines and keys are lost; memory and settings stay.

## Development

```sh
npm test          # unit and integration tests
npm run check     # syntax check of every file
npm run dev       # restart on changes
```

`src/` is Vicar, `host/` the program that runs the agents, `web/` the page. Plain Node.js and browser ES modules, no build step. New UI text goes through `tr()` with its German entry in `web/js/de.js`.

## License

[MIT](LICENSE). Downloaded, not shipped: [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache 2.0, via [kokoro-js](https://www.npmjs.com/package/kokoro-js)), for German [Pocket TTS](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning) by Kyutai (model CC BY 4.0, [program](https://github.com/kyutai-labs/pocket-tts) MIT; the voices come from [several sources](https://huggingface.co/kyutai/tts-voices) with their own licenses) or [Supertonic 3](https://huggingface.co/Supertone/supertonic-3) by Supertone (OpenRAIL-M, with use restrictions; its voices from the [build](https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11) for sherpa-onnx), [Parakeet Ultra](https://huggingface.co/moondream/parakeet-ultra) by Moondream, made from [NVIDIA's Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) (both CC BY 4.0; [build](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8) for sherpa-onnx), and the [Kroko ASR](https://huggingface.co/Banafo/Kroko-ASR) community models (CC BY-SA 4.0 by Banafo, [kroko-onnx](https://github.com/kroko-ai/kroko-onnx)), which Vicar unpacks and runs with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache 2.0) and [ONNX Runtime](https://github.com/microsoft/onnxruntime) (MIT).
