# Vicar

Node.js server (`bin/`, `src/`), the program that runs the agents on each server
(`host/`, a package of its own that uses nothing from `src/`) and web UI (`web/`),
plain ES modules without a build step, plus a Flutter phone app (`app/`) and a
Rust desktop app for Linux (`desktop/`). How it fits together:
[docs/architecture.md](docs/architecture.md).

## Start

`npm install` once, then `npm start` (https://localhost:3077, self-signed
certificate) or `npm run dev` (restarts on changes in `src/` and `bin/`).

A plain start uses `./data` and starts the Vicar host of this machine, with the
real agents and threads. For a
test instance, keep it away from both:

```sh
T=$(mktemp -d -p /var/tmp)   # /tmp is often kept in RAM
VICAR_PORT=3177 VICAR_HOST=127.0.0.1 VICAR_DATA_DIR=$T/data VICAR_SPEECH_MODELS=off \
VICAR_BRAIN_DIR=$T/brain VICAR_HOST_DIR=$T/host npm start
curl -sk https://127.0.0.1:3177/api/status   # in a second shell: JSON with "setup":false
```

When you are done, stop its host (`VICAR_HOST_DIR=$T/host node bin/vicar.js host
stop`), which outlives Vicar, and delete `$T`. Never leave out `VICAR_HOST_DIR`
there: without it this stops the real host with every agent on this machine, maybe
you too, and as a service it stays off until someone starts it. In a checkout with
a host version before 0.3.1 it does so even with `VICAR_HOST_DIR`: there, send
SIGTERM to the pid from `VICAR_HOST_DIR=$T/host node bin/vicar.js host status`.
`VICAR_SPEECH_MODELS=off` keeps a connecting page from downloading and loading the
voice (330 MB of files, 900 MB of RAM); leave it out only to test speech.

Threads you start there use the agents and accounts of this machine and count
towards their limits. After a change in `host/`, try it in a test instance. The
real host gets it with an update: `vicar.service` restarts the one next to it on a
deploy, other servers are updated in *Settings → Machines*.
All variables: `node bin/vicar.js help` and the README.

## Test

```sh
npm run check                     # syntax of every server and web file
npm test                          # all tests, 30 s to 3 min depending on the machine; GitHub runs them on every push
node --test test/ask.test.js      # one file
```

The tests use temporary folders, a real host with a fake agent
(`test/fake-agent.js`) and stand-ins for the CLIs (`test/fake-clis.js`). `test/browser.test.js` needs
Chrome or Chromium (on the `PATH`, or `CHROME=<program>`) and is skipped without. A new test that imports Vicar
modules sets `VICAR_DATA_DIR` to a temp dir before the import (`test/helpers.js`).

Every temporary folder comes from `tempDir()` in `test/helpers.js`, also in a
one-off script that drives the UI: it is removed at the end, on errors and on
Ctrl+C, and a later run removes what a killed one left. A child process that
writes there goes through `endWithTest()`. A script that starts the server
imports `test/app-helpers.js`, which also keeps the voice from being downloaded.

Phone app, needs Flutter (`app/README.md`): `flutter test` and `flutter analyze`
in `app/`; `scripts/build-android.sh` builds the APK into `dist/`.

Desktop app, needs Rust and WebKitGTK (`desktop/README.md`): `cargo test` and
`cargo clippy` in `desktop/`; `scripts/build-desktop.sh` builds it into `dist/`.
It loads the web UI live, so web changes need no new build.

## Conventions

- After a change in `host/`, raise the version in `host/package.json` (and its lock
  file): Vicar offers other servers an update only when the version differs.
- After a change in `desktop/`, raise the version in `desktop/Cargo.toml` (and its
  lock file): the app offers itself as an update only when it is higher.
- New UI text goes through `tr()`, with its German entry in `web/js/de.js`.
- This repository is public: no real addresses, host names, local paths or
  credentials in code, docs, tests or screenshots.
