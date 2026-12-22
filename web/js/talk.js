// The microphone button: hold it to talk, or tap it to start and tap again to
// stop. `options()` says how to listen when it starts (voice.begin).

export function bindTalk(button, voice, options) {
  let downAt = 0;
  let latched = false;
  button.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    button.setPointerCapture?.(ev.pointerId);
    latched = false;
    if (voice.phase === 'listening') {
      voice.end();
      downAt = 0;
      return;
    }
    const opts = options();
    downAt = opts.continuous ? 0 : Date.now();
    voice.begin(opts);
  });
  const release = () => {
    if (!downAt) return;
    const held = Date.now() - downAt;
    downAt = 0;
    if (held < 350) latched = true; // a tap keeps listening until the next tap
    else if (!latched) voice.end();
  };
  button.addEventListener('pointerup', release);
  button.addEventListener('pointercancel', release);
  button.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    if (voice.phase === 'listening') voice.end();
    else voice.begin(options());
  });
}
