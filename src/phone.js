// The Vicar app on phones: pairing, its own sign-in, and what it is told about.
//
//   Pairing    The web UI shows a one-time code as a QR code (with the address
//              and, for Vicar's self-signed certificate, its fingerprint, which
//              the app pins). The app trades the code, or the Vicar password,
//              for its own token (devices.js).
//   Web view   The app shows the normal web UI through a small proxy inside
//              the app (on 127.0.0.1), which adds the token to every request
//              and the WebSocket, and checks the pinned certificate.
//   Notified   One event stream per phone (notify.js), fed from here.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderSVG } from 'uqr';
import { ROOT_DIR } from './config.js';
import { sessionLabel } from './orchestrator/agents.js';
import { choicesFor } from './orchestrator/report.js';
import { askBrief } from '../web/js/ask-words.js';
import { askTitle, choicesOf } from './fleet/asks.js';
import { httpError, sendFile } from './http/http.js';
import { lanAddresses } from './tls.js';
import { headline } from '../web/js/headline.js';
import { resultState } from '../web/js/results.js';
import { tr } from '../web/js/i18n.js';

/**
 * Where the Android app is picked up for download: dist/ (what
 * scripts/build-android.sh leaves, and what a deploy carries), else a local
 * Flutter build (app/README.md).
 */
export const ANDROID_APKS = [path.join(ROOT_DIR, 'dist', 'vicar-android.apk'), path.join(ROOT_DIR, 'app', 'build', 'app', 'outputs', 'flutter-apk', 'app-release.apk')];

export function androidApk() {
  return ANDROID_APKS.find((f) => fs.existsSync(f)) ?? null;
}

/**
 * Its version ({ name, code, sha256 }), which scripts/build-android.sh leaves
 * next to it; null without, or when it belongs to another build. The app offers
 * itself as an update when the code is higher than its own.
 */
export function apkVersion(apk) {
  try {
    const v = JSON.parse(fs.readFileSync(apk.replace(/\.apk$/, '.json'), 'utf8'));
    if (v.size !== fs.statSync(apk).size || !Number.isInteger(v.code) || !/^[0-9a-f]{64}$/.test(v.sha256)) return null;
    return { name: String(v.name), code: v.code, sha256: v.sha256 };
  } catch {
    return null;
  }
}

