// TLS material. Browsers only grant microphone access on secure origins, so
// Vicar serves HTTPS by default with a self-signed certificate (valid for the
// machine's hostnames and IPs). Bring your own with VICAR_TLS_CERT/KEY.

import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import selfsigned from 'selfsigned';
import { paths, ensureDir, writeFileAtomic } from './config.js';
import { logger } from './log.js';

const log = logger('tls');

/** This computer's IPv4 addresses in its networks. */
export function lanAddresses() {
  return Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).filter((ni) => ni.family === 'IPv4' && !ni.internal).map((ni) => ni.address));
}

const DAY = 24 * 3600 * 1000;
export const RENEW_DAYS = 60; // before the end, how early to say so

/** Until when a certificate is good, and whether it is one Vicar made. */
export function certificateState(cert, now = Date.now()) {
  if (!cert) return null;
  const x = new X509Certificate(cert);
  const until = Date.parse(x.validTo);
  const days = Math.floor((until - now) / DAY);
  return { until, days, soon: days < RENEW_DAYS, own: !(process.env.VICAR_TLS_CERT && process.env.VICAR_TLS_KEY) };
}

/**
 * Put Vicar's own certificate aside; the next start makes a new one. Never by
 * itself: phones and the desktop app know the old one and have to be told.
 */
export function retireCertificate() {
  let gone = false;
  for (const name of ['cert.pem', 'key.pem']) {
    const file = path.join(paths.tlsDir, name);
    if (!fs.existsSync(file)) continue;
    fs.renameSync(file, `${file}.old`);
    gone = true;
  }
  return gone;
}

export async function loadTls() {
  if (process.env.VICAR_TLS_CERT && process.env.VICAR_TLS_KEY) {
    return { cert: fs.readFileSync(process.env.VICAR_TLS_CERT), key: fs.readFileSync(process.env.VICAR_TLS_KEY) };
  }
  const certFile = path.join(paths.tlsDir, 'cert.pem');
  const keyFile = path.join(paths.tlsDir, 'key.pem');
  if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
  }
  ensureDir(paths.tlsDir);
  const host = os.hostname();
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 2, value: host },
    { type: 7, ip: '127.0.0.1' },
  ];
  for (const ip of lanAddresses()) altNames.push({ type: 7, ip });
  const notAfter = new Date();
  notAfter.setFullYear(notAfter.getFullYear() + 3);
  const pems = await selfsigned.generate([{ name: 'commonName', value: `Vicar on ${host}` }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notAfterDate: notAfter,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });
  writeFileAtomic(certFile, pems.cert, 0o644);
  writeFileAtomic(keyFile, pems.private, 0o600);
  log.info(`created a self-signed certificate (${pems.fingerprint})`);
  return { cert: pems.cert, key: pems.private };
}
