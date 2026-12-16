# Security

Vicar can type into every coding agent you run, on every machine you connect. Treat access to it like SSH access to those machines.

## Secrets at rest

- On setup, your password and a random salt go through **scrypt** (N = 2^17, r = 8, p = 1), producing 64 bytes. The first half is the **vault key**, the second half the **auth key**.
- `data/auth.json` stores only the scrypt parameters, the salt and SHA-256 of the auth key. It is enough to check a password, but it does not reveal the vault key.
- `data/vault.json` is one AES-256-GCM box (random 96-bit IV, authentication tag, fixed associated data). It holds machine definitions, SSH private keys and passphrases, SSH passwords, trusted host keys and the Vicar key pair.
- The vault key exists only in memory while Vicar is unlocked, and it is zeroed on lock. After a restart, Vicar is locked until you sign in.
- All files in `data/` are created with mode 0600, and directories with 0700.
- Private keys and passwords are write-only from the browser: the UI can replace or remove them, but never read them back.
- Vicar needs no API keys: the orchestrator is a coding agent signed in with your own account, and its sign-in stays with that agent.

There is deliberately no "remember me" unlock. A vault that unlocks itself on boot would need its key on disk.

## Network

- HTTPS by default (self-signed or your own certificate). Microphone access requires a secure context anyway.
- Session cookies: random 256-bit tokens, kept only in memory, `HttpOnly`, `SameSite=Strict`, and `Secure` over HTTPS. Idle timeout is 7 days, absolute timeout 30 days.
- Login is rate limited per client address with exponential backoff.
- Every state-changing request and every WebSocket upgrade must carry a matching `Origin` header (or none).
- Strict Content-Security-Policy: no inline scripts, no third-party origins. Frame embedding is denied.

If you expose Vicar beyond your LAN, put it behind a VPN or an authenticating reverse proxy as well.

## SSH

- Host keys are pinned as SHA-256 fingerprints. The first connection is refused until you confirm the fingerprint in the UI. A changed key is refused and reported as a mismatch.
- Remote herdr sockets are reached with OpenSSH stream-local forwarding, so nothing listens on a TCP port and nothing is installed on the remote side.
- "System ssh" machines leave all credentials to your OpenSSH setup. Vicar stores only the target name.

## The orchestrator's reach

- **The orchestrator is a normal coding agent** in a herdr pane, with its own tools and its harness's own permission rules. Vicar's instructions tell it to act only through the `vicar` command, and where the agent supports it Vicar pre-approves exactly that command: a start option (Claude Code, Copilot CLI, Qwen Code, Antigravity CLI's session-only settings) or a settings file in the orchestrator's own folder (OpenCode, Cursor CLI, Amp, Droid, Kilo, Letta, Qoder, Devin). For OpenCode and Kilo that file also makes every other shell command ask first. Codex runs in its `workspace-write` sandbox without approval prompts (so it can reach Vicar on `127.0.0.1`). Vicar never answers an agent's permission question by itself: it only answers the folder-trust question about its own folder.
- **The `vicar` command** talks to Vicar's bridge on `127.0.0.1` only, with a random 256-bit bearer token. The token sits in a `0600` file in the agent's folder (`.vicar-cli.json` locally, `.vicar-auth` on a server, read by `curl -H @file`), never on a command line or in the instructions. A new token is issued whenever Vicar (re)writes that folder, and the old one stops working.
- **Orchestrator on another machine:** Vicar writes the folder over its existing SSH connection and asks that server to forward a random port on its `127.0.0.1` back to Vicar's bridge (an SSH remote forward). Nothing listens on a public interface on either side. Other users on that server could reach the forwarded port, but not without the token.
- **Answering an agent's question** happens only on your decision. A button in the UI answers directly. When the orchestrator answers with an option number in a turn you started (you just said what to pick), there is no second confirmation; in a turn Vicar started (an event), or with raw key presses, you confirm first. An answer is only sent if the dialog still shows the options you saw and the highlight is visibly on your choice.
- **Other risky tools** (interrupting, closing a session, running a shell command) require your confirmation unless you turn that off.
- **Memory** refuses to store text that looks like credentials or prompt injection, and refuses rules that would weaken confirmations or approve things automatically.

## Reporting

Please report vulnerabilities privately through GitHub's security advisories for this repository.
