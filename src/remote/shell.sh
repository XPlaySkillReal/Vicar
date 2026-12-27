#!/run/vicar/real/bash
# Stands in for bash where enter.sh set things up: `bash -c <command>` runs on
# the other machine, in the same folder. Script files and interactive shells
# stay here (the agent's own hooks, its pane).
real=/run/vicar/real/bash
remote=
skip=
for a in "$@"; do
  if [ -n "$skip" ]; then skip=; continue; fi
  case "$a" in
    -- | -) break ;;
    --rcfile | --init-file | [-+][oO]) skip=1 ;;
    --*) ;;
    -*c*) remote=1; break ;;
    [-+]*) ;;
    *) break ;;
  esac
done
[ -n "$remote" ] || exec "$real" "$@"

. /run/vicar/code/ssh.sh
ssh_master
start='cd "$1" 2>/dev/null || { echo "vicar: there is no folder $1 on this machine, running in $2" >&2; cd "$2" || exit 1; }
shift 2
login=$1; shift
export CLAUDECODE=1 GIT_EDITOR=true
# A login shell, but what its profile prints (banners) is not the output of the command.
inner="exec bash \"\$@\""
[ -z "$login" ] || inner="{ [ -r /etc/profile ] && . /etc/profile; for f in ~/.bash_profile ~/.bash_login ~/.profile; do if [ -r \$f ]; then . \$f; break; fi; done; } > /dev/null 2>&1 < /dev/null; $inner"
'
if [ -t 0 ] && [ -t 1 ]; then
  tty=-tt
  run=$start'exec bash -c "$inner" bash "$@"'
else
  # Output goes through files, so that a server left running in the background
  # does not hold up the command that started it. Standard input stays open as
  # long as this side lives: once it ends (the agent stopped the command, the
  # connection broke), so does the command.
  tty=-T
  run=$start'exec 3<&0 4>&2
d=$(mktemp -d) || exit 1
: > "$d/o"; : > "$d/e"
setsid bash -c "$inner" bash "$@" < /dev/null 3<&- 4>&- > "$d/o" 2> "$d/e" & p=$!
tail -n +1 -s 0.05 -f --pid=$p "$d/o" 3<&- 2> /dev/null & t=$!
tail -n +1 -s 0.05 -f --pid=$p "$d/e" 3<&- 2> /dev/null >&4 & u=$!
( cat <&3; kill -TERM -- -$p; sleep 2; kill -KILL -- -$p; rm -rf "$d" ) > /dev/null 2>&1 4>&- & w=$!
exec 3<&- 4>&-
wait $p; rc=$?
wait $t $u
kill $w
rm -rf "$d"
exit $rc'
fi
line="bash -c $(sq "$run") bash $(sq "$PWD") $(sq "$(< /run/vicar/cwd)")"
login=
args=()
opts=1
skip=
for a in "$@"; do
  if [ -n "$opts" ] && [ -z "$skip" ]; then
    case "$a" in
      --login) login=1; continue ;;
      [-+][oO] | --rcfile | --init-file) skip=1; args+=("$a"); continue ;;
      -- | -) opts= ;;
      --*) ;;
      -*l*) login=1; a=${a//l/}; [ "$a" != - ] || continue ;;
      [-+]*) ;;
      *) opts= ;;
    esac
  fi
  skip=
  args+=("$a")
done
line+=" $(sq "$login")"
for a in "${args[@]}"; do line+=" $(sq "$a")"; done
if [ "$tty" = -T ]; then exec 0<> <(:); fi # open for as long as ssh lives, never anything to read
exec ssh "${SSH[@]}" "$tty" remote "$line"
