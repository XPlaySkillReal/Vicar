// Pushing without your click, for Ultra (orchestrator/supervisor.js). It is the
// same plain `git push` of one commit by its name as yours (publish.js), never
// by force. What goes along with it is looked at first: whether every commit
// was checked, whether something private is in one (leaks.js), and whether the
// push would set off a deployment. What to do then is not decided here.

import crypto from 'node:crypto';
import { GIT, MARK, askGit, inGit, lookOnly } from './changes.js';
import { hidden, isPrivate } from './publish.js';
import { scanOutgoing } from './leaks.js';
import { shQuote } from '../shell.js';
import { tr } from '../../web/js/i18n.js';

const HASH = /^[0-9a-f]{40,64}$/;
/** Files whose service puts every push online. */
const HOSTED = ['netlify.toml', 'vercel.json', 'render.yaml', 'amplify.yml'];
const PIPELINES = ['.github/workflows', '.gitlab-ci.yml', '.forgejo/workflows', '.gitea/workflows', '.circleci/config.yml', 'bitbucket-pipelines.yml', '.woodpecker.yml', 'Jenkinsfile', 'azure-pipelines.yml'];
const DEPLOYS = /deploy|\bpublish\b|gh-pages|wrangler|gh release|action-gh-release|docker push|push:\s*true|\bkubectl\b|\bhelm\b|terraform apply|flyctl|\bvercel\b|netlify|firebase|\brsync\b|\bscp\b|^\s*pages:/im;

