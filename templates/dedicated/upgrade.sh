#!/bin/sh
# In-place v5/v6/v7 -> v8. Keep the instance, credentials, DNS and TLS material.
set -eu
test "$(id -u)" = 0
grep -Fxq "DEDICATED_INSTANCE=$1" /etc/pereval/dedicated.env
grep -Fxq "PRO_DNS_IP=$2" /etc/pereval/dedicated.env
app=/opt/pereval-dedicated
state=/var/lib/pereval-dedicated/current
sync=pereval-dedicated-sync
check_services() {
    for service in "$sync" pereval-dedicated-nginx pereval-dedicated-dns dnsmasq; do
        systemctl is-active --quiet "$service" || return 1
    done
}
check_services
grep -Eq '^SOFTWARE = "dedicated-(5|6|7|8)"$' "$app/dedicated_config.py"
grep -Fxq 'SOFTWARE = "dedicated-8"' dedicated_config.py
# Test both the current route and the temporary diagnostic route before switching.
export CP_ORIGIN="$(sed -n 's/^CP_ORIGIN=//p' /etc/pereval/node.env)"
python3 -B - "$state" "$1" "$2" <<'PY'
import json
import subprocess
import sys
from pathlib import Path
from dedicated_config import render, validate_snapshot

state = Path(sys.argv[1]).resolve()
snapshot = json.loads((state / "snapshot.json").read_text())
validate_snapshot(snapshot, sys.argv[2], sys.argv[3])
template = Path("dedicated-nginx.conf").read_text()
for enabled in (False, True):
    config = Path("check.conf").resolve()
    config.write_text(render(dict(snapshot, proxy_probe=enabled), template, state))
    subprocess.run(["nginx", "-t", "-c", str(config)], check=True)
PY
files="pro_node_agent.py dedicated_config.py dedicated-nginx.conf"
backup="$app/before-dedicated-8"
if ! grep -Fxq 'SOFTWARE = "dedicated-8"' "$app/dedicated_config.py"; then
    install -d -m 0700 "$backup"
    for file in $files; do cp -p "$app/$file" "$backup/$file"; done
fi
switch_files() {
    for file in $files; do
        install -m 0644 "$1/$file" "$app/$file.next" || return 1
        mv -f "$app/$file.next" "$app/$file" || return 1
    done
    systemctl restart "$sync"
}
if switch_files .; then
    sleep 4
    if check_services; then exit 0; fi
fi
if test -f "$backup/dedicated_config.py"; then switch_files "$backup"; fi
exit 1
