#!/usr/bin/env node
// Vicar command line.
//   vicar                 start the server
//   vicar reset-password  forget the password AND the encrypted vault (machines, keys)
//   vicar help

import fs from 'node:fs';
import readline from 'node:readline/promises';
import { DATA_DIR, paths } from '../src/config.js';

const cmd = process.argv[2] ?? 'start';

if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  console.log(`Vicar - voice-first command center for coding agents in herdr

Usage:
  vicar                  Start the server (default https://localhost:3077)
  vicar reset-password   Delete the password and the encrypted vault, then set up again
  vicar help             Show this help

Environment:
  VICAR_PORT, VICAR_HOST       Listen address (default 0.0.0.0:3077)
  VICAR_TLS=off                Serve plain HTTP (e.g. behind a TLS reverse proxy)
  VICAR_TLS_CERT, VICAR_TLS_KEY  Use your own certificate
  VICAR_DATA_DIR               Where settings, vault and models live (default ./data)
  VICAR_HERDR_SESSION          Named herdr session on this computer (default: the default session)
  VICAR_BRAIN_DIR              Working folder of the orchestrator agent here (default ~/.cache/vicar/brain)
  VICAR_SPEECH_MODELS=off      Do not download or preload speech models; the browser speaks (test instances)
  VICAR_LOG_LEVEL              debug | info | warn | error

Data directory: ${DATA_DIR}`);
  process.exit(0);
}

if (cmd === 'reset-password') {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    'This deletes your Vicar password and the encrypted vault (saved machines, SSH keys). Type "reset" to continue: ',
  );
  rl.close();
  if (answer.trim() !== 'reset') {
    console.log('Cancelled.');
    process.exit(1);
  }
  for (const f of [paths.auth, paths.vault]) {
    try {
      fs.rmSync(f);
    } catch {
      /* not there */
    }
  }
  console.log('Done. Start Vicar and open the page to set a new password.');
  process.exit(0);
}

if (cmd !== 'start') {
  console.error(`Unknown command "${cmd}". Try: vicar help`);
  process.exit(2);
}

const { createApp } = await import('../src/app.js');
const app = await createApp();
await app.listen();

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    await app.shutdown();
    process.exit(0);
  });
}
