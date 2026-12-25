// herdr socket API client.
//
// Wire format (protocol 22): newline-delimited JSON. A plain request opens a
// fresh stream, writes {"id","method","params"}, reads exactly one response
// line ({"id","result"} or {"id","error":{"code","message"}}) and closes.
// events.subscribe keeps its stream open: the first line acknowledges the
// subscription, every further line is {"event": "...", "data": {...}}.
//
// `open` is any function returning a Promise of a Duplex stream connected to
// a herdr socket: a local unix socket, an SSH streamlocal channel, or a local
// end of an OpenSSH tunnel.

import { StringDecoder } from 'node:string_decoder';

let seq = 0;
// A line longer than this is no answer herdr gives; a machine that sends one
// is cut off before it fills the memory.
const MAX_LINE = 32 * 1024 * 1024;

export class HerdrError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** One JSON object per line; null for anything else. */
function parseLine(line) {
  try {
    const msg = JSON.parse(line);
    return msg && typeof msg === 'object' ? msg : null;
  } catch {
    return null;
  }
}

const herdrError = (e) => new HerdrError(e?.code ?? 'error', String(e?.message ?? 'herdr error'));

function lineReader(stream, onLine) {
  let buf = '';
  // A character can be split across two chunks.
  const decoder = new StringDecoder('utf8');
  stream.on('data', (chunk) => {
    buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
    }
    if (buf.length > MAX_LINE) {
      buf = '';
      stream.destroy?.(new Error('herdr sent more than Vicar takes'));
    }
  });
  return () => buf;
}

export async function herdrRequest(open, method, params = {}, { timeoutMs = 20000 } = {}) {
  const stream = await open();
  const id = `vicar-${++seq}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        stream.end?.();
        stream.destroy?.();
      } catch {
        /* ignore */
      }
      fn(value);
    };
    const timer = setTimeout(
      () => finish(reject, new HerdrError('timeout', `herdr ${method} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    const rest = lineReader(stream, (line) => {
      const msg = parseLine(line);
      if (!msg) return finish(reject, new HerdrError('bad_response', `Unparseable herdr response: ${line.slice(0, 200)}`));
      if (msg.error) return finish(reject, herdrError(msg.error));
      finish(resolve, msg.result);
    });
    stream.on('error', (err) => finish(reject, new HerdrError('io', err.message)));
    stream.on('close', () => {
      const msg = parseLine(rest().trim());
      if (msg?.error) return finish(reject, herdrError(msg.error));
      if (msg) return finish(resolve, msg.result);
      finish(reject, new HerdrError('closed', `herdr closed the connection during ${method}`));
    });
    stream.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

/** Normalize event names: herdr sends both `pane.agent_status_changed` and `pane_updated`. */
export function normalizeEventName(name) {
  return String(name ?? '').replace(/\./g, '_');
}

/**
 * Open a long-lived subscription. Resolves once herdr acknowledged it.
 * Returns { close, closed } where `closed` is a promise that settles when the
 * stream ends for any reason.
 */
export async function herdrSubscribe(open, subscriptions, onEvent, { ackTimeoutMs = 10000 } = {}) {
  const stream = await open();
  const id = `vicar-sub-${++seq}`;
  let closeResolve;
  const closed = new Promise((r) => (closeResolve = r));
  let acked = false;

  const ack = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new HerdrError('timeout', 'herdr subscription not acknowledged')), ackTimeoutMs);
    lineReader(stream, (line) => {
      const msg = parseLine(line);
      if (!msg) return;
      if (!acked) {
        clearTimeout(timer);
        if (msg.error) return reject(herdrError(msg.error));
        acked = true;
        return resolve();
      }
      if (msg.event) onEvent(normalizeEventName(msg.event), msg.data && typeof msg.data === 'object' ? msg.data : {});
    });
    stream.on('error', (err) => {
      clearTimeout(timer);
      if (!acked) reject(new HerdrError('io', err.message));
    });
    stream.on('close', () => {
      clearTimeout(timer);
      if (!acked) reject(new HerdrError('closed', 'herdr closed the subscription'));
      closeResolve();
    });
  });

  stream.write(JSON.stringify({ id, method: 'events.subscribe', params: { subscriptions } }) + '\n');
  try {
    await ack;
  } catch (err) {
    stream.destroy?.();
    throw err;
  }
  return {
    closed,
    close() {
      try {
        stream.end?.();
        stream.destroy?.();
      } catch {
        /* ignore */
      }
    },
  };
}
