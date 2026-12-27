// One lasting connection to a Vicar host (host/, the app that runs the agents
// on a server): requests with their answers, and the events it sends. The
// stream comes from a transport: a local socket, or one through SSH.

import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { logger } from '../log.js';

const log = logger('host');
const EVENTS = new Set(['thread', 'ask', 'ended', 'gone', 'limits', 'agents', 'items', 'tool']);
const MAX_LINE = 64 * 1024 * 1024; // a machine that sends more in one line is cut off

export class HostError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Emits every event of the host by its name ('thread', 'ask', 'items', …) and 'close'. */
export class HostClient extends EventEmitter {
  /** @param {import('node:stream').Duplex} stream */
  constructor(stream) {
    super();
    this.stream = stream;
    this.seq = 0;
    this.waiting = new Map();
    const decoder = new StringDecoder('utf8');
    let buf = '';
    stream.on('data', (chunk) => {
      buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let from = 0;
      for (let nl; (nl = buf.indexOf('\n', from)) >= 0; from = nl + 1) this.receive(buf.slice(from, nl));
      buf = buf.slice(from);
      if (buf.length > MAX_LINE) this.close();
    });
    stream.on('error', () => this.gone());
    stream.on('close', () => this.gone());
    stream.on('end', () => this.gone());
  }

  receive(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.event) {
      // A machine that sends nonsense must not end Vicar.
      if (!EVENTS.has(msg.event) || !msg.data || typeof msg.data !== 'object') return;
      try {
        this.emit(msg.event, msg.data);
      } catch (err) {
        log.warn(`${msg.event}: ${err.message}`);
      }
      return;
    }
    const w = this.waiting.get(msg?.id);
    if (!w) return;
    this.waiting.delete(msg.id);
    clearTimeout(w.timer);
    if (msg.error) w.reject(new HostError(msg.error.code ?? 'error', String(msg.error.message ?? 'error')));
    else w.resolve(msg.result);
  }

  call(method, params = {}, { timeoutMs = 60000 } = {}) {
    if (this.closed) return Promise.reject(new HostError('closed', 'The connection to this server is gone'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new HostError('timeout', `The server did not answer in time (${method})`));
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      this.stream.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  gone() {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiting.values()) {
      clearTimeout(w.timer);
      w.reject(new HostError('closed', 'The connection to this server is gone'));
    }
    this.waiting.clear();
    this.emit('close');
  }

  close() {
    this.stream.destroy?.();
    this.gone();
  }
}
