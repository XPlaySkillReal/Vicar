// What the orchestrator may do in which kind of turn, in one place. Its agent
// reads what other agents write, so what cannot be undone, or leaves this
// computer, is asked for even when you seem to have said it.
//
//   user    you said something: what you name yourself runs at once
//   event   something you planned for later is due and it has a look: nothing
//           changes without your OK
//   plan    a plan's command, agreed to when it was planned
//
// `null`: runs. 'confirm': Vicar asks you first. { refuse }: does not run, and
// the agent is told why.

const NOT_ASKED = 'Not done: this turn was started by a plan, not by the user. Suggest it to the user, and do it when they say so.';

// You said it yourself, or agreed to it when it was planned.
const yours = (turn) => turn.kind === 'user' || turn.kind === 'plan';

const POLICY = {
  // Full access switches off an agent's own permission questions.
  work: (input, turn) => (input.mode === 'full' || !yours(turn) ? 'confirm' : null),
  // Picking what you just named needs no second question, if you can have seen what is asked.
  answer: (input, turn) => (turn.kind === 'user' && turn.askedBefore?.(input) !== false ? null : 'confirm'),
  // What an agent did so far stays when it is stopped, but a deleted conversation is gone.
  thread: (input, turn) => (input.do === 'delete' || !yours(turn) ? 'confirm' : null),
  // Merged is only here; what is pushed or deployed is out.
  land: (input, turn) => (input.to === 'merge' && turn.kind === 'user' ? null : 'confirm'),
  run_command: (input, turn) => (turn.kind === 'user' && turn.routine?.(input) ? null : 'confirm'),
  // Asked now, since you may be asleep when it runs: what always needs your
  // OK, and unless you just asked for it yourself, any work, whatever repeats
  // and a look at an address (`reach` asks any host this machine can see).
  automate: (input, turn) => {
    const what = input.run?.do;
    if (!what) return null;
    if (POLICY[what]?.(input.run.args ?? {}, { kind: 'plan' })) return 'confirm';
    if (turn.kind === 'user') return null;
    return !['say', 'wake'].includes(what) || input.every !== undefined || input.reach !== undefined ? 'confirm' : null;
  },
  forget: (_input, turn) => (turn.kind === 'user' ? null : { refuse: NOT_ASKED }),
  write_note: (input, turn) => (input.replace && turn.kind !== 'user' ? { refuse: `${NOT_ASKED} Adding to a note, without replace, is fine.` } : null),
};

/**
 * @param {object} turn
 * @param {string} [turn.kind]  none: outside any turn, treated like an event
 * @param {(input: object) => boolean} [turn.askedBefore]  whether an agent had asked this before you spoke
 * @param {(input: object) => boolean} [turn.routine]  whether a command is git's everyday work in a project of yours
 */
export const decide = (tool, input, turn) => POLICY[tool]?.(input, turn) ?? null;