export function setupPhones({ r, passwordFirst, devices, notifier, auth, fleet, orchestrator, hub, tls, vault, tasks }) {
  devices.on('change', () => hub.broadcast({ type: 'devices', devices: deviceList() }));

  function deviceList() {
    const connected = notifier.connected();
    return devices.list().map((d) => ({ ...d, connected: Boolean(connected[d.id]) }));
  }

  /** The certificate's SHA-256 (DER), which the app pins; null without TLS. */
  function fingerprint() {
    const cert = tls();
    if (!cert) return null;
    return new crypto.X509Certificate(cert).fingerprint256.replace(/:/g, '').toLowerCase();
  }

  function requireDevice(ctx) {
    if (!ctx.device) throw httpError(401, tr('Only the Vicar app can do this.'));
    return ctx.device;
  }

  // --- pairing -----------------------------------------------------------------------

  // A code for the QR code in Settings → Phone app.
  // Not from a phone: a stolen one could let others in that stay when it is unpaired.
  r.on('POST', '/api/devices/pairing', (ctx) => {
    if (ctx.device) throw httpError(403, tr('Show the code in a browser you signed in to, or type the Vicar password on the new phone.'));
    // The same goes for a desktop app, which stays signed in: there the password shows it is you.
    if (ctx.desktop) passwordFirst(ctx);
    const { code, expires } = devices.newPairingCode();
    return { code, expires, fingerprint: fingerprint(), addresses: addresses(ctx) };
  });

  r.on('GET', '/api/devices/qr', (ctx) => {
    const link = pairLink(ctx.query.get('address'), ctx.query.get('code'), fingerprint());
    return { link, svg: renderSVG(link, { ecc: 'M', border: 2 }) };
  });

  r.on(
    'POST',
    '/api/devices/pair',
    async (ctx) => {
      const { code, password, name, platform } = ctx.body ?? {};
      if (code) {
        auth.checkRateLimit(ctx.ip);
        if (!devices.consumeCode(code)) {
          auth.recordFailure(ctx.ip);
          throw httpError(401, tr('This code is wrong or expired. Show a new one in Vicar under Settings → Phone app.'));
        }
      } else if (password) {
        await auth.verifyPassword(password, ctx.ip);
      } else {
        throw httpError(400, tr('A pairing code or the Vicar password is needed.'));
      }
      const { device, token } = devices.add({ name, platform });
      // Pairing happens with the vault open: the phone can open it from now on.
      if (vault) devices.keepVault(devices.get(device.id), token, vault);
      return { token, device, server: { name: os.hostname() } };
    },
    { auth: false },
  );

  r.on('GET', '/api/devices', () => ({ devices: deviceList() }));

  r.on('GET', '/api/devices/me', (ctx) => ({ device: devices.list().find((d) => d.id === requireDevice(ctx).id), server: { name: os.hostname() }, fingerprint: fingerprint() }));

  r.on('PUT', '/api/devices/:id', (ctx) => {
    const id = ctx.params.id === 'me' ? requireDevice(ctx).id : ctx.params.id;
    if (!devices.get(id)) throw httpError(404, tr('That phone is not paired.'));
    const { name, notify } = ctx.body ?? {};
    if (name !== undefined) devices.rename(id, name);
    if (notify !== undefined) devices.setNotify(id, notify);
    notifier.deviceChanged(id);
    return { device: devices.list().find((d) => d.id === id) };
  });

  r.on('DELETE', '/api/devices/:id', (ctx) => {
    const id = ctx.params.id === 'me' ? requireDevice(ctx).id : ctx.params.id;
    if (!devices.remove(id)) throw httpError(404, tr('That phone is not paired.'));
    return { ok: true };
  });

  // Download a locally built Android app (if there is one), for the pairing page.
  r.on(
    'GET',
    '/api/app/android.apk',
    (ctx) => {
      const apk = androidApk();
      if (!apk) throw httpError(404, tr('No Android app was built on this machine.'));
      const st = fs.statSync(apk);
      ctx.res.writeHead(200, {
        'content-type': 'application/vnd.android.package-archive',
        'content-length': st.size,
        'content-disposition': 'attachment; filename="vicar.apk"',
        'cache-control': 'no-store',
      });
      sendFile(apk, ctx.res);
      ctx.raw = true;
    },
    { auth: false },
  );
  r.on(
    'GET',
    '/api/app',
    (ctx) => {
      const apk = androidApk();
      const st = apk ? fs.statSync(apk) : null;
      return { android: Boolean(apk), size: st?.size ?? null, built: st ? st.mtime.toISOString() : null, version: apk && ctx.authed ? apkVersion(apk) : null, addresses: ctx.authed ? addresses(ctx) : [] };
    },
    { auth: false },
  );
  // A QR code for the download, to scan with the phone.
  r.on('GET', '/api/app/qr', (ctx) => {
    const link = `${parseAddress(ctx.query.get('address')).origin}/api/app/android.apk`;
    return { link, svg: renderSVG(link, { ecc: 'M', border: 2 }) };
  });

  // --- notifications ---------------------------------------------------------------------

  r.on('GET', '/api/notify/stream', (ctx) => {
    const device = requireDevice(ctx);
    const since = Number(ctx.query.get('since')) || 0;
    const heartbeat = Math.min(900, Math.max(30, Number(ctx.query.get('heartbeat')) || 240));
    notifier.attach(device, ctx.req, ctx.res, { since, heartbeat });
    hub.broadcast({ type: 'devices', devices: deviceList() });
    ctx.res.on('close', () => hub.broadcast({ type: 'devices', devices: deviceList() }));
    ctx.raw = true;
  });

  r.on('POST', '/api/notify/test', (ctx) => {
    const id = ctx.device?.id ?? ctx.body?.device;
    if (!devices.get(id)) throw httpError(404, tr('That phone is not paired.'));
    const sent = notifier.test(id, { title: 'Vicar', body: tr('Notifications reach this phone.') });
    if (!sent) throw httpError(409, tr('This phone is not connected right now. Open the Vicar app on it once.'));
    return { ok: true };
  });

  // What agents ask: one notification per thread, changed when it asks
  // something else and removed when that is answered or gone.
  const shown = new Map(); // session id -> id of the ask
  const look = () => {
    const now = new Map(fleet.asks().map((a) => [a.session.id, a]));
    for (const id of [...shown.keys()]) {
      if (now.has(id)) continue;
      shown.delete(id);
      notifier.clear(`q:${id}`);
    }
    for (const [id, a] of now) {
      if (shown.get(id) === a.item.id) continue;
      shown.set(id, a.item.id);
      notifier.send(askEvent(a));
    }
  };
  fleet.on('change', look);

  // A result: its notification goes when it is not true any more.
  const results = new Map(); // task id -> { session, state }
  const lookAtResults = () => {
    for (const [id, { session, state }] of results) {
      const { machine, thread } = fleet.locate(session);
      if (!machine) continue; // away: nobody knows
      const task = tasks.of(session);
      if (task?.id === id && resultState(task, thread) === state) continue;
      results.delete(id);
      notifier.clear(`g:${id}`);
    }
  };
  tasks.onChange(lookAtResults);
  fleet.on('change', lookAtResults);

  // The orchestrator asks before a risky action.
  orchestrator.on('confirm.request', ({ id, title, detail }) => {
    notifier.send({
      kind: 'attention',
      key: `c:${id}`,
      title: tr('Vicar asks: {title}?', { title }),
      body: detail ?? '',
      actions: [
        { label: tr('Yes'), confirm: { id, approve: true } },
        { label: tr('No'), confirm: { id, approve: false } },
      ],
    });
  });
  orchestrator.on('confirm.done', ({ id }) => notifier.clear(`c:${id}`));

  // The orchestrator has to know something before it gives out a task.
  orchestrator.on('question.ask', ({ id, text, options }) => {
    notifier.send({
      kind: 'attention',
      key: `o:${id}`,
      title: tr('Vicar asks you something'),
      body: [text, options.length > 3 ? options.join(' · ') : ''].filter(Boolean).join('\n'),
      actions: options.length <= 3 ? options.map((o, option) => ({ label: o.slice(0, 40), answer: { session: 'orchestrator', option, id } })) : [],
    });
  });
  orchestrator.on('question.done', ({ id }) => notifier.clear(`o:${id}`));

  // The orchestrator answered (a request, or an event it was told about).
  orchestrator.on('transcript.done', ({ id, state, text, kind }) => {
    if (state !== 'done' || !text?.trim()) return;
    if (orchestrator.question?.entry === id) return; // the phone has the question itself
    notifier.send({ kind: 'replies', key: `r:${id}`, title: 'Vicar', body: plain(headline(text)), asked: kind !== 'event' });
  });

  return {
    /** A turn of an agent is over, with the task it settled (if any). */
    turnEnded(session, { state, error, plan, reply }, task) {
      if (state === 'interrupted') return;
      const label = sessionLabel(session);
      if (plan && state === 'done') return void notifier.send({ kind: task ? 'tasks' : 'agents', key: `a:${session.id}`, title: plan.asked ? tr('{label} answered about its plan', { label }) : tr('{label} has a plan for you', { label }), body: plain(headline((plan.asked && reply) || plan.text)), session: session.id });
      const done = state === 'done';
      if (task) notifier.send({ kind: 'tasks', key: `t:${task.id}`, title: done ? tr('{label} finished its task', { label }) : tr('{label} stopped with an error', { label }), body: done ? task.text : (error ?? ''), session: session.id });
      else notifier.send({ kind: 'agents', key: `a:${session.id}`, title: done ? tr('{label} is done', { label }) : tr('{label} stopped with an error', { label }), body: done ? tr('on {machine}', { machine: session.machine }) : (error ?? ''), session: session.id });
    },
    deviceList,
    look,
    /** A result was checked or brought in; it stays while that is how things are. */
    result(session, task, text) {
      const { thread } = fleet.locate(session);
      const state = resultState(task, thread);
      results.set(task.id, { session, state });
      notifier.send({
        kind: state === 'needs_you' ? 'attention' : 'tasks',
        key: `g:${task.id}`,
        title: { needs_you: tr('“{title}” needs you', { title: thread?.title ?? task.sessionLabel }), landed: tr('“{title}” is in the project', { title: thread?.title ?? task.sessionLabel }) }[state] ?? tr('“{title}” is ready', { title: thread?.title ?? task.sessionLabel }),
        body: plain(headline(text)),
        session,
        actions: choicesFor(task, thread).map(({ label }, option) => ({ label: label.slice(0, 40), answer: { session: 'result', option, id: `${task.id}:${task.gate.at}` } })),
      });
    },
  };
}

