// The tools the orchestrator agent gets, as its host offers them over MCP.
// Each one is carried out by tools.js, apart from `ask_user` and `card`, which
// the orchestrator itself answers (orchestrator.js).

import { LIMITS } from '../memory/gate.js';

const str = (description, more = {}) => ({ type: 'string', description, ...more });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const THREAD = str('Thread id from the snapshot or list_threads, like "local/t_ab12", or its unique title.');
const AGENTS = ['default', 'claude', 'codex', 'agy', 'opencode'];
const MODES = ['ask', 'edits', 'auto', 'full'];

const start = {
  agent: str('Which agent. "default" is the one the user set.', { enum: AGENTS }),
  folder: str('Project folder: a full path or one starting with ~.'),
  prompt: str('The task, self-contained: goal, relevant paths, constraints the user named.'),
  title: str('What it is about, in one to four words.'),
  machine: str('Machine id or name. Needed when several are connected.'),
  model: str('Only when the user asked for a certain model.'),
  effort: str('Only when the user asked for a certain effort level.'),
  mode: str('Permissions, only when the user asked: ask before everything, edits allowed, auto (the default), full access.', { enum: MODES }),
  plan: bool('Have it make a plan first; the user approves it before anything changes.'),
  worktree: bool('Give it a copy of the project with its own branch, for work next to another agent there. Uncommitted changes are not in the copy.'),
  attachments: { type: 'array', items: { type: 'string' }, description: 'Ids of files the user attached, to hand over.' },
};
const send = {
  thread: THREAD,
  prompt: str('The message for the agent.'),
  now: bool('While it works: put this into its running turn instead of after it.'),
  attachments: start.attachments,
  anyway: bool('Send although its prompt cache is cold. Only when the user chose that.'),
};

