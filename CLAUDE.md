# Vicar

Node.js server (`bin/`, `src/`) and web UI (`web/`), plain ES modules without a
build step, plus a Flutter phone app (`app/`)
and a Rust desktop app for Linux (`desktop/`). How it fits together:
[docs/architecture.md](docs/architecture.md).

## Start

`npm install` once, then `npm start` (https://localhost:3077, self-signed
certificate) or `npm run dev` (restarts on changes in `src/` and `bin/`).

A plain start connects to the herdr on this machine and uses `./data`. For a
test instance, keep it away from both:

```sh
T=$(mktemp -d -p /var/tmp)   # /tmp is often kept in RAM
VICAR_PORT=3177 VICAR_HOST=127.0.0.1 VICAR_DATA_DIR=$T/data VICAR_SPEECH_MODELS=off \
VICAR_BRAIN_DIR=$T/brain VICAR_HERDR_SOCKET=$T/none.sock npm start
curl -sk https://127.0.0.1:3177/api/status   # in a second shell: JSON with "setup":false
```

Delete `$T` when you are done. `VICAR_SPEECH_MODELS=off` keeps a connecting page
from downloading and loading the voice (330 MB of files, 900 MB of RAM); leave it
out only to test speech.

It then logs "herdr socket not found", which is expected. To see real sessions,
leave out `VICAR_HERDR_SOCKET`; that instance can then type into those agents.
All variables: `node bin/vicar.js help` and the README.

## Test

```sh
npm run check                     # syntax of every server and web file
npm test                          # all tests, about 30 s; GitHub runs them on every push
node --test test/cache.test.js    # one file
```

The tests use temporary folders and a fake herdr. `test/browser.test.js` needs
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

- New UI text goes through `tr()`, with its German entry in `web/js/de.js`.
- This repository is public: no real addresses, host names, local paths or
  credentials in code, docs, tests or screenshots.
