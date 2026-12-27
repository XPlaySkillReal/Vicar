// Quoting for POSIX shells, local and over SSH.

export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** A folder for `cd`; a leading "~" is left to that shell to resolve. */
export function shFolder(dir) {
  return /^~(?=\/|$)/.test(dir) ? `"$HOME"${shQuote(dir.slice(1))}` : shQuote(dir);
}

/** Wrap a POSIX sh script so it runs the same under bash, zsh or fish login shells. */
export function shWrap(script) {
  return `sh -c ${shQuote(script)}`;
}
