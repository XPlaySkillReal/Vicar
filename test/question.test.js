import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseQuestion, describeQuestion } from '../src/herdr/question.js';
import { Questions } from '../src/herdr/questions.js';
import { ToolRunner } from '../src/orchestrator/tools.js';

// Screens captured from real agent CLIs (paths and host names replaced).
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'dialogs');
const read = (name, ext = 'txt') => fs.readFileSync(path.join(DIR, `${name}.${ext}`), 'utf8');
const labels = (q) => q.options.map((o) => o.label);

test('Claude Code: permission, folder trust and its own multiple-choice question', () => {
  const perm = parseQuestion(read('claude-permission'));
  assert.equal(perm.title, 'Do you want to proceed?');
  assert.match(perm.detail, /ls \/tmp \| head -3/);
  assert.deepEqual(labels(perm).slice(0, 2), ['Yes', 'Yes, allow reading from /tmp from this project']);
  assert.equal(perm.options.length, 4);
  assert.equal(perm.selected, 0);
  assert.deepEqual(perm.keys, { next: 'down', prev: 'up' });

  const trust = parseQuestion(read('claude-trust'));
  assert.equal(trust.title, 'Quick safety check: Is this a project you created or one you trust?');
  assert.deepEqual(labels(trust), ['No, exit', 'Yes, I trust this folder']);
  assert.equal(trust.selected, 0);

  const ask = parseQuestion(read('claude-ask'));
  assert.equal(ask.title, 'Welche Farbe soll das Logo haben?');
  assert.deepEqual(labels(ask), ['Rot', 'Grün', 'Blau', 'Type something else']);
  assert.equal(ask.options[0].description, 'Logo in Rot');
  assert.equal(ask.options[3].free, 'type', '"Type something else" takes your own text');
  assert.ok(!ask.options.slice(0, 3).some((o) => o.free));
  assert.ok(!perm.options.some((o) => o.free));
});

test('Antigravity CLI: folder trust and command approval', () => {
  const trust = parseQuestion(read('agy-trust'));
  assert.equal(trust.title, 'Do you trust the contents of this project?');
  assert.deepEqual(labels(trust), ['Yes, I trust this folder', 'No, exit']);

  const cmd = parseQuestion(read('agy-command'));
  assert.equal(cmd.title, 'Run this command?');
  assert.match(cmd.detail, /Requesting permission for:\nls \/tmp \| head -3/);
  assert.equal(cmd.options.length, 4);
  assert.equal(cmd.options[3].label, 'No, cancel');
});

test('OpenCode: a row of buttons, the highlighted one found by its color', () => {
  const q = parseQuestion(read('opencode-permission'), read('opencode-permission', 'ansi'));
  assert.equal(q.layout, 'horizontal');
  assert.equal(q.title, 'Permission required');
  assert.match(q.detail, /\$ ls \/tmp \| head -2/);
  assert.deepEqual(labels(q), ['Allow once', 'Allow always', 'Reject']);
  assert.equal(q.selected, 1);
  assert.deepEqual(q.keys, { next: 'right', prev: 'left' });
  // A full screen: the question is only what is inside the dialog's frame.
  const busy = parseQuestion(read('opencode-busy-screen'), read('opencode-busy-screen', 'ansi'));
  assert.equal(busy.title, 'Permission required');
  assert.equal(busy.heading, 'Shell command');
  assert.deepEqual(busy.blocks, [{ kind: 'code', text: '$ uname -s' }]);
  assert.equal(busy.selected, 0);
  // Without colors the highlight is unknown, so no choice is offered.
  assert.equal(parseQuestion(read('opencode-permission')), null);
});

test('Antigravity CLI: its own question with a write-in option', () => {
  const q = parseQuestion(read('agy-ask'));
  assert.equal(q.title, 'Which colour should the logo have?', 'the count is not part of the question');
  assert.equal(q.heading, undefined, '"Question" over a question says nothing');
  assert.equal(q.step, undefined, 'one question of one needs no count');
  assert.deepEqual(labels(q), ['red', 'green', 'blue', 'Write-in...']);
  assert.equal(q.selected, 0);
  assert.equal(q.options[3].free, 'enter');
});

