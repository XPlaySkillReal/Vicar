// What the orchestrator may do in which kind of turn, in one place. Its agent
// reads what other agents write, so a turn you did not start may be steered by
// text that is not yours.
//
//   user         you said something: what you name yourself runs at once
//   event        an agent finished or asks something: nothing lasting changes
//                without you. It may go on with the agent the event is about;
//                work for any other one, a new agent or a plan needs your OK
//   plan         a plan's command, agreed to when it was planned
//   maintenance  the quiet memory review: it only hands in its result
//
// `null`: runs. 'confirm': Vicar asks you first. { refuse }: does not run, and
// the agent is told why.

const always = () => 'confirm';
const NOT_ASKED = 'Not done: this turn was started by an event, not by the user. Suggest it to the user, and do it when they say so.';

// You said it yourself, or agreed to it when it was planned.
const yours = (turn) => turn.kind === 'user' || turn.kind === 'plan';
// The next step for the agent that just reported is what an event turn is for.
// What it wrote may steer that turn, but only back to itself.
const send = (input, turn) => (yours(turn) || turn.reports?.(input.session) ? null : 'confirm');

const POLICY = {
  // Extra arguments can switch off an agent's own permission questions.
  start_agent: (input, turn) => (input.args?.length || !yours(turn) ? 'confirm' : null),
  send_prompt: send,
  send_later: send,
  // Picking what you just named needs no second question, if you can have seen
  // what is asked. Keys always do.
  answer_session: (input, turn) => (turn.kind === 'user' && (input.option !== undefined || input.pick !== undefined) && turn.askedBefore?.(input) !== false ? null : 'confirm'),
  interrupt_session: always,
  close_session: always,
  run_command: always,
  // Asked now, since you may be asleep when it runs: what always needs your
  // OK, and unless you just asked for it yourself, any work, whatever repeats
  // and a look at an address (`reach` asks any host this machine can see).
  plan: (input, turn) => {
    if (!input.command) return null;
    if (POLICY[input.tool]?.(input.args ?? {}, { kind: 'plan' })) return 'confirm';
    if (turn.kind === 'user') return null;
    const harmless = input.command === 'say' || input.command === 'wake';
    return !harmless || input.every !== undefined || input.reach !== undefined ? 'confirm' : null;
  },
  forget: (_input, turn) => (turn.kind === 'user' ? null : { refuse: NOT_ASKED }),
  write_note: (input, turn) => (input.replace && turn.kind !== 'user' ? { refuse: `${NOT_ASKED} Adding to a note, without --replace, is fine.` } : null),
};

/**
 * @param {object} turn
 * @param {string} [turn.kind]  none: outside any turn, treated like an event
 * @param {(input: object) => boolean} [turn.askedBefore]
 * @param {(session: string) => boolean} [turn.reports]  whether the event is about that session
 */
export function decide(tool, input, turn) {
  if (turn.kind === 'maintenance') return { refuse: 'Not now: this is a maintenance message. Answer it with submit only.' };
  return POLICY[tool]?.(input, turn) ?? null;
}
