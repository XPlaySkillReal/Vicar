// What a turn changed: the project's files as a git tree before and after it.
// The trees are written with an index of our own, so nothing of the project's
// staging area, branch or history is touched.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentEnv, newId, run } from './util.js';

const MAX_DIFF = 2 << 20;
const TREE_MS = 15000;
// Settings of the project must not run programs of theirs.
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', '-c', 'diff.external='];

const git = (cwd, args, { env = {}, ...opts } = {}) => run('git', [...SAFE, ...args], { cwd, env: agentEnv({ GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...env }), ...opts });

export async function branchOf(cwd) {
  const r = await git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeoutMs: 5000 });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** The files as they are now, as a tree id; null outside a repository or when it takes too long. */
export async function snapshot(cwd) {
  const top = await git(cwd, ['rev-parse', '--show-toplevel', '--git-path', 'index'], { timeoutMs: 5000 });
  if (top.code !== 0) return null;
  const [root, index] = top.stdout.trim().split('\n');
  const own = path.join(os.tmpdir(), newId('vicar-index-'));
  try {
    // Starting from the project's index, only changed files are read.
    // Its time stays that of the original: by it git knows which files may have
    // changed in the same second unnoticed, and reads those. Rounded down, it reads rather too many.
    const from = path.resolve(cwd, index);
    const { mtimeMs } = (await fs.promises.stat(from).catch(() => null)) ?? {};
    if (mtimeMs !== undefined && (await fs.promises.copyFile(from, own).then(() => true, () => false))) await fs.promises.utimes(own, new Date(), Math.floor(mtimeMs / 1000));
    const env = { GIT_INDEX_FILE: own };
    if ((await git(root, ['add', '-A', '--', '.'], { env, timeoutMs: TREE_MS })).code !== 0) return null;
    const tree = await git(root, ['write-tree'], { env, timeoutMs: TREE_MS });
    return tree.code === 0 ? { root, tree: tree.stdout.trim() } : null;
  } finally {
    await fs.promises.rm(own, { force: true });
    await fs.promises.rm(`${own}.lock`, { force: true });
  }
}

/** [{ path, add, del }] between two snapshots. */
export async function changedFiles(root, from, to) {
  const r = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', from, to], { timeoutMs: TREE_MS });
  if (r.code !== 0) return [];
  return r.stdout.split('\0').filter(Boolean).map((l) => {
    const [add, del, ...name] = l.split('\t');
    return { path: name.join('\t'), add: Number(add) || 0, del: Number(del) || 0 };
  });
}

export async function diff(root, from, to, file) {
  if (![from, to].every((t) => /^[0-9a-f]{40,64}$/.test(t))) throw new Error('Not a snapshot');
  const r = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', from, to, ...(file ? ['--', file] : [])], { timeoutMs: TREE_MS, max: MAX_DIFF });
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'git diff failed');
  return { diff: r.stdout, truncated: r.stdout.length >= MAX_DIFF };
}