/** Whether this pipeline puts something online when `branch` is pushed. In doubt, yes. */
export function deploysOnPush(file, text, branch) {
  const t = text.split('\n').filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s+#.*$/, '')).join('\n');
  if (!DEPLOYS.test(t)) return false;
  if (!/workflows\//.test(file)) return true;
  // "on:" of a workflow, up to the next key at the start of a line.
  const on = /^["']?on["']?\s*:(.*(?:\n(?:[ \t].*|-.*)?)*)/m.exec(t)?.[1];
  if (on === undefined) return true;
  if (!/\bpush\b/.test(on)) return false;
  const push = /^([ \t]+)push\s*:[ \t]*(.*(?:\n(?:\1[ \t]+.*|[ \t]*))*)/m.exec(on)?.[2] ?? '';
  const listed = /branches\s*:\s*(\[[^\]]*\]|(?:\s*\n\s*-.*)+)/.exec(push)?.[1];
  if (!listed) return !/\btags\s*:/.test(push) || /branches/.test(push);
  const names = listed.replace(/[[\]]/g, '').split(/,|\n\s*-/).map((n) => n.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  return names.some((n) => n === branch || /[*?!+]/.test(n));
}

/** Where a push of `branch` goes: { remote, key } (`key` changes with the address, which can hold a password), or null without a remote. */
export async function pushTarget(machine, dir, branch = '') {
  const [remote, url] = (
    await askGit(
      machine,
      dir,
      [
        ...lookOnly(dir),
        `b=${shQuote(branch)}; [ -n "$b" ] || b=$(${GIT} symbolic-ref --short -q HEAD)`,
        `rem=$(${GIT} config "branch.$b.pushRemote" || ${GIT} config remote.pushDefault || ${GIT} config "branch.$b.remote")`,
        `${GIT} remote | grep -qxF -e "$rem" || rem=$(${GIT} remote | grep -x origin || ${GIT} remote | head -n 1)`,
        `printf '%s\\036' "$rem"; [ -z "$rem" ] || ${GIT} remote get-url --push --all "$rem"`,
        'exit 0',
      ].join('\n'),
    )
  ).split(MARK);
  if (!remote) return null;
  return { remote, url: url.trim(), key: crypto.createHash('sha256').update(`${remote}\n${url.trim()}`).digest('hex').slice(0, 24) };
}

/**
 * What a push of `head` to `branch` would be. Gives { state: 'none' } without a
 * remote, 'pushed' when it is there already, also under later commits (with
 * `there`, the newest, and `deploys`), 'behind' (with `there`) when the server
 * has commits that are not in it, else 'ready' with
 *   unchecked  commits that are in none of the `checked` merges: [{ commit, head }]
 *   findings   something private; unread: what could not be looked into
 *   deploys    what a push would set off
 * `fresh`: the server was asked just now, so "not there" is certain.
 * @param {boolean} [o.only]  before a merge: only look for private data, and later commits on the server count as 'behind'
 */
export async function preparePush(machine, dir, { head = null, branch = '', checked = [], only = false } = {}) {
  const to = await pushTarget(machine, dir, branch);
  if (!to) return { state: 'none' };
  const rem = shQuote(to.remote);
  // Not reachable now: the push itself will say so.
  const fresh = await inGit(machine, dir, `export SSH_ASKPASS_REQUIRE=never; git fetch -q --no-tags --no-recurse-submodules -- ${rem}`, 60_000).then(() => true, () => false);
  const merges = checked.filter((c) => HASH.test(c.commit) && HASH.test(c.head));
  const out = await askGit(
    machine,
    dir,
    [
      ...lookOnly(dir),
      `b=${shQuote(branch)}; [ -n "$b" ] || b=$(${GIT} symbolic-ref --short -q HEAD)`,
      `h=${head && HASH.test(head) ? head : `$(${GIT} rev-parse -q --verify HEAD)`}`,
      `there=$(${GIT} rev-parse -q --verify "refs/remotes/"${rem}"/$b")`,
      'printf \'%s\\036%s\\036%s\\036\' "$b" "$h" "$there"',
      '[ -n "$b" ] && [ -n "$h" ] || exit 0',
      `[ -z "$there" ] || ${GIT} merge-base --is-ancestor "$there" "$h" || { ${GIT} merge-base --is-ancestor "$h" "$there" && printf contained || printf behind; }`,
      "printf '\\036'",
      `${GIT} log --format='%H %s' "$h" --not --remotes=${rem} -- || exit 7`,
      "printf '\\036'",
      // Only a merge as Vicar makes it: what its first parent has not is what was checked.
      // Merged by hand without such a merge (`since`: where its copy began), only the commits on its own line count.
      ...merges.map((c) => c.commit === c.head ? (HASH.test(c.since) ? `${GIT} rev-list --first-parent ${c.since}..${c.head}` : ':') : `[ "$(${GIT} rev-parse -q --verify ${c.commit}^2)" != ${c.head} ] || ${GIT} rev-list ${c.commit}^1..${c.commit}`),
      "printf '\\036'",
      `l=$(${GIT} ls-tree -r --name-only "$h" -- ${[...HOSTED, ...PIPELINES].map(shQuote).join(' ')}) || exit 7`,
      // One that cannot be read whole counts as one that deploys ("!").
      `printf '%s\\n' "$l" | while IFS= read -r f; do [ -n "$f" ] || continue; printf '%s\\037' "$f"; n=$(${GIT} cat-file -s "$h:$f" 2>/dev/null); if [ "\${n:-60001}" -le 60000 ]; then ${GIT} show "$h:$f" || printf '\\037!'; else printf '\\037!'; fi; printf '\\035'; done`,
      'exit 0',
    ].join('\n'),
    60_000,
  );
  const [name, commit, there, behind, commits = '', known = '', ...rest] = out.split(MARK);
  if (!name || !commit) throw new Error(tr('No branch is checked out there.'));
  const base = { fresh, remote: to.remote, key: to.key, branch: name, head: commit };
  const deploys = [];
  if (/heroku|dokku|piku|clever-cloud|azurewebsites|gigalixir/i.test(`${to.remote} ${to.url}`)) deploys.push(to.remote);
  for (const f of rest.join(MARK).split('\x1d').filter((x) => x.includes('\x1f'))) {
    const [file, text] = [f.slice(0, f.indexOf('\x1f')), f.slice(f.indexOf('\x1f') + 1)];
    if (HOSTED.includes(file) || text.endsWith('\x1f!') || deploysOnPush(file, text, name)) deploys.push(file);
  }
  if (there === commit || (behind === 'contained' && !only)) return { ...base, state: 'pushed', there, deploys };
  if (behind) return { ...base, state: 'behind', there };
  const open = !(await isPrivate(machine, to.url));
  const { findings, unread } = await scanOutgoing(machine, dir, { head: commit, remote: to.remote, ref: there ? `refs/remotes/${to.remote}/${name}` : null, open });
  const result = { ...base, state: 'ready', open, findings, unread, unchecked: [], deploys: only ? [] : deploys };
  if (only) return result;
  const fine = new Set(known.split('\n'));
  result.unchecked = commits.split('\n').filter(Boolean).filter((l) => !fine.has(l.split(' ', 1)[0])).map((l) => `${l.slice(0, 8)} ${l.slice(l.indexOf(' ') + 1)}`);
  return result;
}

/** Push exactly what was looked at, where it was looked at. */
export async function pushPrepared(machine, dir, { remote, key, branch, head }) {
  if ((await pushTarget(machine, dir, branch))?.key !== key) throw new Error(tr('Where this project is pushed to has changed meanwhile.'));
  const [r, b] = [remote, branch].map(shQuote);
  try {
    await inGit(machine, dir, `export SSH_ASKPASS_REQUIRE=never; git push --no-follow-tags -- ${r} ${head}:refs/heads/${b} && { git rev-parse -q --verify ${b}@{upstream} >/dev/null 2>&1 || git branch -q --set-upstream-to=${r}/${b} ${b} || true; }`, 300_000);
  } catch (err) {
    throw new Error(hidden(err.message));
  }
}
