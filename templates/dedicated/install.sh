#!/bin/sh
# Dedicated test node only. The caller supplies the two environment files.
set -eu
. /etc/os-release
test "$ID" = ubuntu && test "$VERSION_ID" = 24.04 || exit 1
cd "$(dirname "$0")"
test "$(id -u)" = 0
test -s /etc/pereval/node.env
test -s /etc/pereval/dedicated.env
for tool in nginx dnsmasq python3 systemctl; do command -v "$tool" >/dev/null; done
if systemctl is-active --quiet nginx; then
    echo "A standalone nginx service is active. Use a separate test VM." >&2
    exit 1
fi
getent passwd pereval-dns >/dev/null || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin pereval-dns
install -d -m 0750 -o root -g pereval-dns /var/lib/pereval-dedicated
install -d -m 0755 /opt/pereval-dedicated /etc/dnsmasq.d
install -m 0644 ./*.py dedicated-nginx.conf /opt/pereval-dedicated/
install -m 0644 ./*.service /etc/systemd/system/
install -m 0644 cache-dnsmasq.conf /etc/dnsmasq.d/pereval-dedicated.conf
dnsmasq --test
systemctl daemon-reload
systemctl restart dnsmasq
systemctl enable pereval-dedicated-sync.service
systemctl restart pereval-dedicated-sync.service