test('OpenCode: its own question, a numbered list highlighted by color', () => {
  const q = parseQuestion(read('opencode-ask'), read('opencode-ask', 'ansi'));
  assert.equal(q.title, 'Welche Farbe soll das Logo haben?');
  assert.deepEqual(labels(q), ['Rot', 'Grün', 'Blau', 'Type your own answer']);
  assert.equal(q.options[1].description, 'Logo in Grün');
  assert.equal(q.selected, 0);
  assert.equal(q.options[3].free, 'enter', 'Enter opens a field for your own words');
  // Without colors the highlight is unknown: no question rather than a guess.
  assert.equal(parseQuestion(read('opencode-ask')), null);
});

test('screens without a dialog give no question', () => {
  assert.equal(parseQuestion(''), null);
  assert.equal(parseQuestion('$ ls\nREADME.md  src\n$ '), null);
  // History lines with bullets far above the prompt are no menu.
  const screen = ['● Ran (npm test)', '  all 12 tests passed', '○ Read 2 files', '', 'Done.', '', '', '', '', '', '', '> '].join('\n');
  assert.equal(parseQuestion(screen), null);
  assert.match(describeQuestion(parseQuestion(read('claude-trust'))), /Options: 1\) No, exit {2}2\) Yes, I trust this folder/);
});

// A fake agent with a vertical menu that reacts to keys like a real TUI.
function fakeMachine({ stuck = false } = {}) {
  const ui = { selected: 0, status: 'blocked', keys: [] };
  const options = ['Yes', 'Yes, and don’t ask again', 'No'];
  const screen = () =>
    ['Bash command', '  rm -rf build', '', 'Do you want to proceed?', ...options.map((o, k) => `${k === ui.selected ? '❯' : ' '} ${k + 1}. ${o}`), '', 'esc to cancel'].join('\n');
  return {
    ui,
    machine: {
      id: 'local',
      label: 'dev',
      status: 'online',
      call: async (method, params) => {
        if (method === 'pane.read') return { read: { text: ui.status === 'blocked' ? screen() : '> ' } };
        if (method === 'agent.get') return { agent: { agent_status: ui.status } };
        if (method === 'agent.send_keys') {
          ui.keys.push(...params.keys);
          for (const k of params.keys) {
            if (stuck) continue;
            if (k === 'down') ui.selected = Math.min(options.length - 1, ui.selected + 1);
            if (k === 'up') ui.selected = Math.max(0, ui.selected - 1);
            if (k === 'enter') ui.status = 'working';
          }
          return {};
        }
        throw new Error(`unexpected ${method}`);
      },
    },
  };
}

function fakeFleet(machine) {
  const session = { id: 'local/w1:p1', paneId: 'w1:p1', machineId: 'local', machine: 'dev', name: 'api', agent: 'claude' };
  return {
    machines: new Map([['local', machine]]),
    resolve: (ref) => {
      if (ref !== session.id && ref !== 'api') throw new Error(`No agent session matches "${ref}"`);
      return { machine, session };
    },
    session,
  };
}

test('answering moves to the option, checks the highlight, then presses Enter', async () => {
  const { machine, ui } = fakeMachine();
  const fleet = fakeFleet(machine);
  const questions = new Questions({ fleet });
  const { question } = await questions.capture({ machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'Claude Code api' });
  assert.equal(question.title, 'Do you want to proceed?');
  assert.equal(questions.list().length, 1);

  await assert.rejects(questions.answer('local/w1:p1', 1, { id: 'another' }), /changed/);
  assert.deepEqual(ui.keys, [], 'nothing pressed when the dialog changed');

  const res = await questions.answer('local/w1:p1', 2, { id: question.id });
  assert.equal(res.answered, 'No');
  assert.deepEqual(ui.keys, ['down', 'down', 'enter']);
  assert.equal(res.status, 'working');
  assert.equal(questions.list().length, 0, 'answered questions are gone');
});

