#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

docker compose run --rm -T certbot certonly   --webroot --webroot-path /var/www/certbot   --cert-name mail.pereval.top --domains mail.pereval.top   --non-interactive --agree-tos --register-unsafely-without-email   --keep-until-expiring
