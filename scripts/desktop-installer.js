#!/usr/bin/env node
// Makes the shell script that installs the desktop app on the PC it runs on.
// Vicar hands it out under Settings → Desktop app (src/desktop.js). Who has
// SSH access to Vicar's machine can also run this file there, piped into a
// shell on the PC:
//
//   ssh <vicar-server> node <vicar-folder>/scripts/desktop-installer.js | sh
//
// The script carries the app itself, Vicar's address (the one the PC just
// used for SSH) and, if Vicar signs its own certificate, that certificate, so
// the app trusts exactly this one. SSH vouches for all of it.
//
// VICAR_URL overrides the address, VICAR_PORT the port (default 3077).

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { shQuote as quote } from '../src/shell.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const UNENCRYPTED = 'The desktop app only connects over https. Leave VICAR_TLS on, or set VICAR_URL=https://… to the address of your TLS proxy.';
const APP_ID = 'io.github.xplayskillreal.Vicar';
const ICONS = path.join(ROOT, 'scripts', 'desktop-icon');

/** Vicar's address as the PC sees it: SSH_CONNECTION is "client port server port". */
export function vicarUrl(env) {
  if (env.VICAR_URL) {
    const { protocol, origin } = new URL(env.VICAR_URL);
    if (protocol !== 'https:') throw new Error(UNENCRYPTED);
    return origin;
  }
  const host = String(env.SSH_CONNECTION ?? '').split(' ')[2];
  if (!net.isIP(host ?? '')) throw new Error('Run this over SSH, or set VICAR_URL=https://<server>:3077.');
  return `https://${net.isIPv6(host) ? `[${host}]` : host}:${env.VICAR_PORT || 3077}`;
}

/** { tls, pem }: does Vicar speak TLS there, and its certificate if no authority vouches for it. */
export function probe({ host, port, servername }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername, rejectUnauthorized: false }, () => {
      const raw = socket.getPeerCertificate().raw;
      const pem = `-----BEGIN CERTIFICATE-----\n${raw.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;
      resolve({ tls: true, pem: socket.authorized ? null : pem });
      socket.destroy();
    });
    socket.setTimeout(5000, () => socket.destroy(new Error('timed out')));
    socket.on('error', (err) => {
      if (/wrong version number|packet length too long|http request/i.test(err.message)) resolve({ tls: false, pem: null });
      else reject(new Error(`Vicar does not answer on ${host}:${port} (${err.message}). Is it running?`));
    });
  });
}

/** The app's icon: { svg, pngs: { 16: Buffer, … } }, drawn from the SVG for desktops that want pixels. */
export function appIcon(dir = ICONS) {
  const sizes = fs.readdirSync(dir).map((f) => /^(\d+)\.png$/.exec(f)?.[1]).filter(Boolean).sort((a, b) => a - b);
  return { svg: fs.readFileSync(path.join(dir, 'vicar.svg'), 'utf8'), pngs: Object.fromEntries(sizes.map((n) => [n, fs.readFileSync(path.join(dir, `${n}.png`))])) };
}

const base64 = (data) => data.toString('base64').replace(/.{76}/g, '$&\n');

/** The script. Everything is in functions and starts on the last line, so half a download does nothing. */
export function installScript({ url, pem, binary, icon, arch }) {
  return `#!/bin/sh
# Installs the Vicar desktop app for the current user.
set -eu
APP_ID=${APP_ID}

binary() {
  base64 -d <<'VICAR_EOF'
${base64(binary)}
VICAR_EOF
}

icon() {
  cat <<'VICAR_EOF'
${icon.svg.trim()}
VICAR_EOF
}

# The icon in one size, in pixels.
png() {
  mkdir -p "$data/icons/hicolor/$1x$1/apps"
  base64 -d >"$data/icons/hicolor/$1x$1/apps/$APP_ID.png"
}

fail() { echo "Vicar: $*" >&2; exit 1; }

# What the program needs from the system. ldd names libraries that are missing.
packages() {
  program=$1
  if command -v pacman >/dev/null; then
    set --
    for p in webkit2gtk-4.1 bubblewrap xdg-dbus-proxy gst-plugins-base gst-plugins-good; do
      pacman -Qq "$p" >/dev/null 2>&1 || set -- "$@" "$p"
    done
    if [ $# -gt 0 ]; then
      echo "Vicar needs these packages: $*"
      if [ "$(id -u)" = 0 ]; then pacman -S --needed --noconfirm "$@" </dev/null
      else sudo pacman -S --needed --noconfirm "$@" </dev/null
      fi || fail "installing them failed. If files were not found, update the system first (sudo pacman -Syu)."
    fi
  fi
  if ldd "$program" 2>&1 | grep -E 'not found' >&2; then
    fail "the libraries above are missing. Install WebKitGTK (webkit2gtk-4.1) and run this again."
  fi
}

main() {
  [ "$(uname -s)-$(uname -m)" = ${quote(`Linux-${arch}`)} ] || fail "this build is for Linux on ${arch}."
  bin=$HOME/.local/bin
  data=\${XDG_DATA_HOME:-$HOME/.local/share}
  config=\${XDG_CONFIG_HOME:-$HOME/.config}/vicar-desktop
  mkdir -p "$bin" "$data/applications" "$data/icons/hicolor/scalable/apps" "$config"

  # Next to its final place, then renamed: works while the app is running.
  new=$bin/.vicar-desktop.new
  trap 'rm -f "$new"' EXIT
  binary >"$new"
  chmod 755 "$new"
  packages "$new"

  printf '%s\\n' ${quote(url)} >"$config/url"
${
  pem
    ? `  cat >"$config/cert.pem" <<'VICAR_EOF'
${pem}
VICAR_EOF`
    : '  rm -f "$config/cert.pem"'
}
  chmod 700 "$config"
  icon >"$data/icons/hicolor/scalable/apps/$APP_ID.svg"
${Object.entries(icon.pngs).map(([size, data]) => `  png ${size} <<'VICAR_EOF'\n${base64(data)}\nVICAR_EOF`).join('\n')}
  cat >"$data/applications/$APP_ID.desktop" <<VICAR_EOF
[Desktop Entry]
Type=Application
Name=Vicar
Comment=Talk to all your coding agents
Comment[de]=Sprich mit all deinen Coding-Agenten
Exec="$bin/vicar-desktop"
Icon=$APP_ID
Terminal=false
Categories=Development;
StartupWMClass=$APP_ID
VICAR_EOF
  mv -f "$new" "$bin/vicar-desktop"
  # Menus notice new files by themselves; this only makes it quicker.
  update-desktop-database "$data/applications" 2>/dev/null || true
  touch "$data/icons/hicolor" 2>/dev/null || true
  echo "Vicar is installed and opens ${url}. Start it from the application menu or with $bin/vicar-desktop (if it is open now, close it first)."
}

main
`;
}

async function run() {
  // Checked on this machine, at the address the PC will use.
  const target = new URL(vicarUrl(process.env));
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const found = await probe({ host, port: Number(target.port) || 443, servername: net.isIP(host) ? undefined : host });
  if (!found.tls) throw new Error(UNENCRYPTED);
  const url = target.origin;
  const arch = 'x86_64';
  const file = path.join(ROOT, 'dist', `vicar-desktop-${arch}`);
  if (!fs.existsSync(file)) throw new Error(`${file} is missing. Build it with scripts/build-desktop.sh.`);
  process.stdout.write(installScript({ url, pem: found.pem, binary: fs.readFileSync(file), icon: appIcon(), arch }));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((err) => {
    console.error(`Vicar: ${err.message}`);
    process.exitCode = 1;
  });
}
