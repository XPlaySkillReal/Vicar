// What the orchestrator may do in which kind of turn, in one place. Its agent
// reads what other agents write, so a turn you did not start may be steered by
// text that is not yours.
//
//   user         you said something: what you name yourself runs at once
//   event        an agent finished or asks something: nothing lasting changes
//                without you. It may go on with the agent the event is about;
//                work for any other one, a new agent or a plan needs your OK
//   plan         a plan's command, agreed to when it was planned
//
// With Ultra on (supervisor.js), an event turn can be about one of its jobs.
// Within that job it may act: write to its agents, answer them, have their
// plans carried out. Everything else asks you as before, only that the
// question waits for you instead of running out. In a turn of yours it also
// does git's everyday work without asking (`turn.routine`), and stops an agent.
// In an event turn it may follow through in a project you gave it work in
// (`turn.follows`, scope.js), and choose "Try again" for a job. Whichever turn
// it is, a session that is finished, with nothing in it that would be lost, is
// deleted without asking (`turn.disposable`, tidy.js); of several at once
// (delete_finished) only those go for which that holds.
//
// `null`: runs. 'confirm': Vicar asks you first. { refuse }: does not run, and
// the agent is told why.

const always = () => 'confirm';
const NOT_ASKED = 'Not done: this turn was started by an event, not by the user. Suggest it to the user, and do it when they say so.';

// You said it yourself, or agreed to it when it was planned.
const yours = (turn) => turn.kind === 'user' || turn.kind === 'plan';
// The next step for the agent that just reported is what an event turn is for.
// What it wrote may steer that turn, but only back to itself.
const send = (input, turn) => (yours(turn) || turn.reports?.(input.thread) ? null : 'confirm');

const POLICY = {
  // Full access switches off an agent's own permission questions.
  start_thread: (input, turn) => (input.mode === 'full' || !yours(turn) ? 'confirm' : null),
  send_message: send,
  implement_plan: send,
  // Picking what you just named needs no second question, if you can have seen
  // what is asked.
  answer_thread: (input, turn) => (turn.kind === 'user' && turn.askedBefore?.(input) !== false ? null : 'confirm'),
  interrupt_thread: always,
  delete_thread: always,
  // tidy.js looks at each one, and leaves those that are not finished or have something to lose.
  delete_finished: (_input, turn) => (!yours(turn) ? { refuse: NOT_ASKED } : turn.ultra ? null : 'confirm'),
  run_command: always,
  settle_thread: (_input, turn) => (yours(turn) ? null : 'confirm'),
  // Asked now, since you may be asleep when it runs: what always needs your
  // OK, and unless you just asked for it yourself, any work, whatever repeats
  // and a look at an address (`reach` asks any host this machine can see).
  automate: (input, turn) => {
    const what = input.run?.do;
    if (!what) return null;
    if (POLICY[what]?.(input.run.args ?? {}, { kind: 'plan' })) return 'confirm';
    if (turn.kind === 'user') return null;
    const harmless = what === 'say' || what === 'wake';
    return !harmless || input.every !== undefined || input.reach !== undefined ? 'confirm' : null;
  },
  forget: (_input, turn) => (turn.kind === 'user' ? null : { refuse: NOT_ASKED }),
  write_note: (input, turn) => (input.replace && turn.kind !== 'user' ? { refuse: `${NOT_ASKED} Adding to a note, without replace, is fine.` } : null),
};

const ULTRA = new Set(['job', 'verify_job', 'finish_job']);
const mine = (input, job) => job.mine(input.thread);
const IN_JOB = { send_message: mine, implement_plan: mine, interrupt_thread: mine, settle_thread: mine, answer_thread: (input, job) => job.mayAnswer(input) };

/** What may follow from work you asked for, without asking you again. */
const FOLLOWS = new Set(['send_message', 'start_thread', 'settle_thread', 'automate']);

/**
 * @param {object} turn
 * @param {string} [turn.kind]  none: outside any turn, treated like an event
 * @param {(input: object) => boolean} [turn.askedBefore]
 * @param {boolean} [turn.ultra]  whether Ultra is on
 * @param {(input: object) => boolean} [turn.routine]  whether a command is everyday work in a project of yours
 * @param {{ id: string, mine: Function, mayAnswer: Function }} [turn.job]  the job of Ultra this event turn is about
 * @param {boolean} [turn.follows]  whether this very call only follows through on what you asked for
 * @param {boolean} [turn.disposable]  whether the thread to delete is finished and nothing is lost with it
 * @param {(input: object) => boolean} [turn.mayRetry]  whether the answer to a decision about a job is only to try again
 * @param {(job: string) => boolean} [turn.reachesJob]  whether something planned by you, or in a turn about that job, may go on with it
 * @param {(session: string) => boolean} [turn.reports]  whether the event is about that session
 */
export function decide(tool, input, turn) {
  if (ULTRA.has(tool)) {
    if (!turn.ultra) return { refuse: 'Not done: Ultra is off. Only the user can switch it on.' };
    if (yours(turn)) return null;
    if (tool === 'job' && input.need !== undefined) return turn.mayRetry?.(input) ? null : { refuse: 'Not done: that is for the user to decide, in a message of theirs. In a turn like this you can only choose to try again, where the snapshot says so.' };
    const id = input[tool === 'job' ? 'id' : 'job'];
    // New work for it is judged like any other task given without you.
    if (!turn.job && id && turn.reachesJob?.(id)) return tool === 'job' && (input.items || input.assumptions) && !turn.follows ? 'confirm' : null;
    return turn.job && id === turn.job.id ? null : { refuse: turn.job ? `Not done: this turn is about job ${turn.job.id} only.` : NOT_ASKED };
  }
  if (turn.ultra && turn.kind === 'user' && (tool === 'interrupt_thread' || (tool === 'run_command' && turn.routine?.(input)))) return null;
  if (turn.job && IN_JOB[tool]?.(input, turn.job)) return null;
  if (turn.ultra && turn.disposable && tool === 'delete_thread') return null;
  if (turn.ultra && turn.follows && turn.kind === 'event' && FOLLOWS.has(tool)) return null;
  return POLICY[tool]?.(input, turn) ?? null;
}
