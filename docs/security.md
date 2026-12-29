# Security

Vicar directs every coding agent on every machine you connect. Treat access to it like SSH access to those machines.

## Secrets at rest

- On setup, your password and a random salt go through **scrypt** (N = 2^17, r = 8, p = 1), producing 64 bytes. The first half is the **vault key**, the second half the **auth key**.
- `data/auth.json` stores only the scrypt parameters, the salt and SHA-256 of the auth key. It is enough to check a password, but it does not reveal the vault key.
- `data/vault.json` is one AES-256-GCM box (random 96-bit IV, authentication tag, fixed associated data). It holds machine definitions, SSH private keys and passphrases, SSH passwords, trusted host keys and the Vicar key pair.
- The vault key exists only in memory while Vicar is unlocked, and it is zeroed on lock. After a restart, Vicar is locked until you sign in, or until a paired phone opens it (below).
- All files in `data/` are created with mode 0600, and directories with 0700. What is not a secret is stored there as plain text: settings, memory, tasks and your conversations with the orchestrator (all of them, until you delete the history). The threads themselves are plain text with the host of the server they run on (`~/.local/state/vicar-host`, mode 0700).
- **A backup** (`vicar backup`) is one AES-256-GCM box with a key made by scrypt from a password of its own. It holds everything a thief would want, the keys in `data/remote/` included: the password is all that protects it.
- That plain text can say a lot about you and your projects. Vicar cannot encrypt it, since it works with it while the vault is locked: put `data/` on an encrypted disk, and keep backups of it encrypted.
- **Lock Vicar** (*Settings → Security*) locks the vault at once, makes every phone unable to open it until the password is entered again, and signs everyone out.
- Private keys and passwords are write-only from the browser: the UI can replace or remove them, but never read them back.
- Vicar needs no API keys: the orchestrator is a coding agent signed in with your own account, and its sign-in stays with that agent.

There is deliberately no "remember me" unlock. A vault that unlocks itself on boot would need its key on disk. A paired phone can open it, because the phone holds the missing half: see *Phones*.

## The first start

Whoever sets the first password owns Vicar. So the page asks for a **setup code** as well, which only the server's log and `vicar setup-code` show. It is in `data/setup-code` (0600) until the password is set, and wrong codes are rate limited like the login.

## Network

- HTTPS by default (self-signed or your own certificate). Microphone access requires a secure context anyway.
- The self-signed certificate is good for three years. For the last 60 days Vicar says so in its log and under *Settings → Security*. It is never replaced by itself, because phones and the desktop app accept only that one: `vicar renew-certificate` and a restart make a new one, then pair the phones again.
- Before you sign in, the server says only whether a password is set and which language the page has.
- **Behind a reverse proxy**, set `VICAR_TRUSTED_PROXIES` to its address; otherwise all visitors count as one for the rate limit. A forwarded address from anyone else is ignored. `VICAR_ALLOWED_HOSTS` limits the host names Vicar answers to, against DNS rebinding.
- **Sensitive changes** need the password again unless you entered it in the last ten minutes: other start options for the orchestrator, risky actions without confirmation, another Kroko address, and from a phone also adding, changing, removing or trusting a machine.
- Session cookies: random 256-bit tokens, kept only in memory, `HttpOnly`, `SameSite=Strict`, and `Secure` over HTTPS. Idle timeout is 7 days, absolute timeout 30 days.
- Login is rate limited per client address with exponential backoff; at most two passwords are checked at a time and parallel guesses count, so guessing cannot use up the server either. An IPv6 network (/64) counts as one address. Changing the password has the same limit.
- **Sign out everywhere** (*Settings → Security*) ends every other sign-in and, if you like, unpairs all phones. Changing the password signs out the other browsers. Open connections of whoever lost access are closed at once.
- Every state-changing request and every WebSocket upgrade must carry a matching `Origin` header (or none).
- Strict Content-Security-Policy: no inline scripts, no third-party origins. Frame embedding is denied.

If you expose Vicar beyond your LAN, put it behind a VPN or an authenticating reverse proxy as well.

## Phone app

