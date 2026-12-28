// The Linux desktop app's updates: the build this Vicar hands out, and the
// command that installs it. The page compares the versions (web/js/desktop.js),
// the app fetches and replaces itself (desktop/src/update.rs).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from './config.js';
import { httpError, sendFile } from './http/http.js';
import { shQuote } from './shell.js';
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

const plain = (s) => (/^[\w./:@-]+$/.test(s) ? s : shQuote(s));

/**
 * The install command for the PC, for the address its page has open: the app
 * keeps exactly that one. `host` is the Host header.
 */
export function installCommand({ host, user = os.userInfo().username, node = process.execPath, root = ROOT_DIR }) {
  let url;
  try {
    url = new URL(`https://${host}`);
  } catch {
    return null;
  }
  const remote = `VICAR_URL=${plain(url.origin)} ${plain(node)} ${plain(path.join(root, 'scripts', 'desktop-installer.js'))}`;
  return `ssh ${plain(`${user}@${url.hostname.replace(/^\[|\]$/g, '')}`)} ${shQuote(remote)} | sh`;
}

export function setupDesktop({ r }) {
  r.on('GET', '/api/app/desktop', (ctx) => ({ arch: ARCH, version: desktopVersion(), command: installCommand({ host: ctx.req.headers.host }) }));

  r.on('GET', '/api/app/desktop/program', (ctx) => {
    const version = desktopVersion();
    if (!version) throw httpError(404, tr('This Vicar has no desktop app to hand out yet.'));
    ctx.res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': version.size,
      'content-disposition': 'attachment; filename="vicar-desktop"',
      'cache-control': 'no-store',
    });
    sendFile(PROGRAM, ctx.res);
    ctx.raw = true;
  });
}
