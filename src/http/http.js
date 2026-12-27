// Tiny HTTP toolkit: router, JSON bodies, cookies, static files, headers.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

/** An error a route answers with this status. */
export const httpError = (status, message) => Object.assign(new Error(message), { status });

/** Percent-decoding of what a client sent: a malformed one is its mistake (400). */
function decode(text) {
  let out;
  try {
    out = decodeURIComponent(text);
  } catch {
    throw httpError(400, 'Malformed address');
  }
  if (out.includes('\0')) throw httpError(400, 'Malformed address');
  return out;
}

/** The address a request asks for; throws (400) when it is none. */
export function requestUrl(req) {
  try {
    return new URL(req.url, 'http://x');
  } catch {
    throw httpError(400, 'Malformed address');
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
    if (body.length > limit) throw httpError(413, 'Request body too large');
  }
  if (!body) return {};
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    throw httpError(400, 'Invalid JSON');
  }
  // Every route reads fields of it.
  if (!json || typeof json !== 'object') throw httpError(400, 'Expected a JSON object');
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

/** `host`: the one asked for. Not every browser counts its WebSocket as 'self'. */
export function contentPolicy(host = '') {
  const socket = /^[\w.:[\]-]{1,255}$/.test(host) ? ` ws://${host} wss://${host}` : '';
  return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'${socket}; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
}

export const SECURITY_HEADERS = {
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

const PACKERS = { br: promisify(zlib.brotliCompress), gzip: promisify(zlib.gzip) };
const PACKED = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.json', '.webmanifest']);
const packed = new Map(); // file + encoding -> { etag, body }: the web files, each compressed once

/** The best encoding the browser takes for this file, or null for none. */
function encodingFor(req, file, size) {
  if (size < 1000 || !PACKED.has(path.extname(file))) return null;
  const takes = String(req.headers['accept-encoding'] ?? '').split(',').map((x) => x.trim()).filter((x) => !/;\s*q=0(\.0*)?$/.test(x)).map((x) => x.split(';')[0].trim());
  return ['br', 'gzip'].find((e) => takes.includes(e)) ?? null;
}

async function pack(file, encoding, etag) {
  const key = `${encoding} ${file}`;
  let entry = packed.get(key);
  if (entry?.etag !== etag) {
    const options = encoding === 'br' ? { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } } : { level: 8 };
    entry = { etag, body: fs.promises.readFile(file).then((data) => PACKERS[encoding](data, options)) };
    packed.set(key, entry);
    entry.body.catch(() => packed.get(key) === entry && packed.delete(key));
  }
  return entry.body;
}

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
    // Unchanged since the browser last had it: nothing to send again.
    const etag = `W/"${st.size}-${st.mtimeMs}"`;
    const cache = { etag, vary: 'accept-encoding', 'cache-control': rel === '/index.html' ? 'no-cache' : 'public, max-age=300' };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, cache);
      return res.end();
    }
    const head = { ...cache, 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' };
    const plain = () => {
      res.writeHead(200, { ...head, 'content-length': st.size });
      sendFile(file, res);
    };
    const encoding = encodingFor(req, file, st.size);
    if (!encoding) return plain();
    pack(file, encoding, etag).then((body) => {
      res.writeHead(200, { ...head, 'content-encoding': encoding, 'content-length': body.length });
      res.end(body);
    }, plain);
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

const list = (text) => String(text ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const bareIp = (ip) => String(ip ?? '').replace(/^::ffff:(?=\d+\.)/i, '').toLowerCase();

/**
 * Who sends a request and whether it came over TLS. Behind a reverse proxy
 * named in VICAR_TRUSTED_PROXIES that is what the proxy says; from anyone else
 * these headers count for nothing.
 */
export function clientOf(req, proxies = list(process.env.VICAR_TRUSTED_PROXIES)) {
  let ip = bareIp(req.socket.remoteAddress);
  let secure = Boolean(req.socket.encrypted);
  if (!proxies.includes(ip)) return { ip, secure };
  secure ||= req.headers['x-forwarded-proto'] === 'https';
  // Each proxy adds the one it heard from at the end: the last that is no proxy.
  for (const hop of list(req.headers['x-forwarded-for']).map(bareIp).reverse()) {
    if (!net.isIP(hop)) break;
    ip = hop;
    if (!proxies.includes(hop)) break;
  }
  return { ip, secure };
}

/** What counts as one client for limits: an IPv6 network (/64) belongs to one. */
export function clientKey(address) {
  const ip = bareIp(address).replace(/%.*$/, '');
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const all = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${all.slice(0, 4).map((x) => Number.parseInt(x, 16).toString(16)).join(':')}::/64`;
}

/**
 * With VICAR_ALLOWED_HOSTS, only these names (and plain addresses) lead to
 * Vicar, so a web site cannot have its own name point here.
 */
export function hostAllowed(req, names = list(process.env.VICAR_ALLOWED_HOSTS)) {
  if (!names.length) return true;
  const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  return host === 'localhost' || net.isIP(host.replace(/^\[|\]$/g, '')) > 0 || names.includes(host);
}
