// Kroko recognizer process. Vicar forks this file so that model inference
// (sherpa-onnx, native ONNX Runtime) never blocks the web server and cannot
// clash with the ONNX Runtime that the Kokoro voice uses.
//
// IPC protocol (advanced serialization, so Float32Array passes as is):
//   parent → { type: 'load', files, threads, rule2 }  → { type: 'ready', ms } | { type: 'fatal', message }
//   parent → { type: 'open', id }
//   parent → { type: 'audio', id, samples: Float32Array (16 kHz mono) }
//            ← { type: 'partial', id, text } while the text changes
//            ← { type: 'final', id, text } at the end of each segment
//   parent → { type: 'finish', id }   flush and end; always answers with a final
//   parent → { type: 'close', id }

let recognizer = null;
const streams = new Map(); // id -> { s, last }

const send = (msg) => process.connected && process.send(msg);

async function load({ files, threads = 2, rule2 = 0.9 }) {
  const started = Date.now();
  try {
    const { default: sherpa } = await import('sherpa-onnx-node');
    recognizer = new sherpa.OnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
        tokens: files.tokens,
        numThreads: threads,
        provider: 'cpu',
        debug: 0,
      },
      decodingMethod: 'greedy_search',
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

function decode(id, st) {
  while (recognizer.isReady(st.s)) recognizer.decode(st.s);
  const text = textOf(st);
  if (recognizer.isEndpoint(st.s)) {
    if (text) send({ type: 'final', id, text });
    recognizer.reset(st.s);
    st.last = '';
  } else if (text !== st.last) {
    st.last = text;
    send({ type: 'partial', id, text });
  }
}

process.on('message', (msg) => {
  try {
    switch (msg?.type) {
      case 'load':
        return void load(msg);
      case 'open':
        if (!recognizer) return send({ type: 'error', id: msg.id, message: 'Recognizer is not loaded' });
        streams.set(msg.id, { s: recognizer.createStream(), last: '' });
        return;
      case 'audio': {
        const st = streams.get(msg.id);
        if (!st || !(msg.samples instanceof Float32Array)) return;
        st.s.acceptWaveform({ samples: msg.samples, sampleRate: 16000 });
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
        return send({ type: 'final', id: msg.id, text: textOf(st), last: true });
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
