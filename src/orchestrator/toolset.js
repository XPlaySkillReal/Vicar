// The tools the orchestrator agent gets, as its host offers them over MCP.
// Each one is carried out by tools.js, apart from `ask_user`, which the
// orchestrator itself answers (orchestrator.js). They are read again with every
// call of its model, so together with the instructions they stay under 13,000
// characters (test/prompt-budget.test.js).

import { LIMITS } from '../memory/gate.js';

const str = (description, more = {}) => ({ type: 'string', description, ...more });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required }); // checkInput refuses anything else

const THREAD = str('Thread id from the snapshot, like "local/t_ab12", or its unique title.');

export const TOOLS = [
  {
    name: 'work',
    description: 'Give an agent a wish of the user, in a new thread (folder) or in one that is there (thread). A new one works in its own copy of the project. It runs in the background; Vicar checks the result and tells the user.',
    inputSchema: obj({
      prompt: str('The whole wish in the user\'s sense, with all steps, paths and limits they named, and what must be true at the end. The agent knows nothing else.'),
      title: str('What it is about, in one to four words.'),
      folder: str('For a new thread: the project folder, a full path or one starting with ~.'),
      thread: str('To go on in this thread: id or unique title.'),
      machine: str('Machine id or name. Needed when several are connected.'),
      reads_only: bool('It only looks something up or runs something; no file is to change.'),
      here: bool('Only when the user said "without a copy": it changes the project itself, and nothing is checked.'),
      agent: str('Only when the user named one.', { enum: ['default', 'claude', 'codex', 'agy', 'opencode'] }),
      model: str('Only when the user named one.'),
      effort: str('Only when the user named one.'),
      mode: str('Only when the user named one.', { enum: ['ask', 'edits', 'auto', 'full'] }),
      plan: bool('It proposes a plan first, which the user has to approve. Only when they want that.'),
      now: bool('For a thread at work: into its running turn instead of after it.'),
      attachments: { type: 'array', items: { type: 'string' }, description: 'Ids of files the user attached.' },
      anyway: bool('Send although its cache is cold. Only when the user chose that.'),
    }, ['prompt']),
  },
  {
    name: 'look',
    description: 'Look closer. With thread: its last messages and steps; with changes, file or commit what really changed there, from git. Without thread: every session, sorted into finished, needing something, kept (why) and at work.',
    inputSchema: obj({ thread: THREAD, items: int('How many entries, default 12.'), changes: bool('Changed files, commits and the diff, cut off after 8000 characters.'), file: str('Only the diff of this file.'), commit: str('What this commit did (its hash).') }),
  },
  {
    name: 'answer',
    description: 'Answer what a thread waits for, as the user decided: a question, an approval, or with carry_out its plan.',
    inputSchema: obj({
      thread: THREAD,
      ask: str('Id of the question, from the snapshot.'),
      decision: str('For an approval.', { enum: ['allow', 'always', 'deny'] }),
      message: str('With deny: what it should do instead.'),
      answers: { type: 'array', description: "One entry per question, in order: the option's number, several in an array, or the user's own words.", items: {} },
      carry_out: str('Its plan: in the same thread, or in a new one that knows only the plan.', { enum: ['here', 'new_thread'] }),
    }, ['thread']),
  },
  {
    name: 'thread',
    description: 'Stop, put aside, bring back, rename or delete threads. Delete asks the user; of several, those with something open or not merged stay, and you get the reasons.',
    inputSchema: obj({ do: str('What.', { enum: ['stop', 'settle', 'activate', 'rename', 'delete'] }), threads: { type: 'array', items: { type: 'string' }, description: 'Their ids or unique titles.' }, title: str('For rename: one to four words.') }, ['do', 'threads']),
  },
  { name: 'land', description: 'Bring the checked result of a thread into the project: merge, push (merges first) or deploy (merges and pushes first). Code does it and tells the user. Vicar asks before a push or a deployment.', inputSchema: obj({ thread: THREAD, to: str('How far.', { enum: ['merge', 'push', 'deploy'] }) }, ['thread', 'to']) },
  { name: 'run_command', description: 'Run a shell command on a machine and get the end of its output (at most two minutes). Asks the user first, except for plain git add, commit and merge in a known project.', inputSchema: obj({ folder: str('Full path, or starting with ~.'), command: str('The command.'), machine: str('Machine id or name.') }, ['folder', 'command']) },
  { name: 'ask_user', description: 'Ask the user the one thing you must know before you can give out work. It takes the place of your answer and ends your turn; what they say comes as the next message.', inputSchema: obj({ question: str('One short question, at most 300 characters.'), why: str('What depends on the answer, at most 200 characters.'), options: { type: 'array', items: { type: 'string' }, maxItems: 4, description: 'Two to four likely answers of at most 80 characters, the one you recommend first; or none.' } }, ['question', 'why']) },
  {
    name: 'automate',
    description: 'Do something later or once something happens; all conditions must hold. Without run and cancel: the list of plans.',
    inputSchema: obj({
      at: str("The user's local time: 22:00, \"tomorrow 08:00\", \"fri 08:00\", \"2027-03-01 08:00\"."),
      in: str('After a while: 30m, 2h, 3d.'),
      every: str('Repeat: day, weekdays, mon,thu (with at), or 6h.'),
      online: str('Once this machine is connected.'),
      offline: str('Once this machine is gone.'),
      reach: str('Once this answers: host:port or a web address.'),
      done: str('Once the agent of this thread has finished.'),
      after: str('Once the agent of this earlier plan (its id) has finished.'),
      until: str('Give up then. Default 14 days.'),
      run: {
        type: 'object',
        properties: {
          do: { type: 'string', enum: ['work', 'say', 'run_command', 'thread', 'wake'], description: 'say is a reminder. wake gives you a turn then: only when you have to look or decide.' },
          text: str('For say and wake.'),
          args: { type: 'object', description: 'For the others: the input of that tool. Of thread only stop.' },
        },
        required: ['do'],
      },
      cancel: str('Take the plan with this id off.'),
    }),
  },
  { name: 'remember', description: 'Save what lasts: a preference, a rule, a fact, a note, or a playbook (title, when, steps).', inputSchema: obj({ kind: { type: 'string', enum: ['preference', 'rule', 'fact', 'note', 'playbook'] }, text: str(`Not for a playbook. At most ${LIMITS.core} characters, a note ${LIMITS.note}.`), title: str(`What it is about and when it matters, with the names in it; later only this is shown. At most ${LIMITS.title} characters.`), when: str(`Playbook: when it fits, at most ${LIMITS.playbookWhen} characters.`), steps: str(`Playbook: at most ${LIMITS.playbookSteps} characters.`), full: bool('true: always show the whole text, for what forbids, limits or protects something. false: the title is enough. In doubt true.') }, ['kind']) },
  { name: 'recall', description: 'Search memory, notes and earlier conversations. The exact title of a note opens it, "Title#Heading" one section; ids (m_…) from <vicar-memory> open those entries in full, several at once.', inputSchema: obj({ query: str('Words, a title, or ids.'), from: int('Go on at this character of a long note.') }, ['query']) },
  { name: 'forget', description: 'Archive a memory item that is wrong, or move a note to the trash by its exact title.', inputSchema: obj({ query: str('Words, id or title.') }, ['query']) },
  { name: 'write_note', description: 'Write a Markdown note, or add to the one with that title. Link others with [[Title]].', inputSchema: obj({ title: str('A title one would search for.'), text: str('Markdown.'), replace: bool('Rewrite it instead of adding.') }, ['title', 'text']) },
  { name: 'usage_limits', description: "Usage limits of the agents' accounts: how much is used and when each resets.", inputSchema: obj({ refresh: bool('Ask the agents now.') }) },
  { name: 'list_tasks', description: 'The last 20 tasks you gave out and how they ended. With find or days it searches all there ever were, with their answers.', inputSchema: obj({ find: str('Words in the task, its answer, title or folder.'), days: int('Only the last days.') }) },
];

