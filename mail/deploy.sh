#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

nginx=$(docker compose --project-directory /opt/pereval --env-file /opt/pereval/.env --env-file /opt/pereval/.image.env ps -q nginx)
test -n "$nginx"
CP_CERT_VOLUME=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/etc/letsencrypt"}}{{.Name}}{{end}}{{end}}' "$nginx")
test -n "$CP_CERT_VOLUME"
export CP_CERT_VOLUME

# Check the published CP certificate before starting the mail service.
docker exec "$nginx" sh -ec '
  cd /etc/letsencrypt/pereval
  test ! -e .selfsigned
  openssl x509 -in fullchain.pem -noout -checkend 86400
  openssl x509 -in fullchain.pem -noout -checkhost mail.pereval.top |
    grep -q "does match certificate"
'

docker compose pull
python3 sync-accounts.py
docker compose up -d --force-recreate --wait --wait-timeout 180
docker compose exec -T mailserver doveadm user admin@pereval.top
docker compose exec -T mailserver doveadm user support@pereval.top
test "$(docker compose exec -T mailserver postmap -q abuse@pereval.top texthash:/etc/postfix/virtual)" = support@pereval.top
