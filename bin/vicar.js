#!/usr/bin/env node
// Vicar command line.
//   vicar                 start the server
//   vicar reset-password  forget the password, the encrypted vault (machines, keys) AND the paired phones
//   vicar renew-certificate  a new self-signed certificate at the next start
//   vicar setup-code      print the code the first page asks for
//   vicar remote ...      machines whose agents run here (see src/fleet/remotes.js)
//   vicar backup / restore  the data folder as one encrypted file
//   vicar host ...        the app that runs the agents on this computer (host/)
//   vicar help

import fs from 'node:fs';
import readline from 'node:readline/promises';
import { DATA_DIR, paths } from '../src/config.js';
import { logger } from '../src/log.js';

const cmd = process.argv[2] ?? 'start';

/** A line typed without showing it. */
async function askHidden(question) {
  if (!process.stdin.isTTY) throw new Error('There is no terminal to ask for the password. Use --password-file.');
  const { Writable } = await import('node:stream');
  const rl = readline.createInterface({ input: process.stdin, output: new Writable({ write: (_d, _e, done) => done() }), terminal: true });
  process.stdout.write(question);
  try {
    return await rl.question('');
  } finally {
    rl.close();
    process.stdout.write('\n');
  }
}

if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  console.log(`Vicar - voice-first command center for coding agents

Usage:
  vicar                  Start the server (default https://localhost:3077)
  vicar reset-password   Delete the password, the encrypted vault and all paired phones, then set up again
  vicar setup-code       Print the code the page asks for before the first password is set
  vicar renew-certificate  Have Vicar make a new certificate of its own at the next start; phones have to pair again
  vicar remote list      Machines without agents of their own: these run here and work there over SSH
  vicar remote key <name>            Print the public key to allow there (made on first use)
  vicar remote add <name> <address> --user <user> [--port 22] [--label L] < host-keys
                         host-keys: that machine's /etc/ssh/ssh_host_*_key.pub
  vicar remote test <name> [folder]  Try the connection, and with a folder an agent's shell
  vicar remote remove <name> [--force]   --force: although threads of it are still here
  vicar backup <file> [--password-file <file>]
                         Everything but speech models and uploads, encrypted with a password you choose
  vicar restore <file> [--password-file <file>]
                         Put a backup back; Vicar must be stopped. What was there is kept in a folder
  vicar host <command>   The app that runs the agents on this computer: start, stop, status, install, uninstall
  vicar help             Show this help

Environment:
  VICAR_PORT, VICAR_HOST       Listen address (default 0.0.0.0:3077)
  VICAR_TLS=off                Serve plain HTTP (e.g. behind a TLS reverse proxy)
  VICAR_TLS_CERT, VICAR_TLS_KEY  Use your own certificate
  VICAR_TRUSTED_PROXIES        Addresses of your reverse proxies, whose X-Forwarded-For and -Proto count
  VICAR_ALLOWED_HOSTS          Host names that lead to Vicar (default: any); plain addresses always do
  VICAR_DATA_DIR               Where settings, vault and models live (default ./data)
  VICAR_HOST_DIR               Where the threads of this computer live (default ~/.local/state/vicar-host)
  VICAR_HOST_SOCKET            Socket of Vicar's app on this computer (default: in that folder)
  VICAR_BRAIN_DIR              Working folder of the orchestrator agent here (default ~/.cache/vicar/brain)
  VICAR_SPEECH_MODELS=off      Do not download or preload speech models; the browser speaks (test instances)
  VICAR_LOG_LEVEL              debug | info | warn | error

Data directory: ${DATA_DIR}`);
  process.exit(0);
}

if (cmd === 'host') {
  const { spawnSync } = await import('node:child_process');
  const { HOST_BIN } = await import('../src/fleet/transports.js');
  process.exit(spawnSync(process.execPath, [HOST_BIN, ...process.argv.slice(3)], { stdio: 'inherit' }).status ?? 1);
}

