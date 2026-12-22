// Which sessions have an answer you have not read yet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { Unread } from '../src/herdr/unread.js';

function setup(file = path.join(tempDir(), 'unread.json'), agents = [{ pane_id: 'p1', agent_status: 'idle', state_change_seq: 1 }]) {
  const machine = { id: 'm', status: 'online', snapshot: { agents } };
  const fleet = Object.assign(new EventEmitter(), {
    get: () => machine,
    locate: (id) => ({ machine: machine.status === 'online' ? machine : null, paneId: id.split('/')[1] }),
    scheduleChange: () => fleet.emit('change'),
  });
  const unread = new Unread({ fleet, file });
  const a = agents[0];
  const go = (to) => {
    const from = a.agent_status;
    a.agent_status = to;
    fleet.emit('agent-status', { session: { id: 'm/p1' }, from, to });
    a.state_change_seq += 1; // herdr's counter comes with the next snapshot
    fleet.emit('change');
  };
  return { machine, fleet, unread, a, go, file, is: () => fleet.unreadOf(machine, a) };
}

test('a finished turn is unread until it was on a screen, also in the pane with herdr\'s focus', () => {
  const s = setup();
  assert.equal(s.is(), false);
  for (const end of ['done', 'idle']) {
    s.go('working');
    assert.equal(s.is(), false);
    s.go(end);
    assert.equal(s.is(), true, end);
    s.unread.seen('m/p1');
    assert.equal(s.is(), false, `${end}, read`);
    s.fleet.emit('change');
    assert.equal(s.is(), false);
  }
  // Looked at in herdr.
  s.go('working');
  s.go('done');
  s.go('idle');
  assert.equal(s.is(), false);
  // A question is not an answer, and an agent that just started has said nothing.
  s.go('blocked');
  assert.equal(s.is(), false);
  s.go('unknown');
  s.go('idle');
  assert.equal(s.is(), false);
  s.unread.seen('m/gone');
  s.unread.seen(undefined);
});

test('a restart keeps what was read, and notices what finished meanwhile', () => {
  const s = setup();
  s.go('working');
  s.go('done');
  s.unread.seen('m/p1');
  const again = (over = {}) => setup(s.file, [{ ...s.a, ...over }]);
  let r = again();
  assert.equal(r.is(), false, 'before the first look at herdr');
  r.fleet.emit('change');
  assert.equal(r.is(), false);
  r = again({ state_change_seq: s.a.state_change_seq + 2 });
  assert.equal(r.is(), true, 'another turn ended');
  r.fleet.emit('change');
  assert.equal(r.is(), true);

  // Unread in the focused pane: herdr only says "idle".
  const f = setup();
  f.go('working');
  f.go('idle');
  assert.equal(setup(f.file, [{ ...f.a }]).is(), true);
  // A machine that is away keeps its notes, a closed pane does not.
  f.machine.status = 'offline';
  f.fleet.emit('change');
  assert.equal(f.unread.notes.size, 1);
  f.machine.status = 'online';
  f.machine.snapshot.agents = [];
  f.fleet.emit('change');
  assert.equal(f.unread.notes.size, 0);
});