- **Pairing** needs a one-time code from the signed-in web UI (8 characters, 10 minutes, single use) or the Vicar password; both are rate limited like the login. A phone cannot create codes for further phones. A `vicar://` link asks before the app pairs. The code travels in the URL fragment, which browsers do not send to the server.
- **Device tokens** are 256-bit random values. Vicar stores only their SHA-256 and compares in constant time. A token is good for the phone's own settings, the notification stream and the normal API; unpairing (in the web UI or the app) revokes it at once and closes its stream.
- **Opening the vault from the phone:** so that a phone shows the same machines as the web UI after a restart, its entry in `devices.json` holds the vault key sealed with AES-256-GCM under a key derived (HKDF-SHA256) from the secret half of its token. Vicar never stores that secret, only its SHA-256, which the sealing key cannot be derived from, so nothing on the server's disk opens the vault without the phone. The phone's next request after a restart opens it, as signing in would; the vault key stays in memory only. A password change drops every seal (the phones seal again on their next request), and unpairing a phone deletes its seal with its entry. A phone paired before this existed asks for the password once.
- **On the phone**, Android keeps the token encrypted with an AES-256-GCM key in the Android Keystore (it never leaves the phone and is not backed up; app backups are off). iOS keeps it in the Keychain.
- **Certificate pinning:** with Vicar's self-signed certificate, the QR code carries its SHA-256 fingerprint; entering the address by hand shows the fingerprint to compare with the one in the web UI. The app then accepts that certificate and nothing else that the phone does not trust anyway. Because the pin identifies the server, the host name is not checked (a VPN address need not be in the certificate).
- **Changing the address** in the app keeps the token and the pin: the new address must answer with the same certificate and accept the token before the app switches.
- **The download** (`/api/app/android.apk`, `/api/app`) needs no sign-in, so a phone can fetch it from a QR code; it is the same public app as in the repository. Release builds are signed with the project's key, so Android installs updates only from the same signer; without that key the build stops, unless `VICAR_DEBUG_SIGNED=1` asks for one to try out.
- **The app's proxy** listens on `127.0.0.1` only. Other apps on the phone could reach it, so every request must carry a random key that the app hands only to its web view (as an `HttpOnly` cookie); without it the proxy answers 403. The token itself never reaches the page.
- **A phone not used for 90 days** is unpaired by itself.
- **Buttons on notifications** need the phone to be unlocked. Below Android 12 Vicar's app checks that itself.
- **Links** on Vicar's page leave the app only to web pages and mail, since agents write them.
- **Unencrypted http** stays possible, because the app talks to its own proxy on `127.0.0.1` that way and some run Vicar without TLS; the app warns before it pairs like that.
- **Notifications** carry the question or task text. They show on the lock screen according to the phone's own settings.

## Desktop app

- **App password:** everything the app stores on the PC (the session cookie, view settings, drafts, Vicar's address and certificate) is in one file, encrypted with XChaCha20-Poly1305. The key comes from the app password through Argon2id (256 MiB, 3 passes) and is only in memory while the app is unlocked. The file is readable by your user only; a changed byte makes it unreadable.
- **Nothing else on disk:** WebKit keeps cookies, storage and cache in memory only.
- **Lock:** with Ctrl L, after 15 minutes without input, with the PC's screen lock and before sleep. Locking ends the page's processes, wipes the key and takes back the notifications.
- **Connection:** https only. Before anything is sent, the app compares Vicar's certificate with the one it was installed with, and refuses every other, also one the PC would trust. (With a certificate from an authority there is no pin; the PC's trust store decides.) A changed address or certificate has to be confirmed after unlocking, and the old sign-in is not sent there.
- **Installing** goes over SSH, which vouches for the program, the address and the certificate. The installer runs on Vicar's machine with your SSH user and only reads.
- **Updating** from within the app goes over the same pinned connection, with your sign-in. The page can only ask for it: the app takes nothing but a higher version of itself, from its own Vicar. So whoever controls Vicar's machine can also change the app on the PC, as with the installer.
- **The page** runs in WebKit's sandbox (bubblewrap) without access to your files; if the sandbox does not start, the app stays closed. Only Vicar's own origin loads in the window. It may use the microphone and notifications without asking; the camera and location are refused, and the developer tools are off.
- **The process** cannot be read or debugged by other programs of the same user, and neither it nor WebKit's processes leave memory dumps.
- **Not protected:** what you download (plain files in your download folder), notifications while the app is unlocked, and memory the system moves to an unencrypted swap or hibernation file. Malware running as your user can still watch the screen and keyboard or replace the app; root can do anything. The session at Vicar itself ends only by signing out, a password change or a restart of Vicar.

