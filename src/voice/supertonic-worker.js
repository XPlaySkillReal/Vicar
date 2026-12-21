// German voice process, forked by supertonic.js.
//
// IPC protocol (advanced serialization, so Int16Array passes as is):
//   parent → { type: 'load', id, files, threads }          → { id }
//   parent → { type: 'synth', id, text, sid, speed, lang } → { id, pcm: Int16Array, sampleRate }
//   either one can answer { id, error } instead

// Denoising steps per sentence. Eight take half again as long and were not
// understood any better by speech recognition.
const STEPS = 5;

let tts = null;

const send = (msg) => process.connected && process.send(msg);

async function load({ files, threads }) {
  const { default: sherpa } = await import('sherpa-onnx-node');
  tts = await sherpa.OfflineTts.createAsync({ model: { supertonic: files, numThreads: threads, provider: 'cpu', debug: 0 } });
  return {};
}

async function synth({ text, sid, speed, lang }) {
  const { samples, sampleRate } = await tts.generateAsync({ text, generationConfig: { sid, speed, numSteps: STEPS, extra: { lang } } });
  if (!samples?.length) throw new Error('The voice made no sound for this text.');
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return { pcm, sampleRate };
}

process.on('message', async (msg) => {
  try {
    send({ id: msg.id, ...(await (msg.type === 'load' ? load(msg) : synth(msg))) });
  } catch (err) {
    send({ id: msg.id, error: String(err?.message ?? err).split('\n')[0] });
  }
});
process.on('disconnect', () => process.exit(0));
