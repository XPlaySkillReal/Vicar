#!/bin/bash
# Starts an agent (or a shell) that runs here, on Vicar's machine, but works on
# another one: enter.sh <remote's folder in data/remote> <folder over there> [command ...]
#
# The shell sees a file system of its own (user and mount namespace, no root
# needed): this machine's programs and home folder, so the agent and its
# sign-in are there, and otherwise nothing but the project folder's path, empty
# and read-only. Vicar's data, the SSH key and other well-known credentials in
# the home folder are hidden, Vicar's code is read-only: the agent reads files
# of the other machine, and one of them might talk it into something. Commands go to the other machine through shell.sh, which
# stands in for bash; files through files.js. An agent's own file tools find
# nothing here to read or change by mistake.
#
# Everything that fails ends the shell: an agent must never start outside.
set -euo pipefail
PATH=$PATH:/usr/sbin:/sbin # pivot_root
self=$(readlink -f "$0")
fail() { echo "vicar: $*" >&2; sleep 3; exit 1; }

if [ "${1:-}" != --inside ]; then
  [ $# -ge 2 ] || fail "usage: enter.sh <remote folder> <folder> [command ...]"
  export VICAR_UID=$(id -u) VICAR_GID=$(id -g)
  # The SSH key stays with an ssh-agent, which ends with this shell. The agent
  # can sign in over there, but cannot read or copy the key.
  VICAR_AGENT=$(mktemp -d /tmp/vicar-agent.XXXXXX) || fail "cannot write to /tmp"
  export VICAR_AGENT
  exec unshare --user --map-root-user --mount --propagation private -- ssh-agent -a "$VICAR_AGENT/s" "$BASH" "$self" --inside "$@"
fi
trap 'rm -rf "$VICAR_AGENT"' EXIT

conf=$2 cwd=$3 code=${self%/*}
name=${conf##*/}
[ -r "$conf/ssh_config" ] || fail "there is no remote $name"
# The path came from the other machine and decides what is mounted and written
# where here, so only a plain one will do: remotes.js checks the same.
no="an agent cannot be started in ${cwd@Q}, pick another folder (it can still work on files there)"
case "$cwd" in /?*) ;; *) fail "$no" ;; esac
case "$cwd/" in *//* | */./* | */../* | *[[:cntrl:]]*) fail "$no" ;; esac
home=$(readlink -f "$HOME")
[ -n "$home" ] && [ "$home" != / ] || fail "there is no home folder"
case "$cwd/" in
  /usr/* | /etc/* | /bin/* | /sbin/* | /lib*/* | /proc/* | /sys/* | /dev/* | /run/* | /tmp/* | /.old/* | "${HOME%/}"/* | "$home"/*) fail "$no" ;;
esac
node=$(command -v node) || fail "node is not on the PATH"
bash=$(readlink -f "$(command -v bash)")

# --- the file system ---------------------------------------------------------
root=$conf/root
mkdir -p "$root"
mount -t tmpfs -o mode=755,size=64m vicar "$root"
for d in /*; do
  case "$d" in
    /usr | /etc | /proc | /sys | /dev | /bin | /sbin | /lib*)
      if [ -L "$d" ]; then cp -P "$d" "$root$d"; elif [ -d "$d" ]; then mkdir "$root$d" && mount --rbind "$d" "$root$d"; fi ;;
  esac
done
mkdir -p "$root/tmp" "$root/run/vicar"/{bin,real,code,conf,ctl,in} "$root/.old"
mount -t tmpfs -o mode=1777,size=1g vicar "$root/tmp"
mkdir -p "$root$HOME"
mount --bind "$HOME" "$root$HOME"
# Mount options that came from outside cannot be dropped in here, only added to.
readonly_bind() {
  mount --bind "$1" "$2"
  local keep
  keep=$(findmnt -n -o VFS-OPTIONS -M "$2" | tr , '\n' | grep -xE 'nosuid|nodev|noexec|noatime|nodiratime|relatime' | paste -sd, || true)
  mount -o "remount,bind,ro${keep:+,$keep}" "$2"
}
# Where a path is in the new home folder, if it is in there at all.
in_home() {
  local real
  real=$(readlink -f "$1") || return 1
  case "$real" in "$home"/*) [ -e "$real" ] && printf '%s' "$root$HOME/${real#"$home"/}" ;; *) return 1 ;; esac
}
if at=$(in_home "${code%/src/remote}"); then readonly_bind "${code%/src/remote}" "$at"; fi
for p in "${conf%/remote/*}" "$HOME"/{.ssh,.gnupg,.aws,.azure,.kube,.docker,.cache/vicar,.config/{gh,gcloud,rclone,op},.password-store,.netrc,.git-credentials,.pgpass}; do
  at=$(in_home "$p") || continue
  if [ -d "$at" ]; then mount -t tmpfs -o ro,mode=755,size=4k vicar "$at"; else mount --bind /dev/null "$at"; fi
done
if [ -d /run/systemd/resolve ]; then mkdir -p "$root/run/systemd/resolve" && mount --bind /run/systemd/resolve "$root/run/systemd/resolve"; fi
r=$root/run/vicar
cp "$conf"/{ssh_config,known_hosts,key.pub} "$r/conf"
readonly_bind "$code" "$r/code"
mount -t tmpfs -o mode=700,size=1m vicar "$r/ctl"
ssh-add -q "$conf/key" 2> /dev/null < /dev/null || fail "cannot use the SSH key of $name"
touch "$r/ctl/agent"
mount --bind "$VICAR_AGENT/s" "$r/ctl/agent"
rm -rf "$VICAR_AGENT"
export SSH_AUTH_SOCK=/run/vicar/ctl/agent
touch "$r/real/bash"
mount --bind "$bash" "$r/real/bash"
install -m 755 "$code/shell.sh" "$r/bin/bash"
printf '%s\n' "$cwd" > "$r/cwd"
sed "s|@NAME@|$name|g; s|@CWD@|${cwd//[|&\\]/\\&}|g" "$code/prompt.txt" > "$r/prompt.txt"
"$node" -e 'console.log(JSON.stringify({ mcpServers: { remote: { command: process.argv[1], args: ["/run/vicar/code/files.js"], alwaysLoad: true } } }))' "$node" > "$r/mcp.json"
cat > "$r/rc" <<RC
PS1='[$name] \w (runs on Vicar) \$ '
echo "vicar-remote-ready"
RC
# Agents that call bash by its path get the stand-in too.
mount --bind "$r/bin/bash" "$root$bash"
cd "$root"
pivot_root . .old
cd /
hash -r # programs found earlier may have been in a folder that is not here
umount -l /.old
rmdir /.old

# --- the other machine --------------------------------------------------------
. /run/vicar/code/ssh.sh
ssh_master
# The project's instructions, for agents that read them at the start. Text
# only: settings, hooks and skills of a project could run commands here.
names='CLAUDE.md CLAUDE.local.md AGENTS.md .claude/CLAUDE.md .claude/rules'
script='cd "$1" || exit 3; d=$PWD; names=$2; set --
while :; do
  for f in $names; do if [ -e "${d%/}/$f" ]; then set -- "$@" ".${d%/}/$f"; fi; done
  [ "$d" = / ] && break
  d=$(dirname "$d")
done
[ $# -eq 0 ] || tar -chf - -C / -- "$@"'
ssh "${SSH[@]}" remote "sh -c $(sq "$script") sh $(sq "$cwd") $(sq "$names")" < /dev/null > /run/vicar/in.tar || fail "cannot open $cwd on $name"
if [ -s /run/vicar/in.tar ]; then tar --no-same-owner -xf /run/vicar/in.tar -C /run/vicar/in || true; fi
find /run/vicar/in ! -type f ! -type d -delete
mkdir -p "$cwd"
# What the agent keeps about this project ("don't ask again") lasts.
state=$HOME/.local/state/vicar/remote/$name/${cwd//\//-}
mkdir -p "$state" "$cwd/.claude"
rm -rf "$state/rules" "$state/CLAUDE.md"
mount --bind "$state" "$cwd/.claude"
d=$cwd
while :; do
  # Only into this file system's own folders, never into one of the real ones.
  [ "$(stat -c %d "$d")" = "$(stat -c %d /)" ] || fail "$no"
  for f in $names; do
    if [ -e "/run/vicar/in${d%/}/$f" ]; then mkdir -p "$(dirname "${d%/}/$f")" && cp -r "/run/vicar/in${d%/}/$f" "${d%/}/$f"; fi
  done
  [ "$d" = / ] && break
  d=$(dirname "$d")
done
cd "$cwd"
rm -rf /run/vicar/in /run/vicar/in.tar
# Codex reads this file instead of AGENTS.md in the same folder.
{ cat /run/vicar/prompt.txt; if [ -f AGENTS.md ]; then echo; cat AGENTS.md; fi; } > AGENTS.override.md
mount -o remount,bind,ro /

export SHELL=/run/vicar/bin/bash
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:$PATH"
if [ $# -gt 3 ]; then
  shift 3
  set -- "$@"
else
  set -- /run/vicar/real/bash --rcfile /run/vicar/rc -i
fi
exec unshare --user --map-user="$VICAR_UID" --map-group="$VICAR_GID" -- "$@"
