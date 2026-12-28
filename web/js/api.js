// JSON API + WebSocket client.

import { tr } from './i18n.js';

export class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Asks for the password (dialog.js); resolves true once the server took it. */
let askPassword = null;
export const onPasswordNeeded = (fn) => (askPassword = fn);

export async function api(method, path, body) {
  try {
    return await request(method, path, body);
  } catch (err) {
    // The server wants to know that it is you before this one. Then once more.
    if (err.status !== 403 || err.code !== 'password' || !(await askPassword?.())) throw err;
    return request(method, path, body);
  }
}

async function request(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? tr('Request failed ({status})', { status: res.status }), data?.code);
  return data;
}

export const get = (p) => api('GET', p);
export const post = (p, b = {}) => api('POST', p, b);
export const put = (p, b = {}) => api('PUT', p, b);
export const del = (p) => api('DELETE', p);

// What is still meant once the connection is back; the rest is about this moment, or sent anew then.
const KEPT = new Set(['say', 'confirm', 'held', 'need', 'seen']);

/** Auto-reconnecting WebSocket. onMessage(json), onAudio(ArrayBuffer). */
export class Socket {
  constructor({ onMessage, onAudio, onStatus, onSignedOut }) {
    this.onMessage = onMessage;
    this.onAudio = onAudio;
    this.onStatus = onStatus;
    this.onSignedOut = onSignedOut;
    this.ws = null;
    this.retry = 0;
    this.pending = [];
  }

  connect() {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.onStatus?.('open');
      for (const m of this.pending.splice(0)) ws.send(m);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          this.onMessage(JSON.parse(ev.data));
        } catch (err) {
          console.error(err);
        }
      } else this.onAudio?.(ev.data);
    };
    ws.onclose = () => {
      this.onStatus?.('closed');
      const delay = Math.min(10000, 500 * 2 ** this.retry++);
      setTimeout(() => this.again(), delay);
    };
  }

  /** Reconnect, unless this browser was signed out: then it could go on trying for ever. */
  async again() {
    const status = await get('/api/status').catch(() => null); // away: keep trying
    if (status?.authenticated === false) this.onSignedOut?.(this.pending.splice(0));
    else this.connect();
  }

  send(msg) {
    const data = typeof msg === 'string' || msg instanceof ArrayBuffer || ArrayBuffer.isView(msg) ? msg : JSON.stringify(msg);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    else if (KEPT.has(msg?.type)) this.pending.push(data);
  }

  /** Only if it can go out this moment; says whether it did. */
  sendNow(msg) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }
}
