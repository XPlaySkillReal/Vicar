// Downloads a model file. It gets its name only once its SHA-256 is the one
// expected: these files are loaded by native code.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

/** `onProgress(done, size)`: bytes so far, and in all if the server says so. */
export async function download(url, file, { sha256, signal, onProgress }) {
  const part = `${file}.part`;
  try {
    const res = await fetch(url, { redirect: 'follow', signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const hash = crypto.createHash('sha256');
    let done = 0;
    let last = 0;
    const counter = new TransformStream({
      transform(chunk, ctrl) {
        hash.update(chunk);
        done += chunk.byteLength;
        if (Date.now() - last > 300) {
          last = Date.now();
          onProgress(done, Number(res.headers.get('content-length')));
        }
        ctrl.enqueue(chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), fs.createWriteStream(part, { mode: 0o600 }), { signal });
    if (hash.digest('hex') !== sha256) throw new Error(`${path.basename(file)} does not match its checksum; the download was damaged or changed.`);
    fs.renameSync(part, file);
  } finally {
    fs.rmSync(part, { force: true });
  }
}