// Claude Code's own question: the last option becomes a text field while highlighted.
function fakeAsk({ deaf = false, opencode = false } = {}) {
  const ui = { selected: 0, status: 'blocked', keys: [], typed: [], own: '', open: false };
  const options = ['Serif', 'Sans', opencode ? 'Type your own answer' : 'Type something else'];
  const row = (o, k) =>
    opencode
      ? [`  ${k + 1}. ${o}`, ...(k === 2 && ui.open ? [`     ${ui.own || 'Type your own answer'}`] : [])]
      : [`${k === ui.selected ? '❯' : ' '} ${k + 1}. ${k === 2 && ui.own ? ui.own : o}`];
  const screen = () => ['Ask · Schrift', '', 'Welche Schrift?', ...options.flatMap(row), '', 'enter to select · esc to cancel'].join('\n');
  // OpenCode shows the highlight only in color.
  const ansi = () =>
    screen()
      .split('\n')
      .map((line) => {
        const k = options.findIndex((o, n) => line.startsWith(`  ${n + 1}. `));
        return k < 0 ? line : `\x1b[48;2;${k === ui.selected ? '30;30;30' : '20;20;20'}m${line}\x1b[0m`;
      })
      .join('\n');
  const machine = {
    id: 'local',
    label: 'dev',
    status: 'online',
    call: async (method, params) => {
      if (method === 'pane.read') return { read: { text: ui.status !== 'blocked' ? '> ' : opencode && params.format === 'ansi' ? ansi() : screen() } };
      if (method === 'agent.get') return { agent: { agent_status: ui.status } };
      if (method === 'pane.send_input') {
        ui.typed.push(params.text);
        if (!deaf && ui.selected === 2 && (ui.open || !opencode)) ui.own += params.text;
        return {};
      }
      if (method === 'agent.send_keys') {
        ui.keys.push(...params.keys);
        // Like OpenCode: keys that arrive together, only the first counts.
        const k = params.keys[0];
        if (k === 'down') ui.selected = Math.min(options.length - 1, ui.selected + 1);
        if (k === 'enter' && opencode && ui.selected === 2 && !ui.open) ui.open = true;
        else if (k === 'enter') ui.status = 'working';
        return {};
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return { machine, ui };
}

test('your own answer: typed into the text option, sent only once it shows there', async () => {
  const { machine, ui } = fakeAsk();
  const questions = new Questions({ fleet: fakeFleet(machine) });
  await questions.capture({ machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'x' });
  await assert.rejects(questions.answer('local/w1:p1', 0, { text: 'Grotesk' }), /no text/);
  await assert.rejects(questions.answer('local/w1:p1', 2), /Type your answer/);
  assert.deepEqual(ui.keys, [], 'nothing pressed for a wrong request');
  const res = await questions.answer('local/w1:p1', 2, { text: '  Eine schmale\nGrotesk ' });
  assert.equal(res.answered, 'Eine schmale Grotesk', 'one line: a newline would send it early');
  assert.deepEqual(ui.typed, ['Eine schmale Grotesk']);
  assert.deepEqual(ui.keys, ['down', 'down', 'enter']);

  const deaf = fakeAsk({ deaf: true });
  const q2 = new Questions({ fleet: fakeFleet(deaf.machine) });
  await q2.capture({ machine: deaf.machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'x' });
  await assert.rejects(q2.answer('local/w1:p1', 2, { text: 'Grotesk' }), /did not show up/);
  assert.ok(!deaf.ui.keys.includes('enter'), 'no Enter when the text did not arrive');
});

test('your own answer in OpenCode: Enter opens the field, then the text, then Enter', async () => {
  const { machine, ui } = fakeAsk({ opencode: true });
  const questions = new Questions({ fleet: fakeFleet(machine) });
  const { question } = await questions.capture({ machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'x' });
  assert.equal(question.options[2].free, 'enter');
  const res = await questions.answer('local/w1:p1', 2, { text: 'Grotesk' });
  assert.equal(res.answered, 'Grotesk');
  assert.deepEqual(ui.keys, ['down', 'down', 'enter', 'enter'], 'one arrow key at a time');
  assert.deepEqual(ui.typed, ['Grotesk']);
  assert.equal(ui.status, 'working');
});

test('no Enter when the highlight does not move', async () => {
  const { machine, ui } = fakeMachine({ stuck: true });
  const questions = new Questions({ fleet: fakeFleet(machine) });
  await questions.capture({ machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'x' });
  await assert.rejects(questions.answer('local/w1:p1', 1), /did not move/);
  assert.ok(!ui.keys.includes('enter'));
});

test('the orchestrator answers by option: no extra confirmation when the user just decided', async () => {
  const { machine, ui } = fakeMachine();
  const fleet = fakeFleet(machine);
  const questions = new Questions({ fleet });
  await questions.capture({ machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'Claude Code api' });
  const asked = [];
  const runner = new ToolRunner({
    fleet,
    questions,
    settings: { get: () => ({ orchestrator: { confirmDangerous: true } }) },
    confirm: async (ask) => {
      asked.push(ask);
      return false;
    },
  });
  // In a turn Vicar started (an event), the user is asked first, with the option spelled out.
  const declined = await runner.run('answer_session', { session: 'api', option: 1 }, { turnKind: 'event' });
  assert.equal(declined.ok, false);
  assert.match(asked[0].title, /^Answer .+: “Yes”$/);
  assert.equal(asked[0].detail, 'Do you want to proceed?\nrm -rf build', 'with the command it is about');
  assert.deepEqual(ui.keys, []);

  // Nothing it was not shown: the question comes back first.
  const unseen = await runner.run('answer_session', { session: 'api', option: 1 }, { turnKind: 'user' });
  assert.equal(unseen.ok, false);
  assert.match(unseen.text, /asks something else[\s\S]*rm -rf build/);
  assert.deepEqual(ui.keys, []);

  // Asked only after the user spoke: they cannot have meant it.
  await runner.run('answer_session', { session: 'api', option: 1 }, { turnKind: 'user', turnAt: 1 });
  assert.equal(asked.length, 2);
  assert.deepEqual(ui.keys, []);

  // Right after the user said what to pick, it just happens.
  const done = await runner.run('answer_session', { session: 'api', option: 1 }, { turnKind: 'user' });
  assert.equal(done.ok, true, done.text);
  assert.match(done.text, /Chose "Yes"/);
  assert.deepEqual(ui.keys, ['enter']);
  assert.equal(asked.length, 2);
});

test('the same options about another command are another question', () => {
  const ask = (cmd) => parseQuestion(['Bash command', '', `  ${cmd}`, '', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel'].join('\n'));
  const [a, b] = [ask('ls'), ask('rm -rf build')];
  assert.ok(a.id && b.id);
  assert.notEqual(a.id, b.id);
  assert.equal(ask('ls').id, a.id);
});

// --- what a dialog is about: headings, code, diffs, plans -------------------------

const kinds = (q) => q.blocks.map((b) => b.kind);

test('the command, diff or plan a dialog is about comes as its own block', () => {
  const perm = parseQuestion(read('claude-permission'));
  assert.equal(perm.heading, 'Bash command');
  assert.deepEqual(perm.blocks, [
    { kind: 'text', text: 'Run shell command' },
    { kind: 'code', text: 'ls /tmp | head -3' },
  ]);

  const edit = parseQuestion(read('claude-edit'), read('claude-edit', 'ansi'));
  assert.equal(edit.heading, 'Edit file');
  assert.equal(edit.title, 'Do you want to make this edit to math.js?');
  assert.deepEqual(kinds(edit), ['text', 'diff']);
  assert.match(edit.blocks[1].text, /^ 1 -export function add\(a, b\) \{\n 1 \+\/\*\*/);
  assert.equal(edit.options[1].label, 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session', 'key names are left out');

  const plan = parseQuestion(read('claude-plan'), read('claude-plan', 'ansi'));
  assert.equal(plan.title, 'Would you like to proceed?');
  assert.equal(plan.heading, 'Ready to code?');
  assert.deepEqual(kinds(plan), ['text']);
  assert.match(plan.blocks[0].text, /Here is Claude's plan:\n\nPlan: mul\(a, b\) in math.js/);
  assert.match(plan.blocks[0].text, /It needs a multiplication function, documented like sum\./, 'wrapped lines are joined');
  assert.equal(plan.options[2].free, 'type', '"Tell Claude what to change" takes your words');
  assert.equal(plan.options[2].description, undefined, 'a line that only explains keys is no description');

  const fetch = parseQuestion(read('claude-fetch'), read('claude-fetch', 'ansi'));
  assert.equal(fetch.heading, 'Fetch · from the web-fetch agent', 'the key hint at the right is cut off');

  const agy = parseQuestion(read('agy-edit'), read('agy-edit', 'ansi'));
  assert.equal(agy.heading, 'Pending edit', 'Antigravity names the dialog above its rule');
  assert.equal(agy.title, 'Accept this file edit?');
  assert.deepEqual(kinds(agy), ['text', 'diff']);
  assert.ok(!agy.detail.includes('shift+tab'), 'key hints are left out');

  const cmd = parseQuestion(read('agy-command'));
  assert.equal(cmd.heading, 'Command');
  assert.deepEqual(cmd.blocks.at(-1), { kind: 'code', text: 'ls /tmp | head -3' });

  const oc = parseQuestion(read('opencode-edit'), read('opencode-edit', 'ansi'));
  assert.equal(oc.title, 'Permission required');
  assert.deepEqual(kinds(oc), ['text', 'diff']);
  assert.equal(oc.blocks[0].text, '→ Edit math.js');
  assert.ok(!oc.blocks[1].text.includes('█'), 'no scrollbar in the diff');
});

test('several questions in one dialog: which one this is, and the review at the end', () => {
  const c1 = parseQuestion(read('claude-multi-1'), read('claude-multi-1', 'ansi'));
  assert.equal(c1.title, 'Welche Farbe soll das Logo haben?');
  assert.deepEqual(c1.step, { at: 1, of: 2, tabs: [{ label: 'Farbe', done: false }, { label: 'Extras', done: false }] });
  assert.deepEqual(c1.blocks, [], 'the tabs are no context');
  // Without colors the current question is the first one not answered yet.
  assert.equal(parseQuestion(read('claude-multi-2')).step.at, 2);

  const review = parseQuestion(read('claude-review'), read('claude-review', 'ansi'));
  assert.equal(review.review, true);
  assert.equal(review.title, '');
  assert.deepEqual(review.blocks, [{ kind: 'answers', pairs: [['Farbe', 'Rot'], ['Extras', 'Schatten, Animation']] }]);
  assert.deepEqual(labels(review), ['Submit answers', 'Cancel']);

  const o1 = parseQuestion(read('opencode-multi-1'), read('opencode-multi-1', 'ansi'));
  assert.equal(o1.step.at, 1);
  assert.equal(o1.step.of, 2);
  const oReview = parseQuestion(read('opencode-review'), read('opencode-review', 'ansi'));
  assert.equal(oReview.review, true);
  assert.deepEqual(labels(oReview), ['Submit']);
  assert.equal(oReview.selected, 0);
  assert.deepEqual(oReview.blocks[0].pairs, [['Farbe', 'Rot'], ['Extras', 'Schatten, Animation']]);

  const agy = parseQuestion(read('agy-multi'), read('agy-multi', 'ansi'));
  assert.deepEqual(agy.step, { at: 2, of: 2 });
  assert.equal(agy.title, 'Welche Extras möchtest du?');
});

test('options to tick together: the boxes, the toggle key and how to send them', () => {
  const claude = parseQuestion(read('claude-multi-2'), read('claude-multi-2', 'ansi'));
  assert.deepEqual(labels(claude), ['Schatten', 'Rahmen', 'Animation', 'Type something else', 'Next']);
  assert.deepEqual(
    claude.options.map((o) => o.checked),
    [false, false, false, false, undefined],
  );
  assert.equal(claude.options[4].action, true);
  assert.deepEqual(claude.multi, { toggle: 'space', submit: { option: 4 } });
  // The highlight on "Next", which sits deeper than the options.
  const next = parseQuestion(read('claude-multi-next'), read('claude-multi-next', 'ansi'));
  assert.equal(next.selected, 4);
  assert.deepEqual(
    next.options.map((o) => o.checked),
    [true, false, true, false, undefined],
  );

  const agy = parseQuestion(read('agy-multi'), read('agy-multi', 'ansi'));
  assert.deepEqual(agy.multi, { toggle: 'space', submit: { key: 'enter' } });
  assert.equal(agy.options[3].free, 'enter');

  const oc = parseQuestion(read('opencode-multi-2'), read('opencode-multi-2', 'ansi'));
  assert.deepEqual(oc.multi, { toggle: 'enter', submit: { key: 'tab' } });
  assert.deepEqual(
    oc.options.map((o) => o.checked),
    [true, false, true, false],
  );
  assert.ok(!oc.blocks.some((b) => /select all/.test(b.text ?? '')));
  assert.match(describeQuestion(oc), /--pick/);
});

// A fake agent with options to tick: `toggle` ticks, `submit` sends.
function fakeTicks({ toggle = 'space', submit = 'next', stuck = false } = {}) {
  const options = ['Schatten', 'Rahmen', 'Animation'];
  const ui = { selected: 0, ticked: new Set([1]), status: 'blocked', keys: [], sent: null };
  const rows = submit === 'next' ? [...options, 'Next'] : options;
  const screen = () => {
    const lines = ['Welche Extras?'];
    rows.forEach((o, k) => {
      const box = k < options.length ? `[${ui.ticked.has(k) ? '✔' : ' '}] ` : '';
      lines.push(k < options.length ? `${k === ui.selected ? '❯' : ' '} ${k + 1}. ${box}${o}` : `${k === ui.selected ? '❯' : ' '}    ${o}`);
    });
    lines.push('', `↑/↓ to navigate · ${toggle} to toggle · ${submit === 'enter' ? 'enter to submit' : submit === 'tab' ? '⇆ tab' : 'enter to confirm'} · esc to cancel`);
    return lines.join('\n');
  };
  const machine = {
    id: 'local',
    label: 'dev',
    status: 'online',
    call: async (method, params) => {
      if (method === 'pane.read') return { read: { text: ui.status === 'blocked' ? screen() : '> ' } };
      if (method === 'agent.get') return { agent: { agent_status: ui.status } };
      if (method === 'agent.send_keys') {
        for (const k of params.keys) {
          ui.keys.push(k);
          if (k === 'down') ui.selected = Math.min(rows.length - 1, ui.selected + 1);
          else if (k === 'up') ui.selected = Math.max(0, ui.selected - 1);
          else if (k === toggle && ui.selected < options.length && !(k === 'enter' && submit === 'enter')) {
            if (stuck) continue;
            if (ui.ticked.has(ui.selected)) ui.ticked.delete(ui.selected);
            else ui.ticked.add(ui.selected);
          } else if ((k === 'enter' && (submit === 'enter' || ui.selected === options.length)) || (k === 'tab' && submit === 'tab')) {
            ui.sent = [...ui.ticked].sort();
            ui.status = 'working';
          }
        }
        return {};
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return { machine, ui };
}

test('ticking: only the boxes that change are toggled, checked on screen, then sent', async () => {
  for (const [toggle, submit] of [
    ['space', 'next'],
    ['space', 'enter'],
    ['enter', 'tab'],
  ]) {
    const { machine, ui } = fakeTicks({ toggle, submit });
    const questions = new Questions({ fleet: fakeFleet(machine) });
    const { question } = await questions.capture({ machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'x' });
    assert.ok(question.multi, `${toggle}/${submit}: several can be ticked`);
    await assert.rejects(questions.answer('local/w1:p1', 0), /Several options can be ticked/);
    const res = await questions.answer('local/w1:p1', undefined, { pick: [0, 2] });
    assert.equal(res.answered, 'Schatten, Animation');
    assert.deepEqual(ui.sent, [0, 2], `${toggle}/${submit}: "Rahmen" was unticked, the others ticked`);
    assert.equal(ui.keys.filter((k) => k === toggle).length - (submit === 'enter' && toggle === 'enter' ? 1 : 0), 3);
  }

  const stuck = fakeTicks({ stuck: true });
  const q2 = new Questions({ fleet: fakeFleet(stuck.machine) });
  await q2.capture({ machine: stuck.machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'x' });
  await assert.rejects(q2.answer('local/w1:p1', undefined, { pick: [0] }), /did not change/);
  assert.equal(stuck.ui.sent, null, 'nothing sent when a tick did not take');
});

test('a dialog herdr calls "done" is shown as blocked until it is gone', async () => {
  const { Machine } = await import('../src/herdr/machine.js');
  const m = new Machine({ id: 'local', label: 'dev', kind: 'local' });
  m.snapshot = { workspaces: [], tabs: [], panes: [{ pane_id: 'w1:p1', agent_status: 'working' }], agents: [{ pane_id: 'w1:p1', agent: 'agy', agent_status: 'working' }] };
  let screen = { text: read('agy-edit'), ansi: read('agy-edit', 'ansi') };
  m.transport = {};
  m.call = async (method, params) => {
    if (method === 'pane.read') return { read: { text: screen[params.format] } };
    throw new Error(`unexpected ${method}`);
  };
  const seen = [];
  m.on('agent-status', (ev) => seen.push(`${ev.from}>${ev.to}`));
  // "done" with Antigravity's file edit approval on the screen: blocked, in order with what follows.
  m.onStatusEvent({ pane_id: 'w1:p1', agent_status: 'done' });
  await m.onStatusEvent({ pane_id: 'w1:p1', agent_status: 'done' });
  assert.equal(m.snapshot.agents[0].agent_status, 'blocked');
  assert.equal(m.snapshot.panes[0].agent_status, 'blocked');
  await m.onStatusEvent({ pane_id: 'w1:p1', agent_status: 'working' });
  assert.equal(m.dialogs.size, 0, 'herdr moved on');
  // "done" with a finished answer on the screen is just done.
  screen = { text: '● All done.\n\n> ', ansi: '' };
  await m.onStatusEvent({ pane_id: 'w1:p1', agent_status: 'done' });
  assert.equal(m.snapshot.agents[0].agent_status, 'done');
  // A dialog that went away while herdr still says done.
  screen = { text: read('agy-edit'), ansi: read('agy-edit', 'ansi') };
  await m.onStatusEvent({ pane_id: 'w1:p1', agent_status: 'working' });
  await m.onStatusEvent({ pane_id: 'w1:p1', agent_status: 'done' });
  m.clearDialog('w1:p1');
  assert.equal(m.snapshot.agents[0].agent_status, 'done');
  assert.deepEqual(seen, ['working>blocked', 'blocked>working', 'working>done', 'done>working', 'working>blocked', 'blocked>done']);
});

test('Claude Code: text already typed, the countdown, and a single question with boxes', () => {
  const typed = parseQuestion(read('claude-typed'), read('claude-typed', 'ansi'));
  assert.deepEqual(labels(typed), ['Blau (Recommended)', 'Rot', 'Grün', 'Type something else']);
  assert.equal(typed.options[3].typed, 'Lila bitte');
  assert.equal(typed.options[3].free, 'type');

  const auto = parseQuestion(read('claude-auto'), read('claude-auto', 'ansi'));
  assert.equal(auto.auto, 20);
  assert.doesNotMatch(auto.hint, /auto-continue/);
  assert.equal(auto.selected, 0);

  const ticks = parseQuestion(read('claude-ticks-only'), read('claude-ticks-only', 'ansi'));
  assert.deepEqual(labels(ticks), ['Schatten', 'Rahmen', 'Animation', 'Type something else', 'Submit']);
  assert.deepEqual(ticks.multi, { toggle: 'space', submit: { option: 4 } });
  assert.equal(ticks.heading, 'Extras');
  assert.match(describeQuestion(ticks), /--text/);
  // The review's "Cancel" and other dialogs keep their last option.
  assert.equal(parseQuestion(read('claude-review'), read('claude-review', 'ansi')).options[1].free, undefined);
  assert.equal(parseQuestion(read('claude-permission')).options.at(-1).typed, undefined);
});

// Claude Code's own question: a field that ticks itself among the boxes.
function fakeOwnQuestion({ multi, typed = '' }) {
  const names = ['Schatten', 'Rahmen'];
  const ui = { at: 0, ticked: new Set(), typed, status: 'blocked', sent: null };
  const last = multi ? 3 : 2;
  const row = (k, box, label) => `  ${k === ui.at ? '❯' : ' '} ${k + 1}. ${multi ? `[${box ? '✔' : ' '}] ` : ''}${label}`;
  const screen = () =>
    ['─'.repeat(80), '  Ask · Extras', '', '  Welche Extras?', ...names.map((n, k) => row(k, ui.ticked.has(k), n)), row(2, ui.typed, ui.typed || 'Type something else'), ...(multi ? [`  ${ui.at === 3 ? '❯' : ' '}    Submit`] : []), '', '  ↑/↓ to navigate · space to toggle · esc to cancel'].join('\n');
  const machine = {
    id: 'local',
    label: 'dev',
    status: 'online',
    call: async (method, params) => {
      if (method === 'pane.read') return { read: { text: ui.status === 'blocked' ? screen() : '> ' } };
      if (method === 'agent.get') return { agent: { agent_status: ui.status } };
      if (method === 'pane.send_input') ui.typed += params.text;
      if (method === 'agent.send_keys') {
        for (const k of params.keys) {
          if (k === 'down') ui.at = Math.min(last, ui.at + 1);
          else if (k === 'up') ui.at = Math.max(0, ui.at - 1);
          else if (k === 'ctrl+u') ui.typed = '';
          else if (k === 'space') ui.ticked.has(ui.at) ? ui.ticked.delete(ui.at) : ui.ticked.add(ui.at);
          else if (k === 'enter' && ui.at === last) {
            ui.sent = [...[...ui.ticked].map((n) => names[n]), ui.typed].filter(Boolean);
            ui.status = 'working';
          }
        }
      }
      return {};
    },
  };
  return { machine, ui };
}

test('own words next to ticks, and text left in the field is replaced', async () => {
  const ask = async (opts, index, answer) => {
    const { machine, ui } = fakeOwnQuestion(opts);
    const questions = new Questions({ fleet: fakeFleet(machine) });
    await questions.capture({ machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'x' });
    const res = await questions.answer('local/w1:p1', index, answer);
    return { res, ui };
  };
  const both = await ask({ multi: true }, undefined, { pick: [1], text: 'Glanz' });
  assert.deepEqual(both.ui.sent, ['Rahmen', 'Glanz']);
  assert.equal(both.res.answered, 'Rahmen, Glanz');
  assert.deepEqual((await ask({ multi: true }, undefined, { pick: [], text: 'Glanz' })).ui.sent, ['Glanz'], 'words alone');
  assert.deepEqual((await ask({ multi: true, typed: 'Alt' }, undefined, { pick: [0] })).ui.sent, ['Schatten'], 'left-over text is not sent along');
  assert.deepEqual((await ask({ multi: false, typed: 'Alt' }, 2, { text: 'Neu' })).ui.sent, ['Neu']);
  await assert.rejects(ask({ multi: true }, undefined, { pick: [] }), /at least one/);
});

test('the next question stays open while herdr briefly says "done"', async () => {
  let screen = 'claude-multi-1';
  const machine = {
    id: 'local',
    label: 'dev',
    status: 'online',
    call: async (method, params) => {
      if (method === 'pane.read') return { read: { text: read(screen, params.format === 'ansi' ? 'ansi' : 'txt') } };
      if (method === 'agent.get') return { agent: { agent_status: 'done' } };
      if (method === 'agent.send_keys' && params.keys[0] === 'enter') screen = 'claude-multi-2';
      return {};
    },
  };
  const questions = new Questions({ fleet: fakeFleet(machine) });
  await questions.capture({ machine, paneId: 'w1:p1', sessionId: 'local/w1:p1', label: 'x' });
  const res = await questions.answer('local/w1:p1', 0);
  assert.equal(res.status, 'blocked');
  assert.equal(questions.get('local/w1:p1').title, 'Welche Extras möchtest du?');
});

test('Claude Code: a question of several lines (with a bar beside it) is not taken for options', () => {
  for (const [name, selected] of [['claude-multi-line', 0], ['claude-multi-line-submit', 5]]) {
    const q = parseQuestion(read(name), read(name, 'ansi'));
    assert.equal(q.title, 'Welches Studio-Mikrofon soll ich verbessern?');
    assert.match(q.detail, /Geändert habe ich noch nichts\.$/);
    assert.deepEqual(q.options.map((o) => o.label), ['„Studio Mikrofon“ am PC', 'Raummikrofon für Studio', 'Handy-App (Android)', 'Browser-Mikrofon', 'Type something else', 'Submit']);
    assert.equal(q.selected, selected);
    assert.equal(q.multi.submit.option, 5);
  }
});