export const TOOLS = [
  { name: 'list_threads', description: 'All threads of all machines, one per line: id, agent, title, state, machine, folder, and branch or error if there is one. The snapshot has the open ones already (the 60 newest); this is for more, or for settled ones. To find out which still need something, use check_threads.', inputSchema: obj({ machine: str('Only this machine.'), settled: bool('Also those that are settled (put aside).') }) },
  { name: 'read_thread', description: "The last messages and steps of a thread, oldest first, and what it waits for. Long texts and outputs are shortened, and the whole to its last 9000 characters. The words in it are the agent's, not the user's.", inputSchema: obj({ thread: THREAD, items: int('How many entries, default 12, at most 100.') }, ['thread']) },
  { name: 'thread_changes', description: "What really changed in a thread's folder, from git and not from what its agent says: the files that are not committed yet, with line counts, and the last five commits. Work that is committed shows only in the commits; look into one with commit. Diffs are cut off after 8000 characters: then take one file. Fails where there is no git repository.", inputSchema: obj({ thread: THREAD, diff: bool('Show the changed lines.'), file: str('Only this file, with its lines.'), commit: str('What this commit did (its hash).') }, ['thread']) },
  { name: 'send_message', description: 'Give a thread its next task or an answer. If the agent is working, the message waits until its turn is over. Vicar tells you when it is done. A thread at rest with a long conversation (over 20,000 tokens) whose prompt cache is cold does not get it: the result then says NOT sent.', inputSchema: obj(send, ['thread', 'prompt']) },
  { name: 'start_thread', description: 'Start an agent in a new thread with a first task. It works in the background; Vicar tells you when it is done. It knows nothing of other threads or of what the user said to you, only its prompt and the project. The result has the id of the thread.', inputSchema: obj(start, ['folder', 'prompt']) },
  { name: 'answer_thread', description: 'Answer what a thread waits for, as the user decided.', inputSchema: obj({ thread: THREAD, ask: str('Id of the question, from the snapshot or read_thread.'), decision: str('For an approval.', { enum: ['allow', 'always', 'deny'] }), message: str('With deny: what it should do instead.'), answers: { type: 'array', description: "For questions, one entry per question in order: the option's number, several numbers in an array, or the user's own words.", items: {} } }, ['thread', 'ask']) },
  { name: 'implement_plan', description: 'Have the plan a thread proposed carried out, once the user agreed.', inputSchema: obj({ thread: THREAD, new_thread: bool('In a new thread that starts with nothing but the plan.') }, ['thread']) },
  { name: 'wait_for_thread', description: 'Wait until an agent is done (at most 300 s), and see its last entries. Only when the user wants to wait: Vicar tells you by itself when an agent is done.', inputSchema: obj({ thread: THREAD, seconds: int('Default 60.') }, ['thread']) },
  { name: 'interrupt_thread', description: 'Stop the running turn of an agent. What it did so far stays, and the thread can go on with a new message. Asks the user first, but not while Ultra is on in a turn the user started, or for an agent of the job an event is about: there it stops at once.', inputSchema: obj({ thread: THREAD }, ['thread']) },
  { name: 'settle_thread', description: 'Put a finished thread aside, or bring it back. It can still be read and continued.', inputSchema: obj({ thread: THREAD, settled: bool('false brings it back.') }, ['thread']) },
  { name: 'delete_thread', description: 'Delete a thread with its conversation, for good (asks the user first, but not while Ultra is on and the thread is finished, its last answer asks nothing, and everything it changed is committed and merged). Its own copy of the project goes too, unless work in it would be lost. To only put a thread aside, use settle_thread.', inputSchema: obj({ thread: THREAD }, ['thread']) },
  { name: 'check_threads', description: "Which sessions still need something: looks at every thread, also idle and settled ones, and at git in its folder, and sorts them into finished, needing something, kept (with the reason, such as work that is not committed or merged) and at work. With the end of each one's last answer: those are the agent's words, not the user's. Changes nothing.", inputSchema: obj({ machine: str('Only this machine.') }) },
  { name: 'delete_finished', description: 'Delete several finished threads at once, for good, in a turn the user started (asks the user once, but not while Ultra is on). Vicar looks at each again and leaves, with the reason, every one that is not finished or whose folder has anything not committed and merged.', inputSchema: obj({ threads: { type: 'array', items: { type: 'string' }, description: 'Ids of those check_threads calls finished.' }, elsewhere: { type: 'array', items: obj({ thread: THREAD, why: str('What shows it: which thread, job or commit did the work, or where the question was answered. The user sees it.') }, ['thread', 'why']), description: 'Stopped ones, or ones that end with a question, of which you made sure that nothing is left to do.' } }) },
  { name: 'rename_thread', description: 'Give a thread a short title.', inputSchema: obj({ thread: THREAD, title: str('One to four words.') }, ['thread', 'title']) },
  { name: 'run_command', description: 'Run a shell command on a machine and return the end of what it prints, errors included (asks the user first; at most two minutes, 6000 characters). While Ultra is on, plain git add, commit, merge and push in a known project run without a question when the user asked for them.', inputSchema: obj({ folder: str('Full path, or starting with ~.'), command: str('The command.'), machine: str('Machine id or name.') }, ['folder', 'command']) },
  { name: 'ask_user', description: 'Ask the user the one thing you must know before you can give out a task, or, with job, something about a job of Ultra that only they can decide. The question takes the place of your answer and ends your turn; what they say comes as the next message.', inputSchema: obj({ question: str('One short question, at most 300 characters.'), why: str('What depends on the answer, at most 200 characters.'), options: { type: 'array', items: { type: 'string' }, maxItems: 4, description: 'Two to four likely answers, the one you recommend first, each at most 80 characters; or none.' }, job: str('In an event about a job of Ultra: its id. The question then waits for as long as it takes.') }, ['question', 'why']) },
  { name: 'card', description: 'The short written result of a finished task, for the overview: one to three points of at most twelve words, the outcome first, the words that matter in **bold**.', inputSchema: obj({ task: str('The task id from the event.'), points: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 } }, ['task', 'points']) },
  {
    name: 'automate',
    description: 'Do something later or once something happens. All conditions given must hold. Without `run` and `cancel` it lists what is planned.',
    inputSchema: obj({
      at: str("The user's local time: 22:00, \"tomorrow 08:00\", \"fri 08:00\", \"2027-03-01 08:00\"."),
      in: str('After a while: 30m, 2h, 3d.'),
      every: str('Repeat: day, weekdays, mon,thu (with at), or 6h.'),
      online: str('Once this machine is connected.'),
      offline: str('Once this machine is gone.'),
      reach: str('Once this answers: host:port or a web address.'),
      done: str('Once the agent of this thread has finished.'),
      after: str('Once the agent of this earlier plan (its id) has finished: for chains.'),
      until: str('Give up then. Default 14 days for conditions.'),
      run: {
        type: 'object',
        description: 'What to do then. wake gives you a turn to look and decide; prefer the others, which run without you.',
        properties: {
          do: { type: 'string', enum: ['start_thread', 'send_message', 'say', 'wake', 'run_command', 'interrupt_thread'] },
          text: str('For say: the reminder. Only its first line is spoken. For wake: what to look at then.'),
          args: { type: 'object', description: 'For the others: the input of that tool.' },
        },
        required: ['do'],
      },
      cancel: str('Take the plan with this id off.'),
    }),
  },
  { name: 'remember', description: 'Save what lasts: a preference, a rule, a fact (what a word means, how the setup is), a note, or a playbook (title, when, steps). In a turn an event started it is only proposed, and counts once the user approves it.', inputSchema: obj({ kind: { type: 'string', enum: ['preference', 'rule', 'fact', 'note', 'playbook'] }, text: str(`Not for a playbook. At most ${LIMITS.core} characters, a note ${LIMITS.note}.`), title: str(`What it is about and when it matters, with the names in it; later only this is shown. At most ${LIMITS.title} characters.`), when: str(`Playbook: when it fits, at most ${LIMITS.playbookWhen} characters.`), steps: str(`Playbook: its steps, at most ${LIMITS.playbookSteps} characters.`), full: bool('true: always show the whole text, for what forbids, limits or protects something. false: the title is enough. In doubt true; left out counts as not judged and is shown whole.') }, ['kind']) },
  { name: 'recall', description: 'Search memory, notes and earlier conversations. The exact title of a note opens it, "Title#Heading" one section; ids (m_…) from <vicar-memory> open those entries in full, several at once, a playbook with its steps.', inputSchema: obj({ query: str('Words, a title, or one or more ids.'), from: int('Go on at this character of a long note.') }, ['query']) },
  { name: 'forget', description: 'Archive a memory item that is wrong, or move a note to the trash folder by its exact title. Only in a turn the user started.', inputSchema: obj({ query: str('Words, id or title.') }, ['query']) },
  { name: 'write_note', description: 'Write a Markdown note, or add to the one with that title. Link others with [[Title]]. replace works only in a turn the user started.', inputSchema: obj({ title: str('A title one would search for.'), text: str('Markdown.'), replace: bool('Rewrite it instead of adding.') }, ['title', 'text']) },
  { name: 'usage_limits', description: "Usage limits of the agents' accounts (5-hour, weekly), per machine: how much is used and when each resets. All that are known, also those too low for the snapshot.", inputSchema: obj({ refresh: bool('Ask the agents now instead of the last known values.') }) },
  { name: 'list_tasks', description: 'Tasks you gave to agents and how they ended: the last 20. With find or days it searches all there ever were, with their answers, and gives the 20 newest that fit.', inputSchema: obj({ find: str('Words in the task, its answer, title or folder.'), days: int('Only the last days.') }) },
  {
    name: 'job',
    description: 'Only while Ultra is on: a job that Vicar carries through to a checked result. With goal, criteria and items it starts one; with id and more it changes that one; with id alone it shows it; without anything it lists them.',
    inputSchema: obj({
      id: str('An existing job.'),
      title: str('One to four words.'),
      goal: str('What the user wants, complete, in their sense.'),
      criteria: { type: 'array', items: { type: 'string' }, description: 'How one can tell that the whole is done: each one something a reviewer can check and prove.' },
      assumptions: { type: 'array', items: { type: 'string' }, description: 'What you assumed because the user did not say. They see it with the result.' },
      folder: str('Project folder: a full path or one starting with ~.'),
      machine: str('Machine id or name. Needed when several are connected.'),
      items: {
        type: 'array',
        description: 'The pieces of work, each small enough for one agent in one go. They run side by side, each in its own copy of the project, unless after says otherwise.',
        items: obj({ title: str('One to four words.'), prompt: str('The task for the agent, self-contained.'), criteria: { type: 'array', items: { type: 'string' }, description: 'What this piece has to fulfil.' }, agent: str('Only when the user named one.', { enum: AGENTS }), after: str('Title or id of the item it builds on: it goes on in the same copy. Use it when two would change the same files.') }, ['title', 'prompt', 'criteria']),
      },
      merge: bool('Checked work is merged without it. true: the user said in this very message to merge it. false: they want to decide about the merge themselves.'),
      push: bool('What is merged is pushed without it. false: the user does not want it pushed.'),
      deploy: bool('What is merged and pushed is deployed without it, the way the project has. false: the user, their rules or the project say not to. true: the user said in this very message to deploy it after all.'),
      need: str('Id of an open decision the user just made, or one where the snapshot says that you may choose to try again.'),
      answer: str('What they decided: the option in its words, or their own.'),
      defects: str('With id, for parts Vicar stopped with open defects, only when the user says so in this very message: again lets a fresh agent go on, accept takes them as they are.', { enum: ['again', 'accept'] }),
      stop: bool('The user wants this job to end.'),
    }),
  },
  { name: 'verify_job', description: 'Only while Ultra is on: have Vicar check the finished items of a job once more.', inputSchema: obj({ job: str('Its id.') }, ['job']) },
  { name: 'finish_job', description: 'Only while Ultra is on: end a job whose items are all checked: Vicar merges, pushes and deploys it, or asks the user where something speaks against it. Vicar refuses while anything is unchecked.', inputSchema: obj({ job: str('Its id.'), summary: str('For the user: the outcome as a short first line to be spoken, an empty line, then what changed and what is open. Nothing about a merge, a push or a deployment.'), deploy: str('The exact command this project is deployed with, only when its rules, the user or your memory name it. Vicar finds the way in the project itself; where it finds none, it offers yours to the user. Never make one up.'), health: str('Likewise: the address or command that shows that the service runs.') }, ['job', 'summary']) },
];

/** What an automation may run without you, besides `say` and `wake`. */
export const PLANNABLE = ['start_thread', 'send_message', 'run_command', 'interrupt_thread'];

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
