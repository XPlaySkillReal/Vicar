// An answer of the orchestrator: a headline in the first line, details below.

/** The first line that has text: what is spoken, and shown outside the orchestrator's tab. */
export function headline(text) {
  return String(text ?? '').trimStart().split('\n', 1)[0].trim();
}