if (cmd === 'remote') {
  const { parseArgs } = await import('node:util');
  const remotes = await import('../src/fleet/remotes.js');
  try {
    const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { user: { type: 'string' }, port: { type: 'string' }, label: { type: 'string' }, force: { type: 'boolean' } } });
    const [what = 'list', id, arg] = positionals;
    if (what !== 'list' && !id) throw new Error('Which one? Give its name.');
    if (what === 'list') for (const r of remotes.listRemotes()) console.log(`${r.id}\t${r.username}@${r.host}:${r.port}\t${r.label}`);
    else if (what === 'key') console.log(remotes.remoteKey(id));
    else if (what === 'add') {
      remotes.addRemote({ id, host: arg, label: values.label, username: values.user, port: values.port ? Number(values.port) : undefined, hostKeys: fs.readFileSync(0, 'utf8') });
      console.log(`${id} is set up.`);
    } else if (what === 'test') {
      await remotes.testRemote(id);
      console.log(arg ? `Commands run on ${await remotes.testShell(id, arg)}.` : 'The connection works.');
    } else if (what === 'remove') console.log(remotes.removeRemote(id, { force: values.force }) ? `${id} is removed.` : `There is no ${id}.`);
    else throw new Error(`Unknown: remote ${what}. See vicar help.`);
  } catch (err) {
    console.error(err.code === 'STILL_OPEN' ? `${err.message} Or use --force: Vicar then shows them until they are deleted.` : err.message);
    process.exit(1);
  }
  process.exit(0);
}

if (cmd === 'backup' || cmd === 'restore') {
  const { parseArgs } = await import('node:util');
  const { backup, restore, runningPid } = await import('../src/backup.js');
  try {
    const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { 'password-file': { type: 'string' } } });
    if (positionals.length !== 1) throw new Error(`Usage: vicar ${cmd} <file> [--password-file <file>]`);
    const [file] = positionals;
    if (cmd === 'restore' && runningPid()) throw new Error(`Vicar is running (process ${runningPid()}). Stop it first. If that is another program, delete vicar.pid in ${DATA_DIR}.`);
    const fromFile = values['password-file'];
    const password = fromFile ? fs.readFileSync(fromFile, 'utf8').replace(/\r?\n$/, '') : await askHidden('Password of the backup: ');
    if (cmd === 'backup') {
      if (!fromFile && (await askHidden('Again: ')) !== password) throw new Error('The passwords do not match.');
      const { files, skipped, bytes } = await backup(file, password);
      console.log(`${files.length} files, ${(bytes / 1e6).toFixed(1)} MB: ${file}\nWithout its password nobody can open it, you included.`);
      if (skipped.length) console.log(`Not in it, since they are links: ${skipped.join(', ')}`);
    } else {
      const { at, files, old } = await restore(file, password);
      console.log(`${files} files from ${at} are back in ${DATA_DIR}.${old ? `\nWhat was there before: ${old}` : ''}\nStart Vicar and sign in with the password from that time.`);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  process.exit(0);
}

if (cmd === 'renew-certificate') {
  const { retireCertificate } = await import('../src/tls.js');
  if (!retireCertificate()) {
    console.error('Vicar has no certificate of its own here.');
    process.exit(1);
  }
  console.log('Done. Restart Vicar: it then makes a new certificate. Pair every phone again and reinstall the desktop app, since they accept only the old one.');
  process.exit(0);
}

if (cmd === 'setup-code') {
  const { Auth } = await import('../src/auth.js');
  const code = new Auth(null).setupCode();
  console.log(code ?? 'Vicar is already set up.');
  process.exit(code ? 0 : 1);
}

if (cmd === 'reset-password') {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    'This deletes your Vicar password and the encrypted vault (saved machines, SSH keys), and unpairs all phones. Type "reset" to continue: ',
  );
  rl.close();
  if (answer.trim() !== 'reset') {
    console.log('Cancelled.');
    process.exit(1);
  }
  for (const f of [paths.auth, paths.vault, paths.devices, paths.setupCode]) {
    try {
      fs.rmSync(f);
    } catch {
      /* not there */
    }
  }
  console.log('Done. Restart Vicar and open the page to set a new password. It asks for the setup code Vicar then shows in its log.');
  process.exit(0);
}

if (cmd !== 'start') {
  console.error(`Unknown command "${cmd}". Try: vicar help`);
  process.exit(2);
}

const { createApp } = await import('../src/app.js');
const app = await createApp();
await app.listen();

// A mistake somewhere must not take the connections to all machines down with
// it: after a restart the vault stays locked until someone signs in.
const log = logger('vicar');
for (const ev of ['uncaughtException', 'unhandledRejection']) process.on(ev, (err) => log.error(`${ev}: ${err?.stack ?? err}`));

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    await app.shutdown();
    process.exit(0);
  });
}
