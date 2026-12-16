# Security

Vicar can type into every coding agent you run, on every machine you connect. Treat access to it like SSH access to those machines.

## Secrets at rest

- On setup, your password and a random salt go through **scrypt** (N = 2^17, r = 8, p = 1), producing 64 bytes. The first half is the **vault key**, the second half the **auth key**.
- `data/auth.json` stores only the scrypt parameters, the salt and SHA-256 of the auth key. It is enough to check a password, but it does not reveal the vault key.
- `data/vault.json` is one AES-256-GCM box (random 96-bit IV, authentication tag, fixed associated data). It holds machine definitions, SSH private keys and passphrases, SSH passwords, trusted host keys, the Vicar key pair and API keys.
- The vault key exists only in memory while Vicar is unlocked, and it is zeroed on lock. After a restart, Vicar is locked until you sign in.
- All files in `data/` are created with mode 0600, and directories with 0700.
- API keys and private keys are write-only from the browser: the UI can replace or remove them, but never read them back.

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

- **Claude Code brain:** started with `--tools ""`, `--strict-mcp-config` and only Vicar's MCP server allowed, in a private working directory. It cannot read files or run commands by itself, on the Vicar host or on the server it runs on.
- **Orchestrator on another machine:** Vicar starts the agent over its existing SSH connection and asks that server to forward a random port on its `127.0.0.1` back to Vicar (an SSH remote forward). Through it the agent reaches Vicar's tools as MCP over HTTP, with a random bearer token per process. The token sits in a `0600` file under `~/.cache/vicar/` on that server, never on a command line, and is deleted when the agent stops. Nothing listens on a public interface on either side.
- **ACP brains:** permission requests are denied unless they are for one of Vicar's tools.
- **Risky tools** (answering an agent's prompt, interrupting, closing a session, running a shell command) require your confirmation unless you turn that off.
- **Memory** refuses to store text that looks like credentials or prompt injection, and refuses rules that would weaken confirmations or approve things automatically.

## Reporting

Please report vulnerabilities privately through GitHub's security advisories for this repository.