## SSH

- Host keys are pinned as SHA-256 fingerprints. The first connection is refused until you confirm the fingerprint in the UI. A changed key is refused and reported as a mismatch.
- The Vicar host on another server listens only on a unix socket (mode 0600, in a folder only its user can enter). Vicar reaches it with OpenSSH stream-local forwarding, so nothing listens on a TCP port. Whoever can open that socket can direct the agents there: that is the same user, and root. An agent runs as that user as well: with commands of its own it could reach the socket and answer its own approvals. Like every approval mode, this guards against mistakes, not against an agent that wants out.
- **Installing the host** happens when you press the button: its files go over Vicar's SSH connection into that user's home folder, its packages come from npm with the versions and checksums of its lock file, and a Node.js, if the server has none that is new enough, from nodejs.org, compared with the published SHA-256. It becomes a systemd service of that user (of the system for root).
- **Earlier conversations** are read by the host through the agents' own interfaces, only when you open that list or go on with one.
- **Scheduled tasks** start agents without you being there, with the agent's normal permission questions. The web UI creates them; `src/schedules.js` limits how often they run.
- **Changes** (what git says about a thread's folder) also runs one fixed read-only `sh` command, only when you open that view, with external diff tools, text converters, filters, hooks and the file system monitor of the project's git config switched off. A project whose filters cannot be switched off is not looked at. The same reading runs for the orchestrator's `thread_changes`, and a small one tells which working agents share a checkout. **Commit**, **Discard** and a copy of the project (worktree) are real git commands: they run the project's hooks and filters, as they would in your terminal. Commit and discard happen only from the web UI.
- **Machines whose agents run here** (`vicar remote`, or *Settings → Machines*) are the exception to the vault: each has an SSH key of its own in `data/remote/<name>/key` (mode 0600, not encrypted), because its agents need it while they work, also while Vicar is locked. Whoever can read Vicar's files can sign in there, so allow that key only from Vicar's address (`from="…"`), and for a user with no more rights than the work needs (`--user` has no default). Host keys are pinned when the machine is added. The agents never see the key: an `ssh-agent` outside their view signs for them. They can use it as long as they run.
  - Their agents run in a user and mount namespace that shows this machine's programs, `/tmp` and Vicar's home folder (the agent's sign-in is there) but no other files, `/tmp` being its own, and the project's path as an empty read-only folder. That keeps an agent from working on the wrong machine by mistake; it is not a sandbox against one that wants out. Vicar's data and the usual places for credentials (`.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, password stores and the like) are covered there, and Vicar's program is read-only.
  - Of the project only `CLAUDE.md`, `AGENTS.md` and `.claude/rules` are copied over for the agent. Its settings, hooks, skills and MCP servers are not, since they would run here.
  - For Claude Code, reading any file there is allowed without asking; commands and changes ask, and *Auto* is not offered. Codex runs without its own sandbox, which would cut off SSH and could not hold back anything on the other machine: it works there with all rights of that user and decides itself when to ask.
- "System ssh" machines leave all credentials to your OpenSSH setup. Vicar stores only the target name.

## The agents

- **They run as the user the host runs as**, with that user's rights, in the mode you chose. *Supervised*, *Accept edits* and *Auto* are the agents' own permission modes; how well *Auto* tells risky from harmless is up to the agent. *Full access* asks nothing. Vicar does not answer a permission question by itself, unless you switched Ultra on (below).
- **Approvals** come through the agents' own interfaces, not from a screen: what a card shows is what the agent asked for, and an answer counts only for that question. One that was answered or withdrawn meanwhile is refused.
- **OpenCode** listens on `127.0.0.1` with a random password per start, given in the environment. The other agents talk over stdio.
- **Antigravity** gets a settings folder of its own, so rules you allowed in its terminal do not skip questions here.
- **Project commands** (`.vicar.json`) come from the repository, so they are someone else's code until you have read them. Vicar shows each one and runs it only after your OK, which counts for this command, project and machine; a changed one asks again. Commands with invisible or control characters are refused. They run with the rights of the host's user, outside of the agent's permission mode. What a command calls (`npm ci`, a script in the project) can change without a new question.
- **Push and pull request** happen only on your click in the web UI, never with force. They use the git and `gh` sign-in of that machine; Vicar stores no token and shows no remote address with a password in it. The orchestrator has no tool for it, but an agent with a shell and your git sign-in can push by itself.
- **Changed files** are found with an index of Vicar's own; hooks, external diff tools and the file system monitor of the project's git config are off for it.

## The orchestrator's reach

- **It is an agent with Vicar's tools and nothing else.** Its shell, file changes, web access, your MCP servers, hooks and plugins are switched off, through the agent's own options. It can open files, so that it sees what you attach. Codex cannot leave out its shell: as the orchestrator it runs in a read-only sandbox without network, so it can look around, but change nothing.
- **Its tools** reach it over MCP from a small process the agent starts (`host/src/mcp.js`). That process signs in at the host's socket with a random token for this one thread, given in its environment. A call counts only during a turn, with the rights of that turn.
- **Answering an agent's question** happens only on your decision. When the orchestrator answers in a turn you started, there is no second confirmation if you can have seen what is asked; in a turn an event started you confirm first.
- **Other risky tools** (interrupting, deleting a thread, running a shell command, full access) require your confirmation unless you turn that off.
- **In a turn an event started**, where another agent's words may steer it, the orchestrator may give the next task only to the one agent the event is about. Work for any other, a new agent or an automation needs your confirmation; so do repeating automations and looking at an address. It only proposes memories, and it cannot forget or rewrite any. Other agents' words reach it marked line by line as quotes. `src/orchestrator/policy.js` holds these rules, `data/audit.jsonl` what it did.
- **Questions back to you** hold the task until you answer. Your answer counts as something you said, so what it leads to runs like any request of yours.
- **Memory** refuses to store text that looks like credentials or prompt injection, and refuses rules that would weaken confirmations or approve things automatically.
- **The Souffleur**, the memory review and automatic titles run `claude -p` without tools, so text it rewrites cannot make it do anything; the result is checked before it is sent. Prompts and matching notes go to Anthropic through your own Claude Code account, like everything you give to Claude. Notes and learned rules that look like they contain credentials are refused, and so are learned rules that would weaken confirmations. A task that looks like it contains a secret is logged without its text.

### With Ultra on

Ultra (*Settings → Orchestrator*, off by default, asks for the password when switched on; `src/orchestrator/supervisor.js`) lets the orchestrator act without you inside a job you gave it. The limits are kept by code, not by its instructions:

- **Permissions** are judged by `src/orchestrator/approvals.js` without a model: allowed, once and never "always", are edits and reads inside the project folder and a short list of harmless commands (tests, linters, builds, looking around, `git add` and `git commit`, and in a copy a plain `git merge` or `git fetch`). Anything with shell syntax that would have to be worked out, a path outside, a link leading out, git's own files, secrets (`.env`, keys) or settings of agents, and every command not on the list is yours to answer: installing, forced pushes, `sudo`, `ssh`. A plain `git push` of an agent in a job is declined: pushing is Vicar's part, after the check. Tests and builds run the project's scripts, which the agent may have changed; that is no more than it can do in *Auto*. This also holds for threads you started, unless you have one open, wrote there in the last ten minutes, or said "hands off" in its menu.
- **What an agent writes cannot widen anything.** An event about a job may write to, answer, stop and continue the agents of that job, and add work to it in its folder. A new job, another project or machine and a command of the orchestrator's own need you; such a question waits instead of running out. An event can hold a merge or push back, never allow one you ruled out.
- **Following through** (`src/orchestrator/scope.js`): in a turn that an event or a planned wake started, the orchestrator may write to a thread, start one, put one aside, or plan one of these for once, without a question. Only under all of these conditions:
  - You had it give out work in that project, in a turn of yours, within the last day (or a job of yours is open there). That is good for 10 steps; your next request there starts anew. What agents write never opens a project, and starts none of the count anew.
  - Every event of the turn is about that project. This is worked out once, when the turn begins, and holds until it ends. A wake that you asked for counts as your words; one planned in an event turn can do no more than that turn could.
  - A job is reached only by a wake you asked for, or by one planned in a turn about that very job; never by one planned when another agent reported, even in the same project. Work such a wake adds to the job is held to the same conditions and steps as any other task here.
  - The folder really is in the project (links are followed) on the machine it will run on, which has to be connected; a plan is looked at when it is made and again when it runs. The thread does not run with *Full access*, and you did not say "hands off" for it.
  - The task names nothing like deploying, publishing, pushing, deleting data, credentials, money, messages to others, or going on without a review. This search goes by words, also those joined with a hyphen ("force-push", "re-deploy"), so it can miss a paraphrase; therefore every such task also carries rules for the agent that forbid these things.

  Everything else asks as before: commands, repeating plans, looking at an address, stopping an agent outside of the job, answering an agent outside of a job.
- **Trying again**: of the decisions that wait about a job, the orchestrator may itself choose only "try again" or "look again", twice for the same trouble. It agrees to nothing with that: the check, the search for private data and the questions before a merge or push all happen anew. Going on without a review, accepting defects, allowing commands and pushing in spite of doubts stay yours.
- **Merging** needs no question when the work passed its check in full: no defect accepted, and read by a reviewer unless only texts changed. Else you are asked, as you are when you said not to merge. It goes into the branch the copy was made from, only the commit that was checked, only without uncommitted changes in the project and only when the project has nothing new. Otherwise nothing changes.
- **Pushing** (`src/fleet/autopush.js`) follows the merge, never by force, and only that very commit. Before the merge, and again before the push, every commit that would go out is searched for private data (`src/fleet/leaks.js`): credentials and files that hold them, and unless `gh` says the repository is private also e-mail addresses, private IP addresses, home folders and this machine's own name and addresses. A finding stops the push; there is no "push anyway". Vicar asks you first when commits it did not check would go along, when a pipeline or hosting file in the project looks as if the push deployed something, when a file cannot be searched (binaries, very large changes), and when the push address changed since the job began. The search works with patterns: it finds what looks like something private and proves nothing, and a deployment set up only at the provider cannot be seen.
- **In a turn of yours** plain `git add`, `commit`, `merge` and `push` in a project Vicar knows run without confirmation when your own words ask for a merge or push; the same search and the question about deployments come before the push. So does stopping an agent. Every other command asks as before.
- **Finished sessions** (`src/orchestrator/tidy.js`) are deleted when nothing has happened in them for 24 hours (0 to 168, *Settings → Orchestrator*), counted at the earliest from when this began. Never one that works, waits, asks, has an open plan, failed or stopped at a limit, whose prompt cache is warm, that a job, plan or schedule is about, that you have open, have not read or said "hands off" for, and none unless git says at that moment that everything in its folder is committed and merged. What the conversation shows does not count, nor who wrote a file: in a checkout that several share, any uncommitted file keeps every session there. Where git cannot be asked, or does not see everything, the session stays too: a folder outside of git or ignored by it, one that cannot be read, a project with submodules, and every session on a machine that is only reached over SSH. Ignored files in the project do not count; they stay where they are. The conversation is gone then; files stay, a copy goes only when nothing is lost with it. The orchestrator may delete one sooner, without a question, when it is finished, nothing it started still runs in the background (a command, a subagent) and the same holds for its changes; in a turn you did not start only in the project it may follow through in, and only one you have read and do not have open. Vicar says so in the conversation. Deleting any other session asks you, and so does one on a server whose host is older than 0.5.2 as long as its agent's process is open: such a host does not say what runs there.
- **Pull requests, deploying and publishing** are never part of it. But an agent in *Auto* has its own shell and your git login: Vicar tells it not to push and reports a pushed branch, it cannot prevent one.
- **Checks** (`"check": true` in `.vicar.json`, or suggested ones) run only after your OK, like every project command.
- **The reviewer** is an agent held to reading: Claude Code gets only its `Read` tool, Codex a read-only sandbox. The project's code may so reach another provider than the one that wrote it.
- Every permission given, check, merge, push, deletion and decision is in the log (*History*).

## Files and downloads

- **Attached files** are kept for a week, 25 MB each and 1 GB together.
- **Speech models** come from Hugging Face at a fixed revision. The recognizers and the German voice are checked against their SHA-256; the English voice is loaded by its library, by revision only.

## Reporting

Please report vulnerabilities privately through GitHub's security advisories for this repository.
