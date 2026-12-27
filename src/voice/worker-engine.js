// A speech model in a child process that answers one request at a time.
// Inference never blocks the web server, its ONNX Runtime stays apart from the
// one Kokoro uses, and ending the process gives all its memory back.
//
// IPC protocol (advanced serialization, so typed arrays pass as they are):
//   parent → { type, id, ... }   → { id, ... } | { id, error }

import { fork } from 'node:child_process';

export class WorkerEngine {
  /** @param {string} name what it is called in errors: "voice", "speech model" */
  constructor(worker, name) {
    this.name = name;
    this.alive = true;
    this.nextId = 1;
    this.waiting = new Map(); // id -> { resolve, reject, timer }
    this.child = fork(worker, [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    this.child.on('message', (msg) => {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.error) w.reject(new Error(msg.error));
      else w.resolve(msg);
    });
    const gone = (why) => {
      this.alive = false;
      for (const w of this.waiting.values()) {
        clearTimeout(w.timer);
        w.reject(new Error(why));
      }
      this.waiting.clear();
    };
    this.child.on('error', (err) => gone(err.message));
    this.child.on('exit', () => gone(`The ${name} process ended.`));
  }

  request(msg, timeout) {
    if (!this.alive) return Promise.reject(new Error(`The ${this.name} process ended.`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Stuck: end it, the next request starts a fresh one.
        this.waiting.delete(id);
        reject(new Error(`The ${this.name} took too long.`));
        this.dispose();
      }, timeout);
      this.waiting.set(id, { resolve, reject, timer });
      this.child.send({ ...msg, id }, (err) => {
        if (!err || !this.waiting.delete(id)) return;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  dispose() {
    this.alive = false;
    this.child.kill();
  }
}
