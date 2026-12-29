// The Linux desktop app: the build this Vicar hands out, the installer that
// puts it on a PC, and how the app stays signed in. The page compares the versions (web/js/desktop.js),
// the app fetches and replaces itself (desktop/src/update.rs).

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ROOT_DIR } from './config.js';
import { isDesktop } from './devices.js';
import { clientOf, httpError, sendFile } from './http/http.js';
import { appIcon, installScript, probe } from '../scripts/desktop-installer.js';
import { tr } from '../web/js/i18n.js';

const ARCH = 'x86_64';
/** What scripts/build-desktop.sh leaves, and what a deploy carries. */
const PROGRAM = path.join(ROOT_DIR, 'dist', `vicar-desktop-${ARCH}`);

/** { name, size, sha256 } of that build; null without one, or when the version file belongs to another. */
export function desktopVersion(program = PROGRAM) {
  try {
    const v = JSON.parse(fs.readFileSync(`${program}.json`, 'utf8'));
    if (v.size !== fs.statSync(program).size || !/^\d+\.\d+\.\d+$/.test(v.name) || !/^[0-9a-f]{64}$/.test(v.sha256)) return null;
    return { name: v.name, size: v.size, sha256: v.sha256 };
  } catch {
    return null;
  }
}

/**
 * The installer for the PC that asks, for the address its page has open (the
 * app keeps exactly that one) and with the certificate it was answered with.
 * `req` came over https.
 */
async function installer(req, program) {
  const url = new URL(`https://${req.headers.host}`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const servername = net.isIP(host) ? undefined : host;
  let pem = null;
  if (req.socket.encrypted) {
    // Vicar's own port, on the address this very request came in at.
    ({ pem } = await probe({ host: req.socket.localAddress, port: req.socket.localPort, servername }));
  } else {
    // Behind a proxy the certificate is the proxy's. If this machine cannot
    // reach it, the app relies on the PC's own trust store, and stays closed
    // if that does not know the certificate.
    pem = await probe({ host, port: Number(url.port) || 443, servername }).then((found) => found.pem, () => null);
  }
  return installScript({ url: url.origin, pem, binary: await fs.promises.readFile(program), icon: appIcon(), arch: ARCH });
}

const installerName = (version) => `vicar-desktop-${version.name}.sh`;

export function setupDesktop({ r, auth, devices, vault, program = PROGRAM }) {
  r.on('GET', '/api/app/desktop', (ctx) => {
    const version = desktopVersion(program);
    const { secure } = clientOf(ctx.req);
    return { arch: ARCH, version, secure, installer: version && secure ? installerName(version) : null };
  });

  // The app and all it needs to know in one file, over the connection you are
  // signed in with: nobody needs an account on Vicar's machine for it.
  r.on('GET', '/api/app/desktop/installer', async (ctx) => {
    const version = desktopVersion(program);
    if (!version) throw httpError(404, tr('This Vicar has no desktop app to hand out yet.'));
    if (!clientOf(ctx.req).secure) throw httpError(409, tr('The desktop app only connects over https. Open this page over https first.'));
    const script = await installer(ctx.req, program);
    // Not a type a page could show: the app and browsers save it.
    ctx.res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': Buffer.byteLength(script),
      'content-disposition': `attachment; filename="${installerName(version)}"`,
      'cache-control': 'no-store',
    });
    ctx.res.end(script);
    ctx.raw = true;
  });

  // Sessions are only in memory, so a restart of Vicar (every update is one)
  // ends them. The app keeps a token of its own, as phones do, and gets a new
  // session for it. This is where a signed-in app gets that token.
  r.on('POST', '/api/desktop/pair', (ctx) => {
    if (ctx.device) throw httpError(403, tr('Only a page you signed in to can do this.'));
    const old = ctx.desktop;
    const { device, token } = devices.add({ name: ctx.body.name, platform: 'linux' });
    devices.keepVault(devices.get(device.id), token, vault);
    auth.bind(ctx.token, device.id);
    // One entry per app: a session cannot be used to leave a second one behind.
    if (old) devices.remove(old.id);
    return { token };
  });

  r.on('POST', '/api/desktop/session', (ctx) => {
    if (!isDesktop(ctx.device)) throw httpError(403, tr('Only the desktop app can do this.'));
    const token = auth.createSession(); // first, so that the old ones can go
    auth.endSessionsOf(ctx.device.id);
    auth.bind(token, ctx.device.id);
    ctx.setSession(token);
    return { ok: true };
  });

  r.on('GET', '/api/app/desktop/program', (ctx) => {
    const version = desktopVersion(program);
    if (!version) throw httpError(404, tr('This Vicar has no desktop app to hand out yet.'));
    ctx.res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': version.size,
      'content-disposition': 'attachment; filename="vicar-desktop"',
      'cache-control': 'no-store',
    });
    sendFile(program, ctx.res);
    ctx.raw = true;
  });
}
