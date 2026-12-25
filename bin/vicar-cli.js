#!/usr/bin/env node
// `vicar` for the orchestrator agent on the machine Vicar runs on. The agent
// runs it in its shell (Vicar writes a small wrapper into the agent's folder);
// it sends the arguments to Vicar on 127.0.0.1 and prints the answer.
//   vicar-cli.js <config.json> <command> [args...]
// A lone "-" argument (or --option=-) stands for text read from stdin.

import fs from 'node:fs';
import http from 'node:http';

const [confPath, ...argv] = process.argv.slice(2);

function fail(msg, code = 2) {
  process.stderr.write(`vicar: ${msg}\n`);
  process.exit(code);
}

let conf;
try {
  conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
} catch {
  fail('this command only works inside the orchestrator session Vicar started.');
}

const stdin = argv.some((a) => a === '-' || /^--[\w-]+=-$/.test(a)) ? fs.readFileSync(0, 'utf8') : undefined;
const body = JSON.stringify({ argv, stdin });
const url = new URL(conf.url);
const req = http.request(
  {
    hostname: url.hostname,
    port: url.port,
    path: url.pathname,
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${conf.token}` },
    timeout: 15 * 60 * 1000,
  },
  (res) => {
    let out = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (out += c));
    res.on('end', () => {
      if (out) process.stdout.write(out.endsWith('\n') ? out : out + '\n');
      process.exit(res.statusCode === 200 ? 0 : 1);
    });
  },
);
req.on('error', () => fail('cannot reach Vicar. Is it running?'));
req.on('timeout', () => req.destroy(new Error('timeout')));
req.end(body);
