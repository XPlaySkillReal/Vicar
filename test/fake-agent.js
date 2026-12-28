// An agent for the tests: what it does is in the prompt. `hold` works until
// the test calls finish(); `write <file> <text>` changes a file.

import fs from 'node:fs';
import path from 'node:path';

export function fakeAgents(ids = ['fake']) {
  const drivers = [];
  class FakeDriver {
    constructor(thread) {
      Object.assign(this, { thread, got: [], steered: [], replies: [] });
      drivers.push(this);
    }
    async send({ text }) {
      this.got.push(text);
      const t = this.thread;
      t.session('s1');
      const [word, ...rest] = text.split(' ');
      if (word === 'hold') return void (await new Promise((r) => (this.finish = () => (r(), t.turnEnded()))));
      if (word === 'write') fs.writeFileSync(path.join(t.meta.cwd, rest[0]), `${rest.slice(1).join(' ')}\n`);
      if (word === 'limit') return t.turnEnded({ state: 'error', error: 'Usage limit reached', code: 'limit', until: Date.now() + 60_000 });
      if (word === 'background') {
        t.item({ id: 'bg', type: 'subagent', title: 'Look', status: 'running', background: true });
        this.finish = () => {
          t.item({ id: 'bg', status: 'done' });
          t.turnStarted();
          t.item({ id: 'late', type: 'text', text: 'All of it' });
          t.turnEnded();
        };
      }
      if (word === 'plan') t.proposePlan('# Do it');
      if (word === 'approve' || word === 'question') {
        const reply = await t.ask(
          word === 'approve'
            ? { kind: 'approval', title: 'rm build', detail: 'rm -rf build', what: 'command', always: false }
            : { kind: 'question', title: 'Which color?', questions: [{ question: 'Which color?', options: [{ label: 'red' }, { label: 'blue' }] }, { question: 'Which sizes?', multi: true, options: [{ label: 'S' }, { label: 'L' }] }] },
        );
        this.replies.push(reply);
        if (!reply) return;
      }
      if (word === 'subagent') {
        t.item({ id: `sub${this.got.length}`, type: 'subagent', title: 'Look around', kind: 'explore', status: 'running' });
        t.item({ id: `sub${this.got.length}-1`, type: 'text', text: 'All fine', parent: `sub${this.got.length}` });
        t.item({ id: `sub${this.got.length}`, status: 'done', result: 'All fine' });
      }
      const id = `m${this.got.length}-${Math.random()}`;
      t.item({ id, type: 'text', text: '', streaming: true });
      t.delta(id, 'text', 'You said: ');
      t.delta(id, 'text', text);
      t.item({ id, text: `You said: ${text}`, streaming: undefined });
      t.context(500, 1000);
      t.used({ model: 'fake-1', input: 10, output: 5, cost: 0.01 });
      await t.turnEnded();
    }
    async steer({ text }) {
      if (this.deaf) throw new Error('not ready');
      this.steered.push(text);
    }
    async interrupt() {
      this.thread.turnEnded({ state: 'interrupted' });
    }
    close() {}
  }
  const infos = ids.map((id) => ({ id, label: id, modes: ['ask', 'edits', 'auto'], steer: true, plan: true, login: `${id} login`, installed: true, version: '1.0', signedIn: true, models: [{ id: '', label: 'Default', efforts: ['low', 'high'] }, { id: 'fake-1', label: 'Fake 1', efforts: ['low', 'high'] }] }));
  const agents = {
    defs: {},
    infos,
    thinking: [], // what `think` was asked
    think: async (job) => (agents.thinking.push(job), agents.answer?.(job) ?? { code: 127, stdout: '', stderr: '' }),
    get(id) {
      const info = infos.find((i) => i.id === id);
      if (!info) throw new Error(`Unknown agent "${id}"`);
      return { id, label: id, modes: () => info.modes, Driver: FakeDriver, past: { read: async (session) => agents.pasts.find((p) => p.session === session) } };
    },
    list: async () => infos,
    model: () => null,
    heard: () => true,
    offers: [], // what "/" gives, the same for every agent
    commands: async () => agents.offers,
    known: [],
    pasts: [], // what `past` lists
    past: async () => agents.pasts,
    limits: async () => agents.known,
    knownLimits: () => agents.known,
  };
  return { agents, drivers };
}
