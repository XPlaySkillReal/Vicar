# Shared by enter.sh and shell.sh: how to reach the other machine from inside.
SSH=(-F /run/vicar/conf/ssh_config -i /run/vicar/conf/key.pub -o IdentityAgent=/run/vicar/ctl/agent -o UserKnownHostsFile=/run/vicar/conf/known_hosts -o ControlPath=/run/vicar/ctl/s)

# One connection for all commands. Its output goes nowhere: whoever waits for
# the end of a command's output must not wait for the connection.
ssh_master() {
  [ -S /run/vicar/ctl/s ] || ssh "${SSH[@]}" -o ControlMaster=yes -o ControlPersist=600 -fN remote < /dev/null > /dev/null 2>&1 || true
}

# One word for any POSIX shell.
sq() {
  local q="'\\''"
  printf "'%s'" "${1//\'/$q}"
}
