// Parakeet process, forked by parakeet.js (protocol: worker-engine.js).
//   { type: 'load', files, threads }                        → {}
//   { type: 'transcribe', samples: Float32Array (16 kHz) }  → { text }

let recognizer = null;

const send = (msg) => process.connected && process.send(msg);

async function load({ files, threads }) {
  const { default: sherpa } = await import('sherpa-onnx-node');
  recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 128 },
    modelConfig: {
      transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
      tokens: files.tokens,
      modelType: 'nemo_transducer',
      numThreads: threads,
      provider: 'cpu',
      debug: 0,
    },
    decodingMethod: 'greedy_search',
  });
  return {};
}

async function transcribe({ samples }) {
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples, sampleRate: 16000 });
  recognizer.decode(stream);
  return { text: String(recognizer.getResult(stream).text ?? '').trim() };
}

process.on('message', async (msg) => {
  try {
    send({ id: msg.id, ...(await (msg.type === 'load' ? load(msg) : transcribe(msg))) });
  } catch (err) {
    send({ id: msg.id, error: String(err?.message ?? err).split('\n')[0] });
  }
});
process.on('disconnect', () => process.exit(0));
