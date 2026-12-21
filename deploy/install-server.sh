#!/bin/bash
set -euo pipefail
if [[ $# != 1 ]]; then
  printf 'Usage: sudo bash deploy/install-server.sh /path/to/server-configuration\n' >&2
  exit 2
fi
stage="$(cd "$1" && pwd -P)"
source_dir="$(cd "$(dirname "$0")/.." && pwd -P)"
target=/opt/chat-context-bridge
config=/etc/chat-context-bridge.env
service=/etc/systemd/system/chat-context-bridge.service
umask 077
test ! -e "$target"
test ! -e "$config"
test ! -e "$service"
test -s "$stage/authorized_keys"

# Check required settings and assets before creating the user or starting systemd.
host="$(/usr/bin/node - "$stage/web.env" <<'NODE'
const fs = require('node:fs');
const lines = fs.readFileSync(process.argv[2], 'utf8').split(/\r?\n/);
const get = name => lines.find(line => line.startsWith(name + '='))?.slice(name.length + 1);
const origin = new URL(get('BRIDGE_ORIGIN'));
if (origin.protocol !== 'https:' || origin.origin !== get('BRIDGE_ORIGIN')) {
  throw new Error('BRIDGE_ORIGIN must be a bare HTTPS origin, e.g. https://bridge.example.com');
}
for (const name of ['BRIDGE_WEB_PASSWORD', 'BRIDGE_LINK_KEY']) {
  if (!/^[a-zA-Z0-9_-]{24,128}$/.test(get(name) || '')) throw new Error('Set a random value for ' + name);
}
if (get('BRIDGE_WEB_PASSWORD') === get('BRIDGE_LINK_KEY')) throw new Error('Use different values for the two secrets');
process.stdout.write(origin.host);
NODE
)"
for asset in markdown-it.min.js katex.min.js mermaid.min.js zip.min.js; do
  if [[ ! -s "$source_dir/public/$asset" ]]; then
    printf 'Run npm ci in the project directory before installing.\n' >&2
    exit 1
  fi
done
if getent passwd chatbridge >/dev/null; then echo 'The chatbridge account already exists'; exit 1; fi

useradd --system --user-group --create-home --home-dir /var/lib/chat-context-bridge --shell /usr/sbin/nologin chatbridge
install -d -m 0700 -o chatbridge -g chatbridge /var/lib/chat-context-bridge/.ssh
install -m 0600 -o chatbridge -g chatbridge "$stage/authorized_keys" /var/lib/chat-context-bridge/.ssh/authorized_keys
install -d -m 0755 "$target/app/public"
install -m 0644 "$source_dir/"*.mjs "$target/app/"
install -m 0644 "$source_dir/public/"* "$target/app/public/"
install -m 0600 "$stage/web.env" "$config"
install -m 0644 "$source_dir/deploy/chat-context-bridge.service" "$service"
systemctl daemon-reload
systemctl enable --now chat-context-bridge.service
for attempt in {1..12}; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 -H "Host: $host" http://127.0.0.1:18731/ || true)"
  if [[ "$code" == '401' ]]; then
    printf 'Bridge running on 127.0.0.1:18731. See the README to configure Nginx and OpenSSH.\n'
    exit 0
  fi
  sleep .5
done
printf 'The bridge did not return a login prompt. Check journalctl -u chat-context-bridge.service.\n' >&2
exit 1
