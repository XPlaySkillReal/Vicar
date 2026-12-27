// Puts Vicar's app (host/) on another server over the SSH connection Vicar
// has: its files, a Node.js of its own where the server has none that is new
// enough, its packages, and a systemd service. Threads that are there already
// stay; turns that run go on after the restart.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOST_DIR } from './transports.js';
import { tr } from '../../web/js/i18n.js';

export const HOST_VERSION = JSON.parse(fs.readFileSync(path.join(HOST_DIR, 'package.json'), 'utf8')).version;
const FILES = ['package.json', 'package-lock.json', 'bin', 'src'];
const NODE_LINE = 'latest-v22.x';

/** Everything that is installed over there lives in this one folder. */
const BASE = '$HOME/.local/share/vicar-host';

export const NODE_SCRIPT = `set -eu
base="${BASE}"; mkdir -p "$base"; chmod 700 "$base"
good() { [ -x "$1" ] && "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 20 || (a === 20 && b >= 11) ? 0 : 1)' 2>/dev/null && [ -e "$(dirname "$1")/npm" ]; }
for n in "$base/node/bin/node" "$(command -v node || true)" /usr/local/bin/node /opt/homebrew/bin/node; do
  if good "$n"; then printf 'node=%s\\n' "$n"; exit 0; fi
done
case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "no Node.js for this system" >&2; exit 7 ;; esac
case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) echo "no Node.js for this processor" >&2; exit 7 ;; esac
if command -v curl >/dev/null; then get() { curl -fsSL --retry 2 "$1"; }; elif command -v wget >/dev/null; then get() { wget -qO- "$1"; }; else echo "curl or wget is needed on that server" >&2; exit 7; fi
from=https://nodejs.org/dist/${NODE_LINE}
line=$(get "$from/SHASUMS256.txt" | grep -E "node-v[0-9.]+-$os-$arch\\.tar\\.gz$" | head -n 1)
[ -n "$line" ] || { echo "nodejs.org has no Node.js for this server" >&2; exit 7; }
sum=\${line%% *}; name=\${line##* }
tmp=$(mktemp -d "$base/node.XXXXXX"); trap 'rm -rf "$tmp"' EXIT
get "$from/$name" > "$tmp/$name"
if command -v sha256sum >/dev/null; then have=$(sha256sum "$tmp/$name"); else have=$(shasum -a 256 "$tmp/$name"); fi
[ "\${have%% *}" = "$sum" ] || { echo "the Node.js download was damaged" >&2; exit 7; }
mkdir "$tmp/out"; tar -xzf "$tmp/$name" -C "$tmp/out" --strip-components=1
rm -rf "$base/node"; mv "$tmp/out" "$base/node"
printf 'node=%s\\n' "$base/node/bin/node"`;

/** Unpacks what comes on standard input next to the old version, and only then takes its place. */
export const appScript = (node) => `set -eu
base="${BASE}"; node='${node}'; PATH="$(dirname "$node"):$PATH"; export PATH
rm -rf "$base/app.new"; mkdir -p "$base/app.new"; tar -xzf - -C "$base/app.new"
cd "$base/app.new"; npm ci --omit=optional --no-audit --no-fund --loglevel=error >&2
"$node" bin/vicar-host.js version >/dev/null
if [ -d "$base/app" ]; then rm -rf "$base/app.old"; mv "$base/app" "$base/app.old"; fi
mv "$base/app.new" "$base/app"; cd "$base/app"
if "$node" bin/vicar-host.js install >&2; then rm -rf "$base/app.old"; echo installed; exit 0; fi
if [ -d "$base/app.old" ]; then rm -rf "$base/app"; mv "$base/app.old" "$base/app"; "$node" "$base/app/bin/vicar-host.js" install >&2 || true; fi
echo "Vicar's app did not start on that server" >&2; exit 8`;

/** The host's files as a compressed archive. */
export function packHost() {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-czf', '-', '-C', HOST_DIR, ...FILES], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err.trim() || 'tar failed'))));
  });
}

/** @param {{ exec: (script: string, timeoutMs: number, input?: Buffer) => Promise<string> }} transport */
export async function installHost(transport, onStep = () => {}) {
  onStep(tr('Looking for Node.js on that server'));
  const node = /^node=(\/[^'\n]+)$/m.exec(await transport.exec(NODE_SCRIPT, 5 * 60_000))?.[1];
  if (!node) throw new Error(tr('Node.js could not be set up on that server.'));
  onStep(tr("Copying Vicar's app and its packages"));
  const out = await transport.exec(appScript(node), 5 * 60_000, await packHost());
  if (!/^installed$/m.test(out)) throw new Error(tr("Vicar's app could not be installed on that server."));
}