function askEvent({ session, item, role }) {
  const choices = choicesOf(item);
  const detail = item.kind === 'approval' ? askBrief(item) : '';
  return {
    kind: 'attention',
    key: `q:${session.id}`,
    title: role ? tr('Vicar needs your answer') : tr('{label} on {machine} needs your answer', { label: sessionLabel(session), machine: session.machine }),
    body: [askTitle(item), detail].filter(Boolean).join('\n'),
    session: session.id,
    // Android shows up to three buttons; with more choices, or several
    // questions at once, the app opens instead.
    actions: choices.length <= 3 ? choices.map(({ label }, option) => ({ label: label.slice(0, 40), answer: { session: session.id, option, id: item.id } })) : [],
  };
}

/** Text for a notification: no markdown. */
function plain(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_#>|]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** Addresses the phone might reach Vicar at: the one the browser uses first. */
function addresses(ctx) {
  const proto = ctx.req.socket.encrypted ? 'https' : 'http';
  const host = ctx.req.headers.host ?? '';
  const port = Number(host.split(':').pop()) || ctx.req.socket.localPort;
  const out = [];
  const add = (h) => {
    const a = `${proto}://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}:${port}`;
    if (!out.includes(a)) out.push(a);
  };
  const browserHost = host.replace(/:\d+$/, '');
  if (browserHost && !/^(localhost|127\.|\[::1\])/.test(browserHost)) add(browserHost);
  for (const ip of lanAddresses()) add(ip);
  add(os.hostname());
  return out;
}

const notAnAddress = () => httpError(400, tr('That is not an address like https://192.168.0.10:3077.'));

/** An http(s) address as a URL. */
function parseAddress(text) {
  let u;
  try {
    u = new URL(String(text ?? ''));
  } catch {
    throw notAnAddress();
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw notAnAddress();
  return u;
}

/** What the QR code holds: a link that opens the app's pairing, or explains it in a browser. */
export function pairLink(address, code, fp) {
  const u = parseAddress(address);
  if (u.pathname !== '/' || u.search || u.hash) throw notAnAddress();
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(String(code ?? ''))) throw httpError(400, 'Invalid code.');
  const params = new URLSearchParams({ c: code });
  if (fp && u.protocol === 'https:') params.set('fp', fp);
  return `${u.origin}/pair.html#${params}`;
}