/** What an automation may run without you, besides `say` and `wake`. */
export const PLANNABLE = ['work', 'run_command', 'thread'];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** Check a call against its schema as far as it matters. Throws with what is wrong. */
export function checkInput(name, input) {
  const tool = BY_NAME.get(name);
  if (!tool) throw new Error(`Unknown tool ${name}`);
  const { properties, required } = tool.inputSchema;
  const args = {};
  for (const [k, v] of Object.entries(input && typeof input === 'object' ? input : {})) {
    const p = Object.hasOwn(properties, k) ? properties[k] : null;
    if (!p) throw new Error(`${name} has no "${k}". It takes: ${Object.keys(properties).join(', ')}`);
    if (v === null || v === undefined || v === '') continue;
    if (p.type === 'string' && typeof v !== 'string') throw new Error(`${k} must be text`);
    if (p.type === 'integer' && !Number.isInteger(Number(v))) throw new Error(`${k} must be a number`);
    if (p.type === 'array' && !Array.isArray(v)) throw new Error(`${k} must be a list`);
    if (p.enum && !p.enum.includes(v)) throw new Error(`${k} must be one of: ${p.enum.join(', ')}`);
    args[k] = p.type === 'integer' ? Number(v) : p.type === 'boolean' ? v === true || v === 'true' : v;
  }
  const missing = required.filter((k) => args[k] === undefined || (typeof args[k] === 'string' && !args[k].trim()));
  if (missing.length) throw new Error(`Missing: ${missing.join(', ')}`);
  return args;
}
