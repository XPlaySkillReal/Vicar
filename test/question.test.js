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
  assert.equal(busy.detail, '# Shell command\n$ uname -s');
  assert.equal(busy.selected, 0);
  // Without colors the highlight is unknown, so no choice is offered.
  assert.equal(parseQuestion(read('opencode-permission')), null);
});

test('Antigravity CLI: its own question with a write-in option', () => {
  const q = parseQuestion(read('agy-ask'));
  assert.equal(q.title, 'Question 1/1: Which colour should the logo have?');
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

  await assert.rejects(questions.answer('local/w1:p1', 1, { expect: ['Yes', 'No'] }), /changed/);
  assert.deepEqual(ui.keys, [], 'nothing pressed when the dialog changed');

  const res = await questions.answer('local/w1:p1', 2, { expect: labels(question) });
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
  assert.equal(asked[0].detail, 'Do you want to proceed?');
  assert.deepEqual(ui.keys, []);

  // Right after the user said what to pick, it just happens.
  const done = await runner.run('answer_session', { session: 'api', option: 1 }, { turnKind: 'user' });
  assert.equal(done.ok, true, done.text);
  assert.match(done.text, /Chose "Yes"/);
  assert.deepEqual(ui.keys, ['enter']);
  assert.equal(asked.length, 1);
});
