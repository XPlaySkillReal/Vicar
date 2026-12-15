#!/usr/bin/env node
// Syntax-checks every JavaScript file of the project (server and web).

import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dirs = ['bin', 'src', 'scripts', 'test', 'web/js'];
const files = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith('.js') || p.endsWith('.mjs')) files.push(p);
  }
}

for (const d of dirs) {
  try {
    walk(join(root, d));
  } catch {
    /* missing dir */
  }
}

let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed++;
    console.error(`✗ ${relative(root, f)}\n${r.stderr}`);
  }
}
console.log(failed ? `${failed} of ${files.length} files have syntax errors.` : `✓ ${files.length} files OK`);
process.exit(failed ? 1 : 0);
