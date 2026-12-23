#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

as_root=()
if [[ $(id -u) != 0 ]]; then
  as_root=(sudo -n)
fi
"${as_root[@]}" install -m 0644 pereval-mail-cert.{service,timer} /etc/systemd/system/
"${as_root[@]}" systemctl daemon-reload
if ! "${as_root[@]}" systemctl start pereval-mail-cert.service; then
  "${as_root[@]}" journalctl -u pereval-mail-cert.service -n 70 --no-pager
  exit 1
fi
"${as_root[@]}" systemctl enable --now pereval-mail-cert.timer
"${as_root[@]}" systemctl is-active --quiet pereval-mail-cert.timer

docker compose pull
python3 sync-accounts.py
docker compose up -d --force-recreate --wait --wait-timeout 180
docker compose exec -T mailserver doveadm user admin@pereval.top
docker compose exec -T mailserver doveadm user support@pereval.top
docker compose exec -T mailserver doveadm user no-reply@pereval.top
docker compose exec -T mailserver doveadm user lava@pereval.top
test "$(docker compose exec -T mailserver postmap -q abuse@pereval.top texthash:/etc/postfix/virtual)" = support@pereval.top
docker compose exec -T mailserver opendkim -n

test "$(docker compose exec -T mailserver postconf -h relayhost)" = '[smtp-pulse.com]:2525'
test "$(docker compose exec -T mailserver postconf -h smtp_sasl_auth_enable)" = yes
test "$(docker compose exec -T mailserver postconf -h smtp_tls_security_level)" = secure
