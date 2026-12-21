#!/bin/bash
set -euo pipefail
stage="$1"
source_dir="$2"
uid="$(id -u)"
label="com.local.chat-context-bridge"
root="$HOME/Library/Application Support/ChatContextBridge"
plist="$HOME/Library/LaunchAgents/$label.plist"
test ! -e "$root"
test ! -e "$plist"
umask 077
install -d -m 0700 "$root/app/deploy" "$HOME/Library/LaunchAgents"
install -m 0600 "$stage/agent.env" "$stage/tunnel" "$stage/网站登录.txt" "$root/"
install -m 0600 "$source_dir/"*.mjs "$root/app/"
install -m 0700 "$source_dir/deploy/mac-run.sh" "$root/app/deploy/"
/usr/bin/python3 - "$root" "$plist" "$label" <<'PY'
import pathlib, plistlib, sys
root, plist = map(pathlib.Path, sys.argv[1:3])
config = {
  'Label':sys.argv[3],
  'ProgramArguments':['/bin/bash',str(root/'app/deploy/mac-run.sh'),str(root),str(root/'app')],
  'RunAtLoad':True, 'KeepAlive':True, 'ThrottleInterval':10,
  'StandardOutPath':str(root/'bridge.log'), 'StandardErrorPath':str(root/'bridge.log'),
  'Umask':63
}
plist.write_bytes(plistlib.dumps(config))
PY
launchctl bootstrap "gui/$uid" "$plist"
printf 'Local bridge and SSH tunnel registered.\n'
