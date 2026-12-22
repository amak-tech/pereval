#!/usr/bin/env bash
# Все DNS/прокси-ноды deploy.sh. Повторная установка не форсирует ротацию.
set -euo pipefail
unit=pereval-nginx-logrotate
config=/etc/logrotate.d/nginx
tmp=$(mktemp -d /etc/pereval-logrotate.XXXXXX)
trap 'rm -rf "$tmp"' EXIT

# Текущий час + 71 завершённый. Ротируем и пустые файлы, иначе при
# отсутствии трафика старые записи будут храниться неопределённо долго.
# Без сжатия сохраняются inode и смещения для восстановления pereval-stats.
cat >"$tmp/nginx" <<'CONFIG'
/var/log/nginx/*.log {
    hourly
    rotate 71
    ifempty
    missingok
    nodateext
    nocompress
    create 0640 www-data adm
    sharedscripts
    postrotate
        if systemctl is-active --quiet nginx.service; then
            systemctl kill --kill-who=main --signal=USR1 nginx.service
        fi
    endscript
}
CONFIG
# Общий state со штатным суточным logrotate исключает повторную ротацию.
# По mtime убираем и старые архивы после простоя или смены политики.
cat >"$tmp/$unit.service" <<'SERVICE'
[Unit]
Description=Rotate Pereval nginx logs (72 hours)

[Service]
Type=oneshot
ExecStart=/usr/sbin/logrotate --wait-for-state-lock /etc/logrotate.d/nginx
ExecStartPost=/usr/bin/find /var/log/nginx -maxdepth 1 -regextype posix-extended -type f -regex '.*/[^/]+[.]log[.][0-9]+([.]gz)?' -mmin +4319 -delete
SERVICE
cat >"$tmp/$unit.timer" <<'TIMER'
[Unit]
Description=Hourly Pereval nginx log rotation

[Timer]
OnCalendar=hourly
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
TIMER

/usr/sbin/logrotate --debug "$tmp/nginx" >/dev/null 2>&1 || {
    /usr/sbin/logrotate --debug "$tmp/nginx"
    exit 1
}
systemd-analyze verify "$tmp/$unit.service" "$tmp/$unit.timer"
chmod 0644 "$tmp/nginx"
mv -f "$tmp/nginx" "$config"
install -m 0644 "$tmp/$unit.service" "$tmp/$unit.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now "$unit.timer"
systemctl start "$unit.service"
systemctl is-active --quiet "$unit.timer"
