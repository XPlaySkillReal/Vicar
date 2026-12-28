// The desktop app's installer: the script it prints, run by a real shell in a
// temporary home. The app itself is a stand-in here.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = dir;
const { appIcon, installScript, probe, vicarUrl } = await import('../scripts/desktop-installer.js');
const { loadTls } = await import('../src/tls.js');

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const icon = appIcon();
const linux = process.platform === 'linux' && process.arch === 'x64';

test('the address is the one the PC used for SSH', () => {
  assert.equal(vicarUrl({ SSH_CONNECTION: '192.168.0.20 50000 192.168.0.10 22' }), 'https://192.168.0.10:3077');
  assert.equal(vicarUrl({ SSH_CONNECTION: 'fd00::2 50000 fd00::1 22', VICAR_PORT: '4000' }), 'https://[fd00::1]:4000');
  assert.equal(vicarUrl({ VICAR_URL: 'https://vicar.example.com/', SSH_CONNECTION: 'a b c d' }), 'https://vicar.example.com');
  assert.throws(() => vicarUrl({}), /over SSH/);
  assert.throws(() => vicarUrl({ VICAR_URL: 'http://vicar.example.com' }), /only connects over https/);
});

test('the probe brings back a self-signed certificate and notices plain HTTP', async () => {
  const { cert, key } = await loadTls();
  const secure = https.createServer({ cert, key });
  const plain = http.createServer();
  try {
    const found = await probe({ host: '127.0.0.1', port: await listen(secure) });
    assert.equal(found.tls, true);
    assert.equal(found.pem.trim(), String(cert).trim().replace(/\r/g, ''));
    assert.deepEqual(await probe({ host: '127.0.0.1', port: await listen(plain) }), { tls: false, pem: null });
  } finally {
    secure.close();
    plain.close();
  }
  await assert.rejects(probe({ host: '127.0.0.1', port: 1 }), /does not answer/);
});

test('the script installs the app, its launcher and its settings; again, it replaces them', { skip: !linux }, () => {
  const home = path.join(dir, "it's home");
  fs.mkdirSync(home);
  const binary = fs.readFileSync('/bin/true');
  const install = (options) => {
    const script = installScript({ url: 'https://192.168.0.10:3077', pem: 'CERT', icon, arch: 'x86_64', binary, ...options });
    // No package manager in reach: that part needs a real Arch system.
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const tool of ['sh', 'uname', 'mkdir', 'rm', 'base64', 'cat', 'chmod', 'ldd', 'grep', 'mv', 'touch', 'bash']) {
      const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      if (found && !fs.existsSync(path.join(bin, tool))) fs.symlinkSync(found, path.join(bin, tool));
    }
    return spawnSync(path.join(bin, 'sh'), { input: script, encoding: 'utf8', env: { HOME: home, PATH: bin } });
  };
  const at = (p) => path.join(home, p);

  const first = install({});
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(fs.readFileSync(at('.local/bin/vicar-desktop')), binary);
  assert.equal(fs.statSync(at('.local/bin/vicar-desktop')).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(at('.config/vicar-desktop/url'), 'utf8'), 'https://192.168.0.10:3077\n');
  assert.equal(fs.readFileSync(at('.config/vicar-desktop/cert.pem'), 'utf8'), 'CERT\n');
  assert.equal(fs.statSync(at('.config/vicar-desktop')).mode & 0o777, 0o700);
  const launcher = fs.readFileSync(at('.local/share/applications/io.github.xplayskillreal.Vicar.desktop'), 'utf8');
  assert.ok(launcher.includes(`Exec="${at('.local/bin/vicar-desktop')}"\n`));

  const icons = at('.local/share/icons/hicolor');
  assert.equal(fs.readFileSync(path.join(icons, 'scalable/apps/io.github.xplayskillreal.Vicar.svg'), 'utf8'), icon.svg);
  assert.deepEqual(Object.keys(icon.pngs), ['16', '22', '24', '32', '48', '64', '128', '256', '512']);
  for (const [size, png] of Object.entries(icon.pngs)) {
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [Number(size), Number(size)]);
    assert.deepEqual(fs.readFileSync(path.join(icons, `${size}x${size}/apps/io.github.xplayskillreal.Vicar.png`)), png);
  }

  const second = install({ url: 'https://192.168.0.11:3077', pem: null });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(at('.config/vicar-desktop/url'), 'utf8'), 'https://192.168.0.11:3077\n');
  assert.ok(!fs.existsSync(at('.config/vicar-desktop/cert.pem')));

  const wrong = install({ arch: 'riscv64' });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /riscv64/);
});

test('with pacman, only the missing packages are installed', { skip: !linux }, () => {
  const bin = path.join(dir, 'pacman-bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'pacman.log');
  // `pacman -Qq <package>` answers from $HAVE. An install is logged with its
  // umask: a strict one would leave system files only root can read.
  const pacman = `#!/bin/sh\n[ "$1" = -Qq ] && { case " $HAVE " in *" $2 "*) exit 0;; esac; exit 1; }\necho "$(umask) $*" >>'${log}'\n`;
  fs.writeFileSync(path.join(bin, 'pacman'), pacman, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  const script = installScript({ url: 'https://192.168.0.10:3077', pem: null, icon, arch: 'x86_64', binary: fs.readFileSync('/bin/true') });
  const install = (name, have) => {
    const home = path.join(dir, name);
    fs.mkdirSync(home);
    const r = spawnSync('sh', { input: script, encoding: 'utf8', env: { HOME: home, HAVE: have, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.ok(fs.existsSync(path.join(home, '.local/bin/vicar-desktop')));
  };
  install('all-there', 'webkit2gtk-4.1 bubblewrap xdg-dbus-proxy gst-plugins-base gst-plugins-good');
  assert.ok(!fs.existsSync(log));
  install('one-missing', 'webkit2gtk-4.1 bubblewrap xdg-dbus-proxy gst-plugins-base');
  assert.equal(fs.readFileSync(log, 'utf8'), `${process.umask().toString(8).padStart(4, '0')} -S --needed --noconfirm gst-plugins-good\n`);
});

test('half a download does nothing', { skip: !linux }, () => {
  const home = path.join(dir, 'half');
  fs.mkdirSync(home);
  const script = installScript({ url: 'https://192.168.0.10:3077', pem: null, icon, arch: 'x86_64', binary: Buffer.alloc(9000, 1) });
  for (const part of [0.3, 0.9]) spawnSync('sh', { input: script.slice(0, script.length * part), env: { HOME: home, PATH: process.env.PATH } });
  assert.deepEqual(fs.readdirSync(home), []);
});
