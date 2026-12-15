// TLS material. Browsers only grant microphone access on secure origins, so
// Vicar serves HTTPS by default with a self-signed certificate (valid for the
// machine's hostnames and IPs). Bring your own with VICAR_TLS_CERT/KEY.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import selfsigned from 'selfsigned';
import { paths, ensureDir, writeFileAtomic } from './config.js';
import { logger } from './log.js';

const log = logger('tls');

export async function loadTls() {
  if (process.env.VICAR_TLS_CERT && process.env.VICAR_TLS_KEY) {
    return { cert: fs.readFileSync(process.env.VICAR_TLS_CERT), key: fs.readFileSync(process.env.VICAR_TLS_KEY), selfSigned: false };
  }
  const certFile = path.join(paths.tlsDir, 'cert.pem');
  const keyFile = path.join(paths.tlsDir, 'key.pem');
  if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), selfSigned: true };
  }
  ensureDir(paths.tlsDir);
  const host = os.hostname();
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 2, value: host },
    { type: 7, ip: '127.0.0.1' },
  ];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) if (ni.family === 'IPv4' && !ni.internal) altNames.push({ type: 7, ip: ni.address });
  }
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
  return { cert: pems.cert, key: pems.private, selfSigned: true };
}
