// Tiny HTTP toolkit: router, JSON bodies, cookies, static files, headers.

import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';

const refuse = (status, message) => Object.assign(new Error(message), { status });

/** Percent-decoding of what a client sent: a malformed one is its mistake (400). */
function decode(text) {
  let out;
  try {
    out = decodeURIComponent(text);
  } catch {
    throw refuse(400, 'Malformed address');
  }
  if (out.includes('\0')) throw refuse(400, 'Malformed address');
  return out;
}

/** The address a request asks for; throws (400) when it is none. */
export function requestUrl(req) {
  try {
    return new URL(req.url, 'http://x');
  } catch {
    throw refuse(400, 'Malformed address');
  }
}

export class Router {
  constructor() {
    this.routes = [];
  }

  /** `rawBody`: the handler reads the request itself (uploads); no JSON parsing. */
  on(method, pattern, handler, { auth = true, rawBody = false } = {}) {
    const keys = [];
    const re = new RegExp(
      '^' +
        pattern.replace(/\//g, '\\/').replace(/:(\w+)/g, (_m, k) => {
          keys.push(k);
          return '([^/]+)';
        }) +
        '$',
    );
    this.routes.push({ method, re, keys, handler, auth, rawBody });
  }

  match(method, pathname) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(pathname);
      if (m) {
        const params = {};
        r.keys.forEach((k, i) => (params[k] = decode(m[i + 1])));
        return { ...r, params };
      }
    }
    return null;
  }
}

export async function readJsonBody(req, limit = 1e6) {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw refuse(413, 'Request body too large');
  }
  if (!body) return {};
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    throw refuse(400, 'Invalid JSON');
  }
  // Every route reads fields of it.
  if (!json || typeof json !== 'object') throw refuse(400, 'Expected a JSON object');
  return json;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const value = part.slice(i + 1).trim();
    // Other programs on this host set cookies too: one that cannot be decoded is taken as it is.
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(value);
    } catch {
      out[part.slice(0, i).trim()] = value;
    }
  }
  return out;
}

/** A file as the rest of a response. One that cannot be read ends it. */
export function sendFile(file, res) {
  pipeline(fs.createReadStream(file), res, () => {});
}

export function sendJson(res, status, body) {
  // Too late to answer: the client has part of another one, or is gone.
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'microphone=(self), camera=(), geolocation=()',
  'cross-origin-opener-policy': 'same-origin',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

export function serveStatic(root, req, res) {
  let rel = decode(requestUrl(req).pathname);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.resolve(root, '.' + rel);
  if (!file.startsWith(root + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'content-length': st.size,
      'cache-control': rel === '/index.html' ? 'no-cache' : 'public, max-age=300',
    });
    sendFile(file, res);
  });
}

/** Reject cross-site requests: the Origin (if sent) must match the Host. */
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}
