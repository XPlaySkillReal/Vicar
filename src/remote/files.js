#!/usr/bin/env node
// MCP server (stdio) with the file tools of an agent that runs on Vicar's
// machine and works on another one: read, write and edit files there over SSH.
// Started by the agent inside the shell enter.sh sets up.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const CONF = '/run/vicar/conf';
const SSH = ['-F', `${CONF}/ssh_config`, '-i', `${CONF}/key.pub`, '-o', 'IdentityAgent=/run/vicar/ctl/agent', '-o', `UserKnownHostsFile=${CONF}/known_hosts`, '-o', 'ControlPath=/run/vicar/ctl/s', '-T', 'remote'];
const MAX_FILE = 10 << 20;
const MAX_LINES = 2000;
const MAX_LINE = 2000;
const IMAGES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Run a sh script on the other machine; resolves { code, out (Buffer), err }. */
function overSsh(script, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [...SSH, `sh -c ${q(script)} sh ${args.map(q).join(' ')}`], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out: Buffer.concat(out), err: err.trim() }));
    child.stdin.end(input);
  });
}

const READ = `[ -d "$1" ] && exit 4; [ -e "$1" ] || exit 3; [ "$(wc -c < "$1")" -le ${MAX_FILE} ] || exit 5; cat -- "$1"`;
// Through a temporary file, so a broken connection leaves the old one whole;
// written into the file itself, which keeps its owner, rights and links.
const WRITE = 'set -e; [ -d "$1" ] && exit 4; mkdir -p -- "$(dirname -- "$1")"; t=$(mktemp); trap \'rm -f "$t"\' EXIT; cat > "$t"; [ "$(wc -c < "$t")" -eq "$2" ] || exit 6; cat "$t" > "$1"';

const hash = (buf) => createHash('sha256').update(buf).digest('hex');

export function createTools(run = overSsh) {
  const seen = new Map(); // path -> hash of what the agent last read or wrote

  const load = async (path) => {
    if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('path must be a full path, starting with /');
    const r = await run(READ, [path]);
    if (r.code === 0) return r.out;
    if (r.code === 3) return null;
    if (r.code === 4) throw new Error(`${path} is a folder. List it with ls in Bash.`);
    if (r.code === 5) throw new Error(`${path} is larger than ${MAX_FILE >> 20} MB. Look at parts of it in Bash.`);
    throw new Error(r.err || `Reading ${path} failed (${r.code})`);
  };
  const store = async (path, text) => {
    const data = Buffer.from(text);
    const r = await run(WRITE, [path, data.length], data);
    if (r.code !== 0) throw new Error(r.err || `Writing ${path} failed (${r.code})`);
    seen.set(path, hash(data));
  };

  return {
    async read({ path, offset = 1, limit = MAX_LINES }) {
      const data = await load(path);
      if (!data) throw new Error(`There is no file ${path}`);
      seen.set(path, hash(data));
      const mimeType = IMAGES[path.split('.').pop().toLowerCase()];
      if (mimeType) return [{ type: 'image', data: data.toString('base64'), mimeType }];
      if (data.subarray(0, 8000).includes(0)) throw new Error(`${path} is not a text file.`);
      const lines = data.toString('utf8').split('\n');
      if (lines.at(-1) === '') lines.pop();
      const from = Math.max(1, Math.floor(offset));
      const part = lines.slice(from - 1, from - 1 + Math.max(1, Math.floor(limit)));
      const text = part.map((l, i) => `${from + i}\t${l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}… (line cut)` : l}`).join('\n');
      const last = from - 1 + part.length;
      return `${text || '(nothing here)'}${last < lines.length ? `\n(${lines.length} lines in all; go on with offset ${last + 1})` : ''}`;
    },

    async write({ path, content }) {
      if (typeof content !== 'string') throw new Error('content must be text');
      const old = await load(path);
      if (old && seen.get(path) !== hash(old)) throw new Error(`${path} exists${seen.has(path) ? ' and has changed since you read it' : ''}. Read it first.`);
      await store(path, content);
      return `${old ? 'Replaced' : 'Created'} ${path}`;
    },

    async edit({ path, old_text: before, new_text: after, replace_all: all = false }) {
      if (typeof before !== 'string' || !before || typeof after !== 'string') throw new Error('old_text and new_text are needed');
      const data = await load(path);
      if (!data) throw new Error(`There is no file ${path}`);
      const text = data.toString('utf8');
      if (!Buffer.from(text).equals(data)) throw new Error(`${path} is not UTF-8 text. Change it in Bash.`);
      const parts = text.split(before);
      const n = parts.length - 1;
      if (!n) throw new Error(`old_text is not in ${path}. It must match exactly, spaces and line breaks included.`);
      if (n > 1 && !all) throw new Error(`old_text is in ${path} ${n} times. Give more of the text around it, or set replace_all.`);
      await store(path, parts.join(after));
      return `Changed ${path} (${n} ${n === 1 ? 'place' : 'places'})`;
    },
  };
}

const str = (description) => ({ type: 'string', description });
export const TOOLS = [
  {
    name: 'read',
    description: 'Read a file on the machine you work on. Text comes with line numbers, images as images. Files over 10 MB and other binary files are refused; very long lines are cut off.',
    inputSchema: { type: 'object', required: ['path'], properties: { path: str('Full path'), offset: { type: 'number', description: 'First line, from 1' }, limit: { type: 'number', description: `Number of lines (default ${MAX_LINES})` } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'edit',
    description: 'Replace text in a file on the machine you work on. old_text must match the file exactly (without the line numbers of read) and be in it once, unless replace_all is set.',
    inputSchema: { type: 'object', required: ['path', 'old_text', 'new_text'], properties: { path: str('Full path'), old_text: str('The text to replace'), new_text: str('What to put there'), replace_all: { type: 'boolean', description: 'Replace every place it is in, not just one' } } },
  },
  {
    name: 'write',
    description: 'Write a whole file on the machine you work on, creating it and its folders if needed. An existing file must have been read before.',
    inputSchema: { type: 'object', required: ['path', 'content'], properties: { path: str('Full path'), content: str('The whole new content') } },
  },
];

function serve() {
  const tools = createTools();
  // alwaysLoad: Claude Code would otherwise only learn their parameters when it searches for them.
  const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  let queue = Promise.resolve(); // one after the other: edits of one file must not cross
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (id === undefined) return;
    if (method === 'initialize') return send({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'vicar-remote', version: '1.0.0' } } });
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list') return send({ id, result: { tools: TOOLS.map((t) => ({ ...t, _meta: { 'anthropic/alwaysLoad': true } })) } });
    if (method !== 'tools/call') return send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
    queue = queue.then(async () => {
      try {
        if (!TOOLS.some((t) => t.name === params?.name)) throw new Error(`Unknown tool ${params?.name}`);
        const out = await tools[params.name](params.arguments ?? {});
        send({ id, result: { content: typeof out === 'string' ? [{ type: 'text', text: out }] : out } });
      } catch (err) {
        send({ id, result: { content: [{ type: 'text', text: err.message }], isError: true } });
      }
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) serve();
