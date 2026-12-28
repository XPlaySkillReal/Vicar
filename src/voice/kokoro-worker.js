// English voice process, forked by tts.js (protocol: worker-engine.js).
//   parent → { type: 'load', id, model, revision, dtype, threads, cacheDir } → { id }
//   parent → { type: 'synth', id, text, voice, speed }                       → { id, pcm: Int16Array, sampleRate }
//   either one can answer { id, error } instead

let tts = null;

const send = (msg) => process.connected && process.send(msg);

async function load({ model, revision, dtype, threads, cacheDir }) {
  const tf = await import('@huggingface/transformers');
  const { KokoroTTS } = await import('kokoro-js');
  tf.env.cacheDir = cacheDir;
  const net = await tf.StyleTextToSpeech2Model.from_pretrained(model, {
    dtype,
    revision,
    device: 'cpu',
    session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
  });
  tts = new KokoroTTS(net, await tf.AutoTokenizer.from_pretrained(model, { revision }));
  return {};
}

async function synth({ text, voice, speed }) {
  const { audio, sampling_rate: sampleRate } = await tts.generate(text, { voice, speed });
  const pcm = new Int16Array(audio.length);
  for (let i = 0; i < audio.length; i++) {
    const s = Math.max(-1, Math.min(1, audio[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return { pcm, sampleRate };
}

process.on('message', async (msg) => {
  try {
    send({ id: msg.id, ...(await (msg.type === 'load' ? load(msg) : synth(msg))) });
  } catch (err) {
    send({ id: msg.id, error: err?.code === 'ERR_MODULE_NOT_FOUND' ? 'kokoro-js is not installed (npm install)' : String(err?.message ?? err).split('\n')[0] });
  }
});
process.on('disconnect', () => process.exit(0));
