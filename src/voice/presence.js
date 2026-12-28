// The speech models are in memory only while someone is here: a page of Vicar
// is open in a browser, the desktop app or the phone app. Each holds a
// WebSocket (hub.js), and that is what counts.

const GRACE_MS = 60_000; // a reload, a short gap in the network, the last words still being written

export class Presence {
  /** `present()`: whether anyone is here; `load()` and `unload()`: the speech models. */
  constructor({ present, load, unload, graceMs = GRACE_MS }) {
    Object.assign(this, { present, load, unload, graceMs });
    this.timer = null;
  }

  arrived() {
    clearTimeout(this.timer);
    this.load();
  }

  left() {
    clearTimeout(this.timer);
    if (this.present()) return;
    this.timer = setTimeout(() => {
      if (!this.present()) this.unload();
    }, this.graceMs);
    this.timer.unref?.();
  }

  stop() {
    clearTimeout(this.timer);
  }
}
