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

/**
 * @param {object} turn
 * @param {string} [turn.kind]  none: outside any turn, treated like an event
 * @param {(input: object) => boolean} [turn.askedBefore]
 * @param {(session: string) => boolean} [turn.reports]  whether the event is about that session
 */
export function decide(tool, input, turn) {
  return POLICY[tool]?.(input, turn) ?? null;
}
