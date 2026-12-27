// What the drivers of several agents share.

import { spawn } from 'node:child_process';
import os from 'node:os';
import { agentEnv, clip, eachLine, log, which } from '../util.js';

const MAX_PATCH = 40000;
const lines = (text, op) => (text ? String(text).replace(/\n$/, '').split('\n').map((l) => op + l) : []);
export const patchOf = (before, after) => clip([...lines(before, '-'), ...lines(after, '+')].join('\n'), MAX_PATCH);
export const count = (patch = '') => ({ add: (patch.match(/^\+(?!\+\+ )/gm) ?? []).length, del: (patch.match(/^-(?!-- )/gm) ?? []).length });
/** A diff without the lines that only name the file. */
export const bare = (diff = '') => clip(String(diff).replace(/^(Index: .*|=+|diff --git .*|index .*|--- .*|\+\+\+ .*)\n/gm, '').replace(/\n$/, ''), MAX_PATCH);
export const json = (v, max = 8000) => (v == null || (typeof v === 'object' && !Object.keys(v).length) ? undefined : clip(typeof v === 'string' ? v : JSON.stringify(v, null, 2), max));
export const firstLine = (s, max = 80) => {
  const line = String(s ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

// OpenCode's server does not notice that this host has ended.
const running = new Set();
process.on('exit', () => running.forEach((c) => c.kill('SIGKILL')));

/** How an agent process starts: here, or in surroundings Vicar prepares, whose commands and files are another machine's. */
export function startAgent(bin, args, { cwd, via = null, env = agentEnv() } = {}) {
  const file = which(bin, env) ?? bin;
  const stdio = ['pipe', 'pipe', 'pipe'];
  const [cmd, ...before] = via?.command ?? [];
  const child = via ? spawn('bash', [cmd, ...before, file, ...args, ...(via.args ?? [])], { cwd: os.homedir(), env, stdio }) : spawn(file, args, { cwd, env, stdio });
  running.add(child);
  for (const ev of ['exit', 'error']) child.once(ev, () => running.delete(child));
  return child;
}

/** JSON-RPC with a program over its stdin and stdout, one message per line. */
export class Rpc {
  /** `on`: { request(method, params) -> result, notify(method, params), exit(message) } */
  constructor(child, on) {
    this.child = child;
    this.on = on;
    this.seq = 0;
    this.waiting = new Map();
    this.stderr = '';
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', (d) => (this.stderr = (this.stderr + d).slice(-4000)));
    eachLine(child.stdout, (line) => this.line(line));
    child.on('error', (err) => this.ended(err.message));
    child.on('close', (code) => this.ended(code ? lastError(this.stderr) || `It ended with code ${code}` : 'It ended'));
  }

  line(text) {
    let m;
    try {
      m = JSON.parse(text);
    } catch {
      return log.debug('not JSON:', text.slice(0, 200));
    }
    if (m.method && m.id !== undefined) return void this.answer(m);
    if (m.method) {
      try {
        this.on.notify?.(m.method, m.params ?? {});
      } catch (err) {
        log.warn(`${m.method}: ${err.stack}`);
      }
      return;
    }
    const w = this.waiting.get(m.id);
    this.waiting.delete(m.id);
    if (m.error) w?.reject(Object.assign(new Error(m.error.message ?? 'Unknown error'), { code: m.error.code, data: m.error.data }));
    else w?.resolve(m.result);
  }

  async answer({ id, method, params }) {
    try {
      this.write({ id, result: (await this.on.request?.(method, params ?? {})) ?? {} });
    } catch (err) {
      this.write({ id, error: { code: err.code ?? -32000, message: err.message } });
    }
  }

  write(m) {
    if (!this.done) this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  }

  notify(method, params) {
    this.write({ method, params });
  }

  call(method, params = {}, timeoutMs = 0) {
    if (this.done) return Promise.reject(new Error(this.done));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs && setTimeout(() => (this.waiting.delete(id), reject(new Error(`No answer to ${method}`))), timeoutMs);
      const end = (fn) => (v) => (clearTimeout(timer), fn(v));
      this.waiting.set(id, { resolve: end(resolve), reject: end(reject) });
      this.write({ id, method, params });
    });
  }

  ended(message) {
    if (this.done) return;
    this.done = message;
    for (const w of this.waiting.values()) w.reject(new Error(message));
    this.waiting.clear();
    this.on.exit?.(message);
  }

  close() {
    this.on = {};
    this.child.stdin.end();
    endProcess(this.child);
  }
}

const lastError = (s) => s.trim().split('\n').filter((l) => /error|failed|not /i.test(l)).at(-1)?.slice(0, 500) ?? '';

/** Ends a program; one that does not listen is killed. */
export function endProcess(child) {
  if (child.exitCode !== null || child.signalCode) return;
  child.kill('SIGTERM');
  setTimeout(() => child.exitCode === null && !child.signalCode && child.kill('SIGKILL'), 5000).unref();
}

/**
 * The fields of a JSON schema form as questions, and how the answers go back.
 * A field "<name>_other" is the free text of the field "<name>".
 */
export function formQuestions(schema) {
  const props = Object.entries(schema?.properties ?? {}).filter(([k], _, all) => !(k.endsWith('_other') && all.some(([o]) => `${o}_other` === k)));
  const choicesOf = (p) => (p.oneOf ?? p.items?.anyOf ?? p.items?.oneOf)?.map((o) => ({ value: o.const, label: String(o.title || o.const), description: o.description })) ?? (p.enum ?? p.items?.enum)?.map((v, i) => ({ value: v, label: String(p.enumNames?.[i] ?? v) })) ?? (p.type === 'boolean' ? [{ value: true, label: 'Yes' }, { value: false, label: 'No' }] : []);
  const fields = props.map(([key, p]) => ({ key, question: p.title || p.description || key, multi: p.type === 'array', number: p.type === 'number' || p.type === 'integer', other: Boolean(schema.properties[`${key}_other`]), choices: choicesOf(p) }));
  return {
    questions: fields.map((f) => ({ question: f.question, multi: f.multi, options: f.choices.map(({ label, description }) => ({ label, description })) })),
    content(answers) {
      const out = {};
      for (const f of fields) {
        const given = [answers[f.question]].flat().filter((a) => a !== undefined);
        const known = given.map((a) => f.choices.find((c) => c.label === a)).filter(Boolean);
        const own = given.filter((a) => !f.choices.some((c) => c.label === a));
        if (known.length) out[f.key] = f.multi ? known.map((c) => c.value) : known[0].value;
        if (!own.length) continue;
        if (f.choices.length && f.other) out[`${f.key}_other`] = own.join(', ');
        else out[f.key] = f.number ? Number(own[0]) : f.multi ? [...(out[f.key] ?? []), ...own] : own.join(', ');
      }
      return out;
    },
  };
}
