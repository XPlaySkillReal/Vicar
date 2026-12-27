// A unified diff taken apart by file, to show it.

/** [{ path, from?, add, del, binary, lines: [{ op: ' ' | '+' | '-' | '@', text, n }] }]; `n`: its number in the new file, for a removed line in the old one */
export function splitDiff(text) {
  const files = [];
  let file = null;
  let left = 0; // lines of the hunk still to come, old and new side
  let right = 0;
  let oldAt = 0; // the numbers of the next line, old and new side
  let newAt = 0;
  for (const line of String(text ?? '').replace(/\n$/, '').split('\n')) {
    if (left > 0 || right > 0) {
      const op = line[0] ?? ' ';
      if (op === '\\') continue; // "\ No newline at end of file"
      if (op !== '+') left--;
      if (op !== '-') right--;
      if (op === '+') file.add++;
      else if (op === '-') file.del++;
      file.lines.push({ op: op === '+' || op === '-' ? op : ' ', text: line.slice(1), n: op === '-' ? oldAt : newAt });
      if (op !== '+') oldAt++;
      if (op !== '-') newAt++;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      file = { path: nameOf(/ "?b\/(.+?)"?$/.exec(line)?.[1] ?? line.slice(11)), add: 0, del: 0, binary: false, lines: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldAt = Number(hunk[1]);
      left = Number(hunk[2] ?? 1);
      newAt = Number(hunk[3]);
      right = Number(hunk[4] ?? 1);
      file.lines.push({ op: '@', text: line });
    } else if (line.startsWith('+++ b/') || line.startsWith('+++ "b/')) file.path = nameOf(line.slice(4).replace(/^"?b\//, '').replace(/"?\t?$/, ''));
    else if (line.startsWith('--- a/') && file.path === '/dev/null') file.path = nameOf(line.slice(6));
    else if (line.startsWith('rename from ')) file.from = nameOf(line.slice(12));
    else if (line.startsWith('Binary files ')) file.binary = true;
  }
  return files;
}

const nameOf = (s) => s.replace(/\\(["\\])/g, '$1');
