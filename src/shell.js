// Quoting for POSIX shells, local and over SSH.

export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Wrap a POSIX sh script so it runs the same under bash, zsh or fish login shells. */
export function shWrap(script) {
  return `sh -c ${shQuote(script)}`;
}
