// Kroko recognizer process. Vicar forks this file so that model inference
// (sherpa-onnx, native ONNX Runtime) never blocks the web server and cannot
// clash with the ONNX Runtime that the Kokoro voice uses.
//
// IPC protocol (advanced serialization, so Float32Array passes as is):
//   parent → { type: 'load', files, threads, rule2 }  → { type: 'ready', ms } | { type: 'fatal', message }
//   parent → { type: 'open', id, keepAudio, eager }
//   parent → { type: 'audio', id, samples: Float32Array (16 kHz mono) }
//            ← { type: 'partial', id, text } while the text changes
//            ← { type: 'final', id, text, audio } at the end of each segment;
//              audio (Float32Array): what was heard in it, with keepAudio
//   parent → { type: 'finish', id }   flush and end; always answers with a final
//   parent → { type: 'close', id }

import { recognizerConfig } from './kroko-models.js';

let recognizer = null;
const streams = new Map(); // id -> { s, last, said, heard, eager }

// With keepAudio another model hears each segment again. Kroko now and then
// loses the thread in the middle of a sentence and takes that for its end, so
// a segment is then only cut where it is really quiet: at once when every pause
// counts (eager, hands-free), else once there is enough for a piece of its own.
const PIECE = 15 * 16000;
const LONGEST = 30 * 16000; // from here on it is cut at any end Kroko reports
const TAIL = 0.6 * 16000;
const SILENCE_KEPT = 5 * 16000; // before the first word

const send = (msg) => process.connected && process.send(msg);

async function load({ files, threads = 2, rule2 = 0.9 }) {
  const started = Date.now();
  try {
    const { default: sherpa } = await import('sherpa-onnx-node');
    recognizer = new sherpa.OnlineRecognizer({
      ...recognizerConfig(files, threads),
      enableEndpoint: true,
      rule1MinTrailingSilence: 2.4,
      rule2MinTrailingSilence: rule2,
      rule3MinUtteranceLength: 30,
    });
    send({ type: 'ready', ms: Date.now() - started });
  } catch (err) {
    send({ type: 'fatal', message: String(err?.message ?? err).split('\n')[0] });
    setTimeout(() => process.exit(1), 50);
  }
}

function textOf(st) {
  return String(recognizer.getResult(st.s).text ?? '').trim();
}

const length = (chunks) => chunks.reduce((n, c) => n + c.length, 0);

function joined(chunks) {
  const audio = new Float32Array(length(chunks));
  let at = 0;
  for (const c of chunks) {
    audio.set(c, at);
    at += c.length;
  }
  return audio;
}

const loudness = (samples) => Math.sqrt(samples.reduce((n, v) => n + v * v, 0) / (samples.length || 1));

/** Whether to end the segment here; `text`: what Kroko got since the last end it reported. */
function endsHere(st, text) {
  if (!st.heard) return Boolean(text);
  if (!st.said.length) return false;
  if (!text && st.eager) return true; // nothing said for a while
  const size = length(st.heard);
  if (size >= LONGEST) return true;
  if (!st.eager && size < PIECE) return false;
  const audio = joined(st.heard);
  return loudness(audio.subarray(-TAIL)) < 0.35 * loudness(audio);
}

/** All of the segment, which is then over. */
function takeSegment(st) {
  const segment = { text: st.said.join(' '), audio: st.heard ? joined(st.heard) : undefined };
  st.said = [];
  if (st.heard) st.heard = [];
  return segment;
}

function decode(id, st) {
  while (recognizer.isReady(st.s)) recognizer.decode(st.s);
  const text = textOf(st);
  if (recognizer.isEndpoint(st.s)) {
    if (text) st.said.push(text);
    if (endsHere(st, text)) {
      send({ type: 'final', id, ...takeSegment(st) });
      st.last = '';
    }
    recognizer.reset(st.s);
  } else {
    const all = [...st.said, text].filter(Boolean).join(' ');
    if (all !== st.last) {
      st.last = all;
      send({ type: 'partial', id, text: all });
    }
  }
  if (st.heard && !st.said.length && !text) while (length(st.heard) > SILENCE_KEPT) st.heard.shift();
}

process.on('message', (msg) => {
  try {
    switch (msg?.type) {
      case 'load':
        return void load(msg);
      case 'open':
        if (!recognizer) return send({ type: 'error', id: msg.id, message: 'Recognizer is not loaded' });
        streams.set(msg.id, { s: recognizer.createStream(), last: '', said: [], heard: msg.keepAudio ? [] : null, eager: msg.eager });
        return;
      case 'audio': {
        const st = streams.get(msg.id);
        if (!st || !(msg.samples instanceof Float32Array)) return;
        st.s.acceptWaveform({ samples: msg.samples, sampleRate: 16000 });
        st.heard?.push(msg.samples);
        return decode(msg.id, st);
      }
      case 'finish': {
        const st = streams.get(msg.id);
        streams.delete(msg.id);
        if (!st) return send({ type: 'final', id: msg.id, text: '', last: true });
        // Trailing silence gives the streaming model the right context it
        // needs for the last word (Kroko's 64-frame models need ~1.4 s).
        st.s.acceptWaveform({ samples: new Float32Array(16000 * 1.6), sampleRate: 16000 });
        st.s.inputFinished();
        while (recognizer.isReady(st.s)) recognizer.decode(st.s);
        if (textOf(st)) st.said.push(textOf(st));
        return send({ type: 'final', id: msg.id, ...takeSegment(st), last: true });
      }
      case 'close':
        streams.delete(msg.id);
        return;
      default:
    }
  } catch (err) {
    send({ type: 'error', id: msg?.id, message: String(err?.message ?? err) });
  }
});

process.on('disconnect', () => process.exit(0));
