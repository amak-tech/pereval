#!/usr/bin/env bash
#
# Раскладывает сгенерированные конфиги на сервер (или весь кластер воркеров + основной узел),
# автоматически доустанавливает недостающие пакеты и перезапускает сервисы.
#
#   ./deploy.sh <ip-сервера> <путь-к-ssh-ключу> [пользователь] [опции]
#
# Роли узлов: primary / worker (Free-кластер), pro-dns / pro-worker (Перевал Pro).
# Сайт, кабинет и API (pereval.top) разворачиваются отдельно — web/compose.yaml.
#
# Что делает:
#   1. проверяет, что локальные файлы существуют, свежие и без незакрытых {{...}}
#   2. определяет список целевых узлов (воркеры из cluster-nodes.json -> основной узел)
#      и разрешает SSH-реквизиты каждого воркера (по умолчанию наследует от основного узла,
#      либо берёт из ssh_user_env / ssh_key_env / ssh_user / ssh_key / ssh_port)
#   3. автоматически устанавливает недостающие пакеты (tar, nginx, logrotate, libnginx-mod-stream,
#      dnsmasq, python3, openssl, dnsutils, iproute2, ca-certificates, bmon) и освобождает
#      порт 53 от systemd-resolved stub listener при необходимости
#   4. заливает файлы в staging-каталог на сервере, проверяет синтаксис ДО замены
#   5. делает резервные копии, устанавливает, перезапускает сервисы, при ошибке откатывает
#
# dnsmasq именно перезапускается: по SIGHUP он перечитывает /etc/hosts и чистит
# кэш, но не конфиг, так что reload не подхватил бы новые address=.
# nginx наоборот перезагружается через reload — restart рвёт все текущие
# соединения, включая длинные SSE-потоки Claude и ChatGPT.

set -euo pipefail

BUILD_DIR="${BUILD_DIR:-build}"
SRC_DIR="${SRC_DIR:-src}"

# --- манифесты файлов по ролям --------------------------------------------
# Общие Python-модули (ставятся в /usr/local/lib/pereval на всех узлах)
LIB_FILES=("$SRC_DIR/poolrouting.py" "$SRC_DIR/dnscommon.py")
# Free-кластер (primary / worker)
FREE_FILES=(
	"$BUILD_DIR/cache-dnsmasq.conf"
	"$BUILD_DIR/nginx.conf"
	"$BUILD_DIR/nginx-sni-allow.map"
	"$BUILD_DIR/nginx-host-allow.map"
	"$BUILD_DIR/nginx-workers-stream.conf"
	"$BUILD_DIR/nginx-workers-http.conf"
	"$BUILD_DIR/service-map.json"
	"$BUILD_DIR/cluster-nodes.json"
	"$BUILD_DIR/free-policy-map.json"
	"$SRC_DIR/stats_collector.py"
	"$SRC_DIR/pro_dns.py"
	"$SRC_DIR/healthcheck.py"
	"$SRC_DIR/cert_sync.py"
)
# Pro DNS-нода
PRO_DNS_FILES=(
	"$BUILD_DIR/pro-dns-nginx.conf"
	"$BUILD_DIR/cache-dnsmasq.conf"
	"$BUILD_DIR/pro-policy-map.json"
	"$BUILD_DIR/pro-nodes.json"
	"$SRC_DIR/pro_dns.py"
	"$SRC_DIR/healthcheck.py"
	"$SRC_DIR/cert_sync.py"
)
# Pro прокси-воркер
PRO_WORKER_FILES=(
	"$BUILD_DIR/pro-worker-nginx.conf"
	"$BUILD_DIR/cache-dnsmasq.conf"
	"$BUILD_DIR/pro-nginx-sni-allow.map"
	"$BUILD_DIR/pro-nginx-host-allow.map"
	"$BUILD_DIR/pro-service-map.json"
	"$BUILD_DIR/pro-nodes.json"
	"$SRC_DIR/pro_node_agent.py"
	"$SRC_DIR/supercell_proxy.py"
	"$SRC_DIR/stats_collector.py"
)
FREE_POLICY_MAP="$BUILD_DIR/free-policy-map.json"
CLUSTER_NODES="$BUILD_DIR/cluster-nodes.json"
PRO_NODES="$BUILD_DIR/pro-nodes.json"
SSH_HARDEN_SCRIPT="$SRC_DIR/disable-ssh-password.sh"
LOGROTATE_SCRIPT="$SRC_DIR/setup-nginx-logrotate.sh"
SOURCE_YAML="services.yaml"

SSH_PORT=22
DRY_RUN=0
FORCE=0
ROLE="auto"          # auto | primary | worker | pro-dns | pro-worker
DEPLOY_ALL=0         # 1 = принудительно развернуть воркеры + primary
PRIMARY_ONLY=0       # 1 = развернуть только указанный узел без обхода воркеров
DEPLOY_PRO=0         # 1 = развернуть Pro: DNS-ноду, затем Pro-воркеры (из pro-nodes.json)

RED=$'\033[31m'; GRN=$'\033[32m'; YEL=$'\033[33m'; DIM=$'\033[2m'; OFF=$'\033[0m'
[[ -t 1 ]] || { RED=; GRN=; YEL=; DIM=; OFF=; }

die()  { printf '%sошибка:%s %s\n' "$RED" "$OFF" "$*" >&2; exit 1; }
warn() { printf '%sвнимание:%s %s\n' "$YEL" "$OFF" "$*" >&2; }
step() { printf '%s==>%s %s\n' "$GRN" "$OFF" "$*"; }
info() { printf '    %s%s%s\n' "$DIM" "$*" "$OFF"; }

usage() {
	cat <<'USAGE'
Использование:
  ./deploy.sh <ip-сервера> <путь-к-ssh-ключу> [пользователь] [опции]

Аргументы:
  ip-сервера         IPv4-адрес основного сервера (или конкретного воркера)
  путь-к-ssh-ключу   приватный ключ для подключения (по умолчанию наследуется воркерами)
  пользователь       SSH-пользователь (по умолчанию root; наследуется воркерами)

Опции:
  -p, --port ПОРТ          порт SSH по умолчанию (по умолчанию 22)
  -r, --role РОЛЬ          роль узла: auto (по умолчанию), primary, worker, pro-dns или pro-worker
  -a, --all                развернуть на все Free-воркеры из cluster-nodes.json, затем на primary
      --primary-only       развернуть только на основной узел (пропустить пул воркеров)
      --pro                развернуть Pro: DNS-ноду (pro.dns_ip), затем Pro-воркеры из pro-nodes.json
                           (ip-сервера при этом игнорируется; SSH-реквизиты наследуются)
  -n, --dry-run            показать план развёртывания без подключения и изменений
  -f, --force              не останавливаться на предупреждениях
  -h, --help               эта справка

Примеры:
  ./deploy.sh 153.80.200.170 ~/.ssh/id_ed25519
  ./deploy.sh 153.80.200.170 ~/.ssh/id_ed25519 ubuntu --all
  ./deploy.sh 153.80.200.171 ~/.ssh/id_ed25519 root --role worker
  ./deploy.sh 153.80.200.170 ~/.ssh/id_ed25519 root --pro
  ./deploy.sh 203.0.113.10 ~/.ssh/id_ed25519 root --role pro-dns
  ./deploy.sh 153.80.200.170 ~/.ssh/id_ed25519 ubuntu --port 2222 --dry-run

В Actions ключи готовит src/enroll_nodes.py в NODE_SECRETS_DIR.
При ручном запуске секреты нод (см. web: pnpm admin node add): FREE_PRIMARY_SECRET (Free primary: забирает единый TLS-сертификат
с control plane), PRO_DNS_SECRET, и по одному на Pro-воркер — в переменных окружения, попадут в /etc/pereval/node.env.
Секрет Pro-воркера берётся из переменной secret_env воркера в config/pro-cluster.yaml (по умолчанию <NAME>_SECRET,
например PRO_WORKER_AI_1_SECRET), а если она пуста — из общего PRO_WORKER_SECRET.
CP_ORIGIN по умолчанию = site_origin из services.yaml.
TLS: один wildcard-сертификат (cert_domains в cluster-nodes.json) выпускается на control plane
(web/deploy/issue-cert.sh) и раздаётся нодам скриптом cert_sync.py по systemd-таймеру; certbot на нодах не нужен.
Сайт, кабинет и API (pereval.top) разворачиваются отдельно: web/compose.yaml + .github/workflows/web.yml.
Резервный контур Pro: отдельные сертификаты и ключи, порядок включения в docs/pro-mirrors.md.
USAGE
}

# --------------------------------------------------------------- аргументы

POSITIONAL=()
while (($#)); do
	case "$1" in
		-h|--help)         usage; exit 0 ;;
		-n|--dry-run)      DRY_RUN=1; shift ;;
		-f|--force)        FORCE=1; shift ;;
		-a|--all)          DEPLOY_ALL=1; shift ;;
		--primary-only)    PRIMARY_ONLY=1; shift ;;
		--pro)             DEPLOY_PRO=1; shift ;;
		-p|--port)         SSH_PORT="${2:-}"; [[ -n $SSH_PORT ]] || die "--port без значения"; shift 2 ;;
		--port=*)          SSH_PORT="${1#*=}"; shift ;;
		-r|--role)         ROLE="${2:-}"; [[ -n $ROLE ]] || die "--role без значения"; shift 2 ;;
		--role=*)          ROLE="${1#*=}"; shift ;;
		-*)                die "неизвестная опция: $1 (см. --help)" ;;
		*)                 POSITIONAL+=("$1"); shift ;;
	esac
done

((${#POSITIONAL[@]} >= 2)) || { usage >&2; exit 1; }
((${#POSITIONAL[@]} <= 3)) || die "лишние аргументы: ${POSITIONAL[*]:3}"

SERVER_IP="${POSITIONAL[0]}"
SSH_KEY="${POSITIONAL[1]}"
SSH_USER="${POSITIONAL[2]:-root}"

validate_ipv4() {
	local ip="$1"
	[[ $ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "«${ip}» не похож на IPv4-адрес"
	local octet
	for octet in ${ip//./ }; do
		((octet <= 255)) || die "«${ip}» не похож на IPv4-адрес: октет ${octet} больше 255"
	done
}

validate_ipv4 "$SERVER_IP"
[[ $SSH_PORT =~ ^[0-9]+$ ]] && ((SSH_PORT > 0 && SSH_PORT < 65536)) || die "некорректный порт SSH: $SSH_PORT"
[[ $ROLE == "auto" || $ROLE == "primary" || $ROLE == "worker" || $ROLE == "pro-dns" || $ROLE == "pro-worker" ]] \
	|| die "некорректная роль --role: $ROLE (ожидается auto, primary, worker, pro-dns или pro-worker)"

TEMP_KEY_FILES=()
ACTIVE_CTLS=()
ACTIVE_TARGETS=()
LOCAL_STAGE=""

cleanup_all() {
	if [[ -n ${LOCAL_STAGE:-} && -d ${LOCAL_STAGE:-} ]]; then
		rm -rf "$LOCAL_STAGE"
	fi
	if ((${#ACTIVE_CTLS[@]})); then
		local i
		for i in "${!ACTIVE_CTLS[@]}"; do
			local ctl="${ACTIVE_CTLS[$i]}"
			local tgt="${ACTIVE_TARGETS[$i]}"
			if [[ -n $ctl && -n $tgt ]]; then
				ssh -o "ControlPath=$ctl" -O exit "$tgt" 2>/dev/null || true
				rm -f "$ctl"
			fi
		done
	fi
	if ((${#TEMP_KEY_FILES[@]})); then
		local tf
		for tf in "${TEMP_KEY_FILES[@]}"; do
			[[ -n $tf ]] && rm -f "$tf"
		done
	fi
	return 0
}
trap cleanup_all EXIT

materialize_ssh_key() {
	# Принимает строку (путь к файлу или inline приватный ключ) и возвращает путь к файлу ключа.
	local raw_val="$1"
	local label="$2"
	if [[ $raw_val == *"-----BEGIN "* || $raw_val == *$'\n'* ]]; then
		local tmp_key
		tmp_key=$(mktemp "/tmp/.geoblock-key-XXXXXX")
		chmod 600 "$tmp_key"
		printf '%s\n' "$raw_val" >"$tmp_key"
		TEMP_KEY_FILES+=("$tmp_key")
		printf '%s' "$tmp_key"
		return 0
	fi
	local expanded="${raw_val/#\~/$HOME}"
	[[ -f $expanded ]] || die "ключ для $label не найден: $expanded"
	[[ -r $expanded ]] || die "ключ для $label недоступен для чтения: $expanded"
	local perms
	perms=$(stat -c '%a' "$expanded" 2>/dev/null || stat -f '%Lp' "$expanded" 2>/dev/null || echo "")
	if [[ -n $perms && $perms != 400 && $perms != 600 ]]; then
		warn "права на ключ $expanded ($perms), ssh может отказаться его использовать: chmod 600 $expanded"
	fi
	printf '%s' "$expanded"
}

SSH_KEY=$(materialize_ssh_key "$SSH_KEY" "primary ($SERVER_IP)")

cd "$(dirname "${BASH_SOURCE[0]}")"

# ------------------------------------------------------- локальные проверки

step "Проверяю локальные файлы"

# Какие роли будем разворачивать в этом запуске
NEED_FREE=1; NEED_PRO=0
if [[ $ROLE == "pro-dns" || $ROLE == "pro-worker" ]]; then NEED_FREE=0; NEED_PRO=1; fi
if ((DEPLOY_PRO)); then NEED_FREE=0; NEED_PRO=1; fi

LOCAL_FILES=("${LIB_FILES[@]}")
((NEED_FREE)) && LOCAL_FILES+=("${FREE_FILES[@]}")
((NEED_PRO)) && LOCAL_FILES+=("${PRO_DNS_FILES[@]}" "${PRO_WORKER_FILES[@]}")
# убираем дубли, сохраняя порядок
_uniq=()
for f in "${LOCAL_FILES[@]}"; do
	skip=0
	for u in ${_uniq[@]+"${_uniq[@]}"}; do [[ $u == "$f" ]] && { skip=1; break; }; done
	((skip)) || _uniq+=("$f")
done
LOCAL_FILES=("${_uniq[@]}")
# опциональные карты пулов со strict_allowlist
for f in "$BUILD_DIR"/nginx-sni-allow.*.map "$BUILD_DIR"/nginx-host-allow.*.map "$BUILD_DIR"/pro-nginx-sni-allow.*.map "$BUILD_DIR"/pro-nginx-host-allow.*.map; do
	[[ -f $f ]] && LOCAL_FILES+=("$f")
done

missing=()
for f in "${LOCAL_FILES[@]}"; do
	[[ -f $f ]] || missing+=("$f")
done
[[ -f $LOGROTATE_SCRIPT ]] || missing+=("$LOGROTATE_SCRIPT")
[[ -f $SSH_HARDEN_SCRIPT ]] || missing+=("$SSH_HARDEN_SCRIPT")
if ((${#missing[@]})); then
	die "не хватает файлов: ${missing[*]}
    соберите их: python3 $SRC_DIR/generate.py $SOURCE_YAML $SERVER_IP"
fi

# несведённые подстановки означают, что генератор падал на середине
for f in "${LOCAL_FILES[@]}"; do
	[[ $f == *.py ]] && continue
	if grep -q '{{[a-z_]*}}' "$f"; then
		die "в $f остались подстановки {{...}} — генератор не доработал"
	fi
done

n_free_domains=0
if ((NEED_FREE)); then
	# списки активных доменов в free-policy-map.json и nginx-sni/host-allow.map должны совпадать
	n_free_domains=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1], encoding="utf-8")).get("domains") or {}))' "$FREE_POLICY_MAP")
	n_sni=$(grep -cE '^\.[^[:space:]]+[[:space:]]+\$ssl_preread_server_name:443;' "$BUILD_DIR/nginx-sni-allow.map" || true)
	n_host=$(grep -cE '^\.[^[:space:]]+[[:space:]]+\$host;' "$BUILD_DIR/nginx-host-allow.map" || true)
	((n_free_domains == n_sni)) || die "в $FREE_POLICY_MAP $n_free_domains доменов, а в $BUILD_DIR/nginx-sni-allow.map — $n_sni
    пересоберите файлы одним запуском $SRC_DIR/generate.py"
	((n_free_domains == n_host)) || die "в $FREE_POLICY_MAP $n_free_domains доменов, а в $BUILD_DIR/nginx-host-allow.map — $n_host
    пересоберите файлы одним запуском $SRC_DIR/generate.py"
	info "$n_free_domains доменов, списки free-policy-map и nginx совпадают"
fi
if ((NEED_PRO)); then
	n_pro=$(grep -c '^\.' "$BUILD_DIR/pro-nginx-sni-allow.map" || true)
	n_pro_host=$(grep -c '^\.' "$BUILD_DIR/pro-nginx-host-allow.map" || true)
	((n_pro == n_pro_host)) || die "pro-nginx-sni-allow.map ($n_pro) и pro-nginx-host-allow.map ($n_pro_host) расходятся"
	info "Pro: $n_pro доменов в allow-картах"
fi

# Разбираем cluster-nodes.json и pro-nodes.json через python3
CLUSTER_META=$(python3 - "$CLUSTER_NODES" "$PRO_NODES" <<'PYMETA'
import json, sys
from pathlib import Path
def load(p):
    p = Path(p)
    return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {}
data = load(sys.argv[1])
pro = load(sys.argv[2])
print(f"PRIMARY={data.get('primary') or ''}")
print(f"DOMAIN={data.get('domain') or ''}")
print("FREE_DOMAINS=" + " ".join(data.get("free_domains") or ([data["domain"]] if data.get("domain") else [])))
print(f"SITE_ORIGIN={data.get('site_origin') or ''}")
print("CERT_DOMAINS=" + " ".join(data.get("cert_domains") or pro.get("cert_domains") or []))
def worker_lines(prefix, workers):
    for idx, w in enumerate(workers or [], 1):
        if not isinstance(w, dict) or not w.get("ip"):
            continue
        fields = [
            w.get("ip") or "",
            w.get("name") or f"worker-{idx}",
            str(w.get("weight") or 1),
            w.get("ssh_user") or "",
            w.get("ssh_user_env") or "",
            w.get("ssh_key") or "",
            w.get("ssh_key_env") or "",
            str(w.get("ssh_port") or ""),
            ",".join(w.get("pools") or ["default"]),
            w.get("secret_env") or "",
        ]
        print(prefix + "|".join(fields))
worker_lines("WORKER=", data.get("workers"))
print(f"PRO_DOMAIN={pro.get('domain') or ''}")
print(f"PRO_DNS_IP={pro.get('dns_ip') or ''}")
print(f"PRO_CP_IP={pro.get('cp_ip') or ''}")
worker_lines("PRO_WORKER=", pro.get("workers"))
backup = pro.get("backup")
if backup:
    print("BACKUP_IP=" + backup["dns_ip"])
    print("BACKUP_DOMAIN=" + backup["domain"])
    worker_lines("PRO_WORKER=", [
        {"ip": ip, "name": "mir-" + name, "secret_env": "MIR_" + name.upper().replace("-", "_") + "_SECRET"}
        for name, ip in backup["mirrors"].items()
    ])
    for w in pro["workers"]:
        print("PAIR=" + w["ip"] + "|" + backup["mirrors"][w["name"]])
PYMETA
)

CLUSTER_PRIMARY=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^PRIMARY=//p' | head -1)
DOMAIN=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^DOMAIN=//p' | head -1)
FREE_DOMAINS=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^FREE_DOMAINS=//p' | head -1)
SITE_ORIGIN=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^SITE_ORIGIN=//p' | head -1)
CERT_DOMAINS=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^CERT_DOMAINS=//p' | head -1)
PRO_DOMAIN=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^PRO_DOMAIN=//p' | head -1)
PRO_DNS_IP=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^PRO_DNS_IP=//p' | head -1)
PRO_CP_IP=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^PRO_CP_IP=//p' | head -1)
BACKUP_IP=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^BACKUP_IP=//p')
BACKUP_DOMAIN=$(printf '%s\n' "$CLUSTER_META" | sed -n 's/^BACKUP_DOMAIN=//p')
CP_ORIGIN="${CP_ORIGIN:-$SITE_ORIGIN}"
[[ -n $DOMAIN ]] || die "не удалось определить домен из $CLUSTER_NODES"
info "DNS-домены Free: $FREE_DOMAINS; сайт: $SITE_ORIGIN"
WORKER_LINES=()
while IFS= read -r line; do
	[[ -n $line ]] && WORKER_LINES+=("$line")
done < <(printf '%s\n' "$CLUSTER_META" | sed -n 's/^WORKER=//p')
PRO_WORKER_LINES=()
while IFS= read -r line; do
	[[ -n $line ]] && PRO_WORKER_LINES+=("$line")
done < <(printf '%s\n' "$CLUSTER_META" | sed -n 's/^PRO_WORKER=//p')
if ((NEED_PRO)); then
	[[ -n $PRO_DOMAIN && -n $PRO_DNS_IP ]] || die "в $PRO_NODES нет domain/dns_ip — заполните секцию pro в config/pro-cluster.yaml"
	info "Pro: домен $PRO_DOMAIN, DNS-нода $PRO_DNS_IP, воркеров: ${#PRO_WORKER_LINES[@]}"
fi

# Проверяем соответствие IP в собранных конфигах (для primary / auto)
if ((NEED_FREE)) && [[ $ROLE != "worker" ]]; then
	ip_known=0
	[[ $SERVER_IP == "$CLUSTER_PRIMARY" ]] && ip_known=1
	if ((${#WORKER_LINES[@]})); then
		for wline in "${WORKER_LINES[@]}"; do
			[[ -z $wline ]] && continue
			wip="${wline%%|*}"
			[[ $SERVER_IP == "$wip" ]] && ip_known=1
		done
	fi
	if (( ! ip_known )); then
		die "$CLUSTER_NODES собран для адреса ${CLUSTER_PRIMARY:-неизвестного}, а разворачивается на $SERVER_IP
    пересоберите: python3 $SRC_DIR/generate.py $SOURCE_YAML $SERVER_IP"
	fi
fi

for source_yaml in "$SOURCE_YAML" config/*.yaml; do
	[[ -f $source_yaml ]] || continue
	for f in "${LOCAL_FILES[@]}"; do
		[[ $f == *.py ]] && continue
		if [[ $source_yaml -nt $f ]]; then
			warn "$source_yaml новее, чем $f — возможно, забыли пересобрать"
			((FORCE)) || die "перезапустите $SRC_DIR/generate.py или добавьте --force"
			break 2
		fi
	done
done

# --------------------------------------------- разрешение SSH-реквизитов

resolve_env_or_literal() {
	local val="$1"
	if [[ $val =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$ ]]; then
		local var_name="${BASH_REMATCH[1]}"
		printf '%s' "${!var_name:-}"
	elif [[ $val =~ ^\$([A-Za-z_][A-Za-z0-9_]*)$ ]]; then
		local var_name="${BASH_REMATCH[1]}"
		printf '%s' "${!var_name:-}"
	else
		printf '%s' "$val"
	fi
}

resolve_worker_user() {
	local w_user="$1" w_user_env="$2"
	local resolved=""
	if [[ -n $w_user_env ]]; then
		resolved="${!w_user_env:-}"
	fi
	if [[ -z $resolved && -n $w_user ]]; then
		resolved=$(resolve_env_or_literal "$w_user")
	fi
	printf '%s' "${resolved:-$SSH_USER}"
}

resolve_worker_key() {
	local w_key="$1" w_key_env="$2" w_label="$3"
	local raw_key=""
	if [[ -n $w_key_env ]]; then
		raw_key="${!w_key_env:-}"
	fi
	if [[ -z $raw_key && -n $w_key ]]; then
		raw_key=$(resolve_env_or_literal "$w_key")
	fi
	if [[ -z $raw_key ]]; then
		printf '%s' "$SSH_KEY"
		return 0
	fi
	materialize_ssh_key "$raw_key" "$w_label"
}

resolve_worker_port() {
	local w_port="$1"
	if [[ -n $w_port ]]; then
		[[ $w_port =~ ^[0-9]+$ ]] && ((w_port > 0 && w_port < 65536)) || die "некорректный ssh_port воркера: $w_port"
		printf '%s' "$w_port"
	else
		printf '%s' "$SSH_PORT"
	fi
}

# Какая env-переменная хранит секрет Pro-воркера: secret_env из config/pro-cluster.yaml, иначе общий PRO_WORKER_SECRET.
# Печатает имя переменной (пусто, если секрета нет ни в одной).
resolve_pro_worker_secret_var() {
	local secret_env="$1"
	if [[ -n $secret_env && -n ${!secret_env:-} ]]; then
		printf '%s' "$secret_env"
	elif [[ -n ${PRO_WORKER_SECRET:-} ]]; then
		printf '%s' "PRO_WORKER_SECRET"
	fi
}

# LOCAL_STAGE переиспользуется: в архиве допустим только ключ текущей ноды.
stage_node_env() {
	local role="$1" ip="$2" secret_env="$3" transport="${4:-}" var="" token=""
	local dst="$LOCAL_STAGE/node.env"
	rm -f "$dst"
	[[ $role != worker ]] || return 0
	if [[ -n ${NODE_SECRETS_DIR:-} ]]; then
		local file="$NODE_SECRETS_DIR/$role-$ip"
		[[ -s $file ]] || die "нет подготовленного ключа для $role ($ip)"
		token=$(<"$file")
	else
		case "$role" in
			primary) var=FREE_PRIMARY_SECRET ;;
			pro-dns) var=${secret_env:-PRO_DNS_SECRET} ;;
			pro-worker)
				if [[ $transport == mirror ]]; then var=$secret_env
				else var=$(resolve_pro_worker_secret_var "$secret_env"); fi ;;
		esac
		if [[ -z $var || -z ${!var:-} ]]; then
			[[ $transport != mirror && $transport != backup ]] || die "$role ($ip): нужен отдельный ключ $var"
			warn "$role ($ip): секрет не задан, node.env на ноде не обновляется"
			return 0
		fi
		[[ $var != PRO_WORKER_SECRET ]] || warn "$role ($ip): используется старый общий PRO_WORKER_SECRET"
		token=${!var}
	fi
	(
		umask 077
		printf 'CP_ORIGIN=%s\nNODE_SECRET=%s\n' "$CP_ORIGIN" "$token"
		case "$role" in
			pro-dns)
				printf 'PRO_DNS_IP=%s\nPRO_DOMAIN=%s\n' "$PRO_DNS_IP" "$PRO_DOMAIN"
				if [[ $transport == backup ]]; then printf 'NODE_NAME=pro-dns-ru\n'; fi ;;
			pro-worker) printf 'TRUSTED_IPS=%s,%s,%s\n' "$PRO_DNS_IP" "$PRO_CP_IP" "$CLUSTER_PRIMARY" ;;
		esac
	) > "$dst"
	chmod 600 "$dst"
}

# ----------------------------------------- формирование apply.sh в stage

prepare_local_stage() {
	if [[ -n $LOCAL_STAGE && -d $LOCAL_STAGE ]]; then
		return 0
	fi
	step "Готовлю файлы для передачи"
	LOCAL_STAGE=$(mktemp -d)
	cp "${LOCAL_FILES[@]}" "$LOCAL_STAGE/"
	for f in "${LOCAL_FILES[@]}"; do
		info "$f ($(wc -c <"$f" | tr -d ' ') байт)"
	done

	cat >"$LOCAL_STAGE/wait-for-services.sh" <<'SERVICES'
# Во время деплоя needrestart может перезапустить даже неизменённый сервис.
# Проверяем весь набор заново с общим сроком ожидания для узла.
wait_for_services() {
	local deadline=$((SECONDS + 30)) unit
	local -a inactive
	while :; do
		sleep 1
		inactive=()
		for unit in "$@"; do
			systemctl is-active --quiet "$unit" || inactive+=("$unit")
		done
		(( ${#inactive[@]} )) || return 0
		(( SECONDS < deadline )) || break
		say "Жду запуска сервисов: ${inactive[*]} (осталось $((deadline - SECONDS)) с)"
	done
	for unit in "${inactive[@]}"; do
		printf 'Сервис %s не активен через 30 с. Последние записи журнала:\n' "$unit" >&2
		journalctl -u "$unit" -n 30 --no-pager >&2 || true
	done
	return 1
}
SERVICES

	cat >"$LOCAL_STAGE/apply.sh" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail

STAGE="$1"; STAMP="$2"; SERVER_IP="$3"; DOMAIN="$4"; NODE_ROLE="${5:-primary}"; FREE_DOMAINS="${6:-$4}"; CP_ORIGIN="${7:-}"; CERT_DOMAINS="${8:-}"
source "$STAGE/wait-for-services.sh"
BACKUP="/var/backups/geoblock/$STAMP"
LIB_DIR="/usr/local/lib/pereval"
ETC_DIR="/etc/pereval"
NODE_ENV_DST="/etc/pereval/node.env"
CERT_SYNC_DST="/usr/local/bin/pereval-cert-sync.py"
CERT_SYNC_UNIT="/etc/systemd/system/pereval-cert-sync.service"
CERT_SYNC_TIMER="/etc/systemd/system/pereval-cert-sync.timer"
DNSMASQ_DST="/etc/dnsmasq.conf"
OLD_DNSMASQ_BASE="/etc/nginx/geoblock/dnsmasq-base.conf"
DNSMASQ_OLD="/etc/dnsmasq.d/dnsmasq-geoblock.conf"
NGINX_DST="/etc/nginx/nginx.conf"
MAP_DIR="/etc/nginx/geoblock"
SSL_DIR="/etc/nginx/geoblock/ssl"
WEB_DIR="/var/www/geoblock"
SYSCTL_DST="/etc/sysctl.d/99-geoblock-highload.conf"
COLLECTOR_DST="/usr/local/bin/pereval-stats-collector.py"
STATS_UNIT_DST="/etc/systemd/system/pereval-stats.service"
STATS_STATE_DIR="/var/lib/pereval-stats"
FREE_DNS_DST="/usr/local/bin/pereval-free-dns.py"
FREE_DNS_UNIT_DST="/etc/systemd/system/pereval-free-dns.service"
OLD_DOH_DST="/usr/local/bin/pereval-doh-proxy.py"
OLD_DOH_UNIT_DST="/etc/systemd/system/pereval-doh.service"
OLD_HC_DST="/usr/local/bin/pereval-healthcheck.py"
OLD_HC_UNIT_DST="/etc/systemd/system/pereval-healthcheck.service"
LEADS_UNIT_DST="/etc/systemd/system/pereval-leads.service"   # устаревший сервис заявок — удаляется
LEADS_DST="/usr/local/bin/pereval-leads.py"

say()  { printf '    %s\n' "$*"; }
fail() { printf 'ошибка на сервере (%s): %s\n' "$SERVER_IP" "$*" >&2; exit 1; }

# --- освобождение порта 53 от systemd-resolved stub listener при необходимости
if systemctl is-active --quiet systemd-resolved 2>/dev/null; then
	if ss -tulnp '( sport = :53 )' 2>/dev/null | grep -qE '127\.0\.0\.5[34]|systemd-resolve'; then
		say "освобождаю порт 53 от systemd-resolved stub listener..."
		mkdir -p /etc/systemd/resolved.conf.d
		cat >/etc/systemd/resolved.conf.d/geoblock.conf <<'RESCONF'
[Resolve]
DNSStubListener=no
Domains=~.
DNS=1.1.1.1 8.8.8.8
RESCONF
		systemctl restart systemd-resolved || true
		if [[ -L /etc/resolv.conf ]] && readlink /etc/resolv.conf | grep -q 'stub-resolv.conf'; then
			ln -sfn /run/systemd/resolve/resolv.conf /etc/resolv.conf || true
		fi
		if ! grep -qE '^nameserver\s+[0-9]+' /etc/resolv.conf 2>/dev/null || grep -qE '^nameserver\s+127\.' /etc/resolv.conf 2>/dev/null; then
			rm -f /etc/resolv.conf
			printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' >/etc/resolv.conf
		fi
		say "порт 53 освобождён для dnsmasq"
	fi
fi

mkdir -p "$BACKUP" "$MAP_DIR" "$SSL_DIR" "$WEB_DIR/.well-known/acme-challenge" "$STATS_STATE_DIR" "$LIB_DIR" /etc/sysctl.d

# --- всё ли доехало -------------------------------------------------------
for f in cache-dnsmasq.conf nginx.conf nginx-sni-allow.map nginx-host-allow.map nginx-workers-stream.conf nginx-workers-http.conf service-map.json cluster-nodes.json free-policy-map.json stats_collector.py pro_dns.py healthcheck.py poolrouting.py dnscommon.py cert_sync.py; do
	[[ -s "$STAGE/$f" ]] || fail "файл $f не доехал или пустой — передача оборвалась"
done
say "файлы получены (роль узла: $NODE_ROLE)"

# Для воркера формируем прямые nginx-workers-*.conf,
# чтобы воркер всегда выходил напрямую в интернет со своего IP без петель.
if [[ $NODE_ROLE == "worker" ]]; then
	cat >"$STAGE/nginx-workers-stream.node.conf" <<'EOF'
# Прямой выход с воркера на реальный origin (без каскадной пересылки)
map $sni_allow_target $sni_upstream {
    default           $sni_allow_target;
    "__WORKERS__"     $ssl_preread_server_name:443;
}
EOF
	cat >"$STAGE/nginx-workers-http.node.conf" <<'EOF'
# Прямой выход с воркера на реальный origin (без каскадной пересылки)
map $http_allow_target $http_upstream {
    default           $http_allow_target;
    "__WORKERS__"     $host;
}
EOF
else
	cp -a "$STAGE/nginx-workers-stream.conf" "$STAGE/nginx-workers-stream.node.conf"
	cp -a "$STAGE/nginx-workers-http.conf" "$STAGE/nginx-workers-http.node.conf"
fi

# --- резервные копии ------------------------------------------------------
backup_one() {  # <источник> <имя-в-бэкапе>
	if [[ -f $1 ]]; then
		cp -a "$1" "$BACKUP/$2"
	fi
}
backup_one "$DNSMASQ_DST"                          dnsmasq.conf
backup_one "$OLD_DNSMASQ_BASE"                     dnsmasq-base.conf
backup_one "$NGINX_DST"                            nginx.conf
backup_one "$MAP_DIR/nginx-sni-allow.map"          nginx-sni-allow.map
backup_one "$MAP_DIR/nginx-host-allow.map"         nginx-host-allow.map
backup_one "$MAP_DIR/nginx-workers-stream.conf"    nginx-workers-stream.conf
backup_one "$MAP_DIR/nginx-workers-http.conf"      nginx-workers-http.conf
backup_one "$MAP_DIR/service-map.json"             service-map.json
backup_one "$MAP_DIR/cluster-nodes.json"           cluster-nodes.json
backup_one "$MAP_DIR/free-policy-map.json"         free-policy-map.json
backup_one "$COLLECTOR_DST"                        pereval-stats-collector.py
backup_one "$STATS_UNIT_DST"                       pereval-stats.service
backup_one "$FREE_DNS_DST"                         pereval-free-dns.py
backup_one "$FREE_DNS_UNIT_DST"                    pereval-free-dns.service
backup_one "$OLD_DOH_DST"                          pereval-doh-proxy.py
backup_one "$OLD_DOH_UNIT_DST"                     pereval-doh.service
backup_one "$OLD_HC_DST"                           pereval-healthcheck.py
backup_one "$OLD_HC_UNIT_DST"                      pereval-healthcheck.service
backup_one "$LIB_DIR/poolrouting.py"               poolrouting.py
backup_one "$LIB_DIR/dnscommon.py"                 dnscommon.py
backup_one "$LIB_DIR/healthcheck.py"               healthcheck.py
backup_one "$SYSCTL_DST"                           99-geoblock-highload.conf
say "резервные копии: $BACKUP"

restore() {
	printf 'откатываю изменения\n' >&2
	if [[ ! -f "$BACKUP/pereval-free-dns.service" ]]; then
		systemctl disable --now pereval-free-dns.service 2>/dev/null || true
		rm -f "$FREE_DNS_UNIT_DST" "$FREE_DNS_DST"
	fi
	for name in dnsmasq.conf dnsmasq-base.conf nginx.conf nginx-sni-allow.map nginx-host-allow.map nginx-workers-stream.conf nginx-workers-http.conf service-map.json cluster-nodes.json free-policy-map.json pereval-stats-collector.py pereval-stats.service pereval-free-dns.py pereval-free-dns.service pereval-doh-proxy.py pereval-doh.service pereval-healthcheck.py pereval-healthcheck.service poolrouting.py dnscommon.py healthcheck.py 99-geoblock-highload.conf; do
		if [[ -f "$BACKUP/$name" ]]; then
			case "$name" in
				dnsmasq.conf)                                                                                                    cp -a "$BACKUP/$name" "$DNSMASQ_DST" ;;
				dnsmasq-base.conf)                                                                                               cp -a "$BACKUP/$name" "$OLD_DNSMASQ_BASE" ;;
				nginx.conf)                                                                                                      cp -a "$BACKUP/$name" "$NGINX_DST" ;;
				99-geoblock-highload.conf)                                                                                       cp -a "$BACKUP/$name" "$SYSCTL_DST" ;;
				pereval-stats-collector.py)                                                                                      cp -a "$BACKUP/$name" "$COLLECTOR_DST" ;;
				pereval-stats.service)                                                                                           cp -a "$BACKUP/$name" "$STATS_UNIT_DST" ;;
				pereval-free-dns.py)                                                                                             cp -a "$BACKUP/$name" "$FREE_DNS_DST" ;;
				pereval-free-dns.service)                                                                                        cp -a "$BACKUP/$name" "$FREE_DNS_UNIT_DST" ;;
				pereval-doh-proxy.py)                                                                                            cp -a "$BACKUP/$name" "$OLD_DOH_DST" ;;
				pereval-doh.service)                                                                                             cp -a "$BACKUP/$name" "$OLD_DOH_UNIT_DST" ;;
				pereval-healthcheck.py)                                                                                          cp -a "$BACKUP/$name" "$OLD_HC_DST" ;;
				pereval-healthcheck.service)                                                                                     cp -a "$BACKUP/$name" "$OLD_HC_UNIT_DST" ;;
				poolrouting.py|dnscommon.py|healthcheck.py)                                                                      cp -a "$BACKUP/$name" "$LIB_DIR/$name" ;;
				*)                                                                                                               cp -a "$BACKUP/$name" "$MAP_DIR/$name" ;;
			esac
		fi
	done
	systemctl daemon-reload 2>/dev/null || true
	if [[ -f "$BACKUP/dnsmasq.conf" ]]; then
		systemctl restart dnsmasq.service 2>/dev/null || true
	fi
	systemctl reload nginx 2>/dev/null || systemctl restart nginx 2>/dev/null || true
	if [[ -f "$BACKUP/pereval-free-dns.service" ]]; then
		systemctl restart pereval-free-dns.service 2>/dev/null || true
	elif [[ -f "$BACKUP/pereval-doh.service" ]]; then
		systemctl enable --now pereval-doh.service 2>/dev/null || systemctl restart pereval-doh.service 2>/dev/null || true
	fi
	systemctl restart pereval-stats.service 2>/dev/null || true
	if [[ $NODE_ROLE == "primary" && -f "$BACKUP/pereval-healthcheck.service" ]]; then
		systemctl enable --now pereval-healthcheck.service 2>/dev/null || systemctl restart pereval-healthcheck.service 2>/dev/null || true
	fi
}

# --- тюнинг сетевого стека ядра под высокую нагрузку -----------------------
cat >"$SYSCTL_DST" <<'SYSCTL'
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.ipv4.ip_local_port_range = 10240 65535
net.ipv4.tcp_tw_reuse = 1
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_max_tw_buckets = 131072
net.core.somaxconn = 16384
net.core.netdev_max_backlog = 16384
net.ipv4.tcp_max_syn_backlog = 16384
net.netfilter.nf_conntrack_max = 262144
net.netfilter.nf_conntrack_tcp_timeout_established = 1800
net.netfilter.nf_conntrack_tcp_timeout_time_wait = 30
net.netfilter.nf_conntrack_tcp_timeout_close_wait = 15
net.netfilter.nf_conntrack_tcp_timeout_fin_wait = 30
net.ipv4.tcp_keepalive_time = 300
net.ipv4.tcp_keepalive_intvl = 30
net.ipv4.tcp_keepalive_probes = 3
SYSCTL
chmod 0644 "$SYSCTL_DST"
sysctl -e -p "$SYSCTL_DST" >/dev/null 2>&1 || sysctl --system >/dev/null 2>&1 || true
say "применены параметры ядра ($SYSCTL_DST)"

# --- firewall: открыть TCP/853 для DNS-over-TLS ---------------------------
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
	if ! ufw status | grep -qE '^853/tcp\s+ALLOW'; then
		ufw allow 853/tcp >/dev/null
		say "открыт порт 853/tcp в ufw (DNS-over-TLS)"
	fi
fi

# --- TLS-сертификат: боевой приезжает с control plane (cert_sync, ниже). Пока его нет —
#     старый lineage Let's Encrypt этой ноды (если остался) или временный самоподписанный.
LE_LIVE="/etc/letsencrypt/live/$DOMAIN"
if [[ ! -f "$SSL_DIR/fullchain.pem" || ! -f "$SSL_DIR/privkey.pem" ]]; then
	if [[ -f "$LE_LIVE/fullchain.pem" && -f "$LE_LIVE/privkey.pem" ]]; then
		ln -sfn "$LE_LIVE/fullchain.pem" "$SSL_DIR/fullchain.pem"
		ln -sfn "$LE_LIVE/privkey.pem"   "$SSL_DIR/privkey.pem"
		say "временно использую сертификат из $LE_LIVE"
	else
		SAN="DNS:$DOMAIN"
		for d in $FREE_DOMAINS; do [[ $d == "$DOMAIN" ]] || SAN="$SAN,DNS:$d"; done
		openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
			-subj "/CN=$DOMAIN" -addext "subjectAltName=$SAN" \
			-keyout "$SSL_DIR/privkey.pem" \
			-out "$SSL_DIR/fullchain.pem" >/dev/null 2>&1
		chmod 600 "$SSL_DIR/privkey.pem"
		say "создан временный самоподписанный сертификат для $FREE_DOMAINS"
	fi
fi

# --- общие Python-модули (poolrouting, dnscommon, healthcheck) -------------
file_differs() { [[ ! -f "$2" ]] || ! cmp -s "$1" "$2"; }
FREE_DNS_NEED_RESTART=0
if file_differs "$STAGE/poolrouting.py" "$LIB_DIR/poolrouting.py" \
	|| file_differs "$STAGE/dnscommon.py" "$LIB_DIR/dnscommon.py" \
	|| file_differs "$STAGE/healthcheck.py" "$LIB_DIR/healthcheck.py" \
	|| file_differs "$STAGE/pro_dns.py" "$FREE_DNS_DST"; then
	FREE_DNS_NEED_RESTART=1
fi
install -m 0644 "$STAGE/poolrouting.py" "$LIB_DIR/poolrouting.py"
install -m 0644 "$STAGE/dnscommon.py"   "$LIB_DIR/dnscommon.py"
install -m 0644 "$STAGE/healthcheck.py" "$LIB_DIR/healthcheck.py"

# --- статика сайта переехала на $SITE_ORIGIN: чистим старые страницы ---------
for old in index.html pro.html dedicated.html stats.html terms.html privacy.html dns.mobileconfig favicon.svg favicon.ico apple-touch-icon.png og-image.svg og-image.png robots.txt sitemap.xml; do
	if [[ -f "$WEB_DIR/$old" ]]; then
		cp -a "$WEB_DIR/$old" "$BACKUP/$old" 2>/dev/null || true
		rm -f "$WEB_DIR/$old"
	fi
done

# --- nginx: сначала установить, потом проверить, при провале откатить ------
install -m 0644 "$STAGE/nginx-sni-allow.map"             "$MAP_DIR/nginx-sni-allow.map"
install -m 0644 "$STAGE/nginx-host-allow.map"            "$MAP_DIR/nginx-host-allow.map"
install -m 0644 "$STAGE/nginx-workers-stream.node.conf"  "$MAP_DIR/nginx-workers-stream.conf"
install -m 0644 "$STAGE/nginx-workers-http.node.conf"    "$MAP_DIR/nginx-workers-http.conf"
for pm in "$STAGE"/nginx-sni-allow.*.map "$STAGE"/nginx-host-allow.*.map; do
	[[ -f $pm ]] && install -m 0644 "$pm" "$MAP_DIR/$(basename "$pm")"
done
install -m 0644 "$STAGE/service-map.json"                "$MAP_DIR/service-map.json"
install -m 0644 "$STAGE/cluster-nodes.json"              "$MAP_DIR/cluster-nodes.json"
install -m 0644 "$STAGE/free-policy-map.json"            "$MAP_DIR/free-policy-map.json"
if [[ -f $OLD_DNSMASQ_BASE ]]; then
	rm -f "$OLD_DNSMASQ_BASE"
	say "убрал устаревший $OLD_DNSMASQ_BASE (копия в бэкапе)"
fi
install -m 0644 "$STAGE/nginx.conf"                      "$NGINX_DST"

# --- вывод из эксплуатации устаревших pereval-healthcheck и pereval-doh ----
# healthcheck воркеров и обновление nginx-workers-*.conf теперь встроены в pereval-free-dns.service.
if systemctl list-unit-files pereval-healthcheck.service >/dev/null 2>&1 || [[ -f $OLD_HC_UNIT_DST || -f $OLD_HC_DST ]]; then
	systemctl disable --now pereval-healthcheck.service >/dev/null 2>&1 || true
	rm -f "$OLD_HC_UNIT_DST" "$OLD_HC_DST"
	say "устаревший pereval-healthcheck.service остановлен и удалён (копия в бэкапе)"
fi
if systemctl list-unit-files pereval-doh.service >/dev/null 2>&1 || [[ -f $OLD_DOH_UNIT_DST || -f $OLD_DOH_DST ]]; then
	systemctl disable --now pereval-doh.service >/dev/null 2>&1 || true
	rm -f "$OLD_DOH_UNIT_DST" "$OLD_DOH_DST"
	FREE_DNS_NEED_RESTART=1
	say "устаревший pereval-doh.service остановлен и удалён (копия в бэкапе)"
fi

# --- локальный кеширующий dnsmasq на 127.0.0.1:53 (чистый форвардер для nginx) -
# Подмену доменов для клиентов делает pereval-free-dns (pro_dns.py --tier free), а этот dnsmasq
# не содержит ни одной address= и обслуживает только 127.0.0.1:53 для nginx.
if [[ -f $DNSMASQ_OLD ]]; then
	cp -a "$DNSMASQ_OLD" "$BACKUP/dnsmasq.d-dnsmasq-geoblock.conf"
	rm -f "$DNSMASQ_OLD"
	say "убрал устаревший $DNSMASQ_OLD (копия в бэкапе)"
fi
DNSMASQ_NEED_RESTART=0
if file_differs "$STAGE/cache-dnsmasq.conf" "$DNSMASQ_DST" || ! systemctl is-active --quiet dnsmasq.service; then
	DNSMASQ_NEED_RESTART=1
fi
install -m 0644 "$STAGE/cache-dnsmasq.conf" "$DNSMASQ_DST"
if ! dnsmasq --test 2>/tmp/dnsmasq-test.log; then
	cat /tmp/dnsmasq-test.log >&2
	restore
	fail "dnsmasq --test не прошёл, откатился на предыдущий конфиг"
fi
mkdir -p /etc/systemd/system/dnsmasq.service.d
cat >"$STAGE/dnsmasq-restart.conf" <<'DROPIN'
[Service]
Restart=always
RestartSec=2
DROPIN
if file_differs "$STAGE/dnsmasq-restart.conf" /etc/systemd/system/dnsmasq.service.d/pereval-restart.conf; then
	install -m 0644 "$STAGE/dnsmasq-restart.conf" /etc/systemd/system/dnsmasq.service.d/pereval-restart.conf
	systemctl daemon-reload
fi
systemctl enable dnsmasq.service >/dev/null 2>&1 || true
if [[ $DNSMASQ_NEED_RESTART -eq 1 ]]; then
	if ! systemctl restart dnsmasq.service; then
		journalctl -u dnsmasq.service -n 20 --no-pager >&2 || true
		restore
		fail "локальный кеширующий dnsmasq не поднялся"
	fi
	say "локальный кеширующий dnsmasq (127.0.0.1:53) запущен"
else
	say "локальный кеширующий dnsmasq без изменений — кеш сохранён"
fi
if ! grep -qE '^nameserver\s+[0-9]+' /etc/resolv.conf 2>/dev/null || grep -qE '^nameserver\s+127\.' /etc/resolv.conf 2>/dev/null; then
	rm -f /etc/resolv.conf
	printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' >/etc/resolv.conf
fi

# --- единый DNS-сервер (pereval-free-dns.service: pro_dns.py --tier free на Primary)
if [[ $NODE_ROLE == "primary" ]]; then
	install -m 0755 "$STAGE/pro_dns.py" "$FREE_DNS_DST"
	cat >"$STAGE/pereval-free-dns.service" <<UNIT
[Unit]
Description=Pereval Free unified DNS (DoH/DoT/Do53) and worker failover daemon
After=network-online.target nginx.service
Wants=network-online.target

[Service]
Type=simple
StateDirectory=pereval-free
StateDirectoryMode=0700
ExecStart=/usr/bin/python3 $FREE_DNS_DST --free-routes /var/lib/pereval-free/routes.json --tier free --no-cp --listen-ip $SERVER_IP --pro-domain $DOMAIN --policy-map $MAP_DIR/free-policy-map.json --cert $SSL_DIR/fullchain.pem --key $SSL_DIR/privkey.pem --doh-listen 127.0.0.1:8053 --upstream 1.1.1.1:53,8.8.8.8:53 --health-out $WEB_DIR/cluster-health.json --nginx-stream-out $MAP_DIR/nginx-workers-stream.conf --nginx-http-out $MAP_DIR/nginx-workers-http.conf
ExecReload=/bin/kill -HUP \$MAINPID
TimeoutStopSec=5
Restart=always
RestartSec=2
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
UNIT
	if file_differs "$STAGE/pereval-free-dns.service" "$FREE_DNS_UNIT_DST"; then
		FREE_DNS_NEED_RESTART=1
	fi
	install -m 0644 "$STAGE/pereval-free-dns.service" "$FREE_DNS_UNIT_DST"
else
	if systemctl list-unit-files pereval-free-dns.service >/dev/null 2>&1 || [[ -f $FREE_DNS_UNIT_DST ]]; then
		systemctl disable --now pereval-free-dns.service >/dev/null 2>&1 || true
		rm -f "$FREE_DNS_UNIT_DST" "$FREE_DNS_DST"
	fi
fi

# --- коллектор статистики (pereval-stats.service) -------------------------
install -m 0755 "$STAGE/stats_collector.py"   "$COLLECTOR_DST"
STATS_OUTPUT_OPT=""
if [[ $NODE_ROLE == "primary" ]]; then
	STATS_OUTPUT_OPT="--output $WEB_DIR/stats.json"
else
	rm -f "$WEB_DIR/stats.json" "$WEB_DIR/.stats.json.tmp"
fi
cat >"$STATS_UNIT_DST" <<UNIT
[Unit]
Description=Pereval lightweight nginx proxy usage collector
After=network.target nginx.service

[Service]
Type=simple
ExecStart=/usr/bin/python3 $COLLECTOR_DST --service-map $MAP_DIR/service-map.json --cluster-config $MAP_DIR/cluster-nodes.json --node-output $WEB_DIR/node-stats.json $STATS_OUTPUT_OPT --state-file $STATS_STATE_DIR/state.json --self-domain $DOMAIN --role $NODE_ROLE
TimeoutStopSec=5
Restart=always
RestartSec=5
Nice=10
IOSchedulingClass=idle

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$STATS_UNIT_DST"
/usr/bin/python3 "$COLLECTOR_DST" \
	--service-map "$MAP_DIR/service-map.json" \
	--cluster-config "$MAP_DIR/cluster-nodes.json" \
	--node-output "$WEB_DIR/node-stats.json" \
	$STATS_OUTPUT_OPT \
	--state-file "$STATS_STATE_DIR/state.json" \
	--self-domain "$DOMAIN" \
	--role "$NODE_ROLE" \
	--once || true

# --- устаревший сервис заявок (pereval-leads) — переехал на сайт -----------
if systemctl list-unit-files pereval-leads.service >/dev/null 2>&1 || [[ -f $LEADS_UNIT_DST ]]; then
	systemctl disable --now pereval-leads.service >/dev/null 2>&1 || true
	rm -f "$LEADS_UNIT_DST" "$LEADS_DST"
	say "pereval-leads.service удалён (заявки принимает сайт)"
fi

if ! nginx -t 2>/tmp/nginx-test.log; then
	cat /tmp/nginx-test.log >&2
	restore
	fail "nginx -t не прошёл, откатился на предыдущий конфиг"
fi
say "синтаксис nginx в порядке"

# --- перезапуск -----------------------------------------------------------
if systemctl is-active --quiet nginx; then
	if [[ $NODE_ROLE == "primary" ]] && ss -tlnp "sport = :853" 2>/dev/null | grep -q nginx; then
		if ! systemctl restart nginx; then
			journalctl -u nginx -n 20 --no-pager >&2 || true
			restore
			fail "nginx не перезапустился для освобождения порта :853"
		fi
		say "nginx перезапущен (освобождён порт :853 для pro_dns)"
	elif ! systemctl reload nginx; then
		journalctl -u nginx -n 20 --no-pager >&2 || true
		restore
		fail "nginx не перезагрузился"
	else
		say "nginx перезагружен"
	fi
else
	if ! systemctl restart nginx; then
		journalctl -u nginx -n 20 --no-pager >&2 || true
		restore
		fail "nginx не поднялся"
	fi
	say "nginx запущен"
fi

systemctl daemon-reload
if [[ $NODE_ROLE == "primary" ]]; then
	systemctl enable pereval-free-dns.service >/dev/null 2>&1 || true
	if [[ $FREE_DNS_NEED_RESTART -eq 0 ]] && systemctl is-active --quiet pereval-free-dns.service; then
		if ! systemctl reload pereval-free-dns.service; then
			journalctl -u pereval-free-dns.service -n 20 --no-pager >&2 || true
			restore
			fail "pereval-free-dns.service не перезагрузился по SIGHUP"
		fi
		say "единый DNS-сервер pereval-free-dns перезагружен по SIGHUP без простоя"
	else
		if ! systemctl restart pereval-free-dns.service; then
			journalctl -u pereval-free-dns.service -n 20 --no-pager >&2 || true
			restore
			fail "pereval-free-dns.service не поднялся"
		fi
		say "единый DNS-сервер pereval-free-dns (pro_dns --tier free) перезапущен"
	fi
fi

systemctl enable pereval-stats.service >/dev/null 2>&1 || true
if ! systemctl restart pereval-stats.service; then
	journalctl -u pereval-stats.service -n 20 --no-pager >&2 || true
	restore
	fail "pereval-stats.service не поднялся"
fi
say "коллектор статистики pereval-stats перезапущен"

# --- единый TLS-сертификат с control plane (только на Primary) ---------------
# Один wildcard на всю инфраструктуру выпускается на pereval.top и раздаётся
# через /api/internal/v1/node/cert. Secret ноды — FREE_PRIMARY_SECRET → node.env.
if [[ $NODE_ROLE != "primary" ]]; then
	say "узел с ролью worker — TLS не терминирует, сертификат не нужен"
else
	# certbot этой ноды больше не нужен: его lineage заменяет единый сертификат
	if systemctl list-unit-files certbot.timer >/dev/null 2>&1; then
		systemctl disable --now certbot.timer >/dev/null 2>&1 || true
	fi
	rm -f /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh

	mkdir -p "$ETC_DIR"; chmod 0750 "$ETC_DIR"
	if [[ -f "$STAGE/node.env" ]]; then
		install -m 0640 "$STAGE/node.env" "$NODE_ENV_DST"
		say "обновлён $NODE_ENV_DST"
	elif [[ ! -f "$NODE_ENV_DST" ]]; then
		cat >"$NODE_ENV_DST" <<ENVEOF
CP_ORIGIN=${CP_ORIGIN:-https://pereval.top}
NODE_SECRET=
ENVEOF
		chmod 0640 "$NODE_ENV_DST"
		say "создан шаблон $NODE_ENV_DST — впишите NODE_SECRET (web: pnpm admin node add primary free_primary $SERVER_IP)"
	fi

	install -m 0755 "$STAGE/cert_sync.py" "$CERT_SYNC_DST"
	EXPECT_ARGS=""
	for d in $FREE_DOMAINS; do EXPECT_ARGS="$EXPECT_ARGS --expect $d"; done
	cat >"$CERT_SYNC_UNIT" <<UNIT
[Unit]
Description=Pereval: fetch the shared TLS certificate from control plane
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=$NODE_ENV_DST
ExecStart=/usr/bin/python3 $CERT_SYNC_DST --out-dir $SSL_DIR --key-mode 0600$EXPECT_ARGS --reload 'nginx -t && systemctl reload nginx' --reload 'systemctl kill -s HUP pereval-free-dns.service || true'
UNIT
	cat >"$CERT_SYNC_TIMER" <<UNIT
[Unit]
Description=Pereval: hourly TLS certificate sync with control plane

[Timer]
OnBootSec=2min
OnUnitActiveSec=1h
RandomizedDelaySec=10min
Unit=pereval-cert-sync.service

[Install]
WantedBy=timers.target
UNIT
	systemctl daemon-reload
	systemctl enable --now pereval-cert-sync.timer >/dev/null 2>&1 || true
	if grep -qE '^NODE_SECRET=.+' "$NODE_ENV_DST"; then
		if systemctl start pereval-cert-sync.service; then
			say "сертификат синхронизирован с control plane ($(python3 -c "import json;print(json.load(open('$SSL_DIR/.cert-sync.json'))['not_after'])" 2>/dev/null || echo 'без изменений'))"
		else
			say "ВНИМАНИЕ: cert_sync не смог получить сертификат (journalctl -u pereval-cert-sync); работает текущий"
		fi
	else
		say "ВНИМАНИЕ: NODE_SECRET пуст — боевой сертификат не получен. Выпустите единый сертификат на CP (web/deploy/issue-cert.sh) и задайте FREE_PRIMARY_SECRET"
	fi
fi

# --- проверка результата --------------------------------------------------
EXPECTED_UNITS=(dnsmasq nginx pereval-stats)
if [[ $NODE_ROLE == "primary" ]]; then
	EXPECTED_UNITS+=(pereval-free-dns)
fi
wait_for_services "${EXPECTED_UNITS[@]}" || { restore; fail "сервисы не запустились за 30 с"; }
if command -v dig >/dev/null 2>&1; then
	cache_ip=$(dig +short +time=2 +tries=1 @127.0.0.1 cloudflare.com A 2>/dev/null | head -1)
	if [[ -n $cache_ip ]]; then
		say "проверка локального резолвера 127.0.0.1:53 -> cloudflare.com = $cache_ip"
	else
		say "ВНИМАНИЕ: локальный резолвер 127.0.0.1:53 не ответил на тестовый запрос"
	fi
fi

if [[ $NODE_ROLE == "primary" ]]; then
	got=""
	if command -v dig >/dev/null 2>&1; then
		got=$(dig +short +time=3 +tries=1 @"$SERVER_IP" claude.ai 2>/dev/null | head -1)
	elif command -v kdig >/dev/null 2>&1; then
		got=$(kdig +short @"$SERVER_IP" claude.ai 2>/dev/null | head -1)
	fi
	if [[ -z $got ]]; then
		say "проверить подмену нечем — поставьте dnsutils: apt install -y dnsutils"
	else
		say "проверка: claude.ai -> $got, подмена работает"
	fi
	CHECK_PORTS=(53 80 443 853 8053)
else
	CHECK_PORTS=(80 443)
fi
for port in "${CHECK_PORTS[@]}"; do
	if ss -tlnH "sport = :$port" | grep -q .; then
		say "порт $port слушается"
	else
		say "ВНИМАНИЕ: на порту $port никто не слушает"
	fi
done

# --- чистка старых бэкапов, оставляем последние 10 ------------------------
{ ls -1dt /var/backups/geoblock/*/ 2>/dev/null | tail -n +11 | xargs -r rm -rf; } || true

exit 0
REMOTE

	cat >"$LOCAL_STAGE/apply-pro.sh" <<'REMOTEPRO'
#!/usr/bin/env bash
# Установка Pro-ноды: pro-dns (DNS-нода Перевал Pro) или pro-worker (прокси-воркер с nftables-ACL).
set -euo pipefail

STAGE="$1"; STAMP="$2"; SERVER_IP="$3"; PRO_DOMAIN="$4"; NODE_ROLE="$5"; PRO_DNS_IP="$6"; TRUSTED_IPS="${7:-}"; CP_ORIGIN="${8:-}"; TRANSPORT="${9:-}"; PEER="${10:-}"
source "$STAGE/wait-for-services.sh"
BACKUP="/var/backups/pereval-pro/$STAMP"
LIB_DIR="/usr/local/lib/pereval"
ETC_DIR="/etc/pereval"
SSL_DIR="/etc/pereval/ssl"
NODE_ENV_DST="/etc/pereval/node.env"
MAP_DIR="/etc/nginx/geoblock"
NGINX_DST="/etc/nginx/nginx.conf"
WEB_DIR="/var/www/pereval-pro"
GEO_WEB_DIR="/var/www/geoblock"
SYSCTL_DST="/etc/sysctl.d/99-geoblock-highload.conf"
PRO_DNS_DST="/usr/local/bin/pereval-pro-dns.py"
PRO_DNS_UNIT="/etc/systemd/system/pereval-pro-dns.service"
PRO_DNS_STATE="/var/lib/pereval-pro-dns"
AGENT_DST="/usr/local/bin/pereval-pro-agent.py"
AGENT_UNIT="/etc/systemd/system/pereval-pro-agent.service"
SUPERCELL_DST="/usr/local/bin/pereval-supercell-proxy.py"
SUPERCELL_UNIT="/etc/systemd/system/pereval-supercell.service"
SUPERCELL_STATE_DIR="/var/lib/pereval-supercell"
COLLECTOR_DST="/usr/local/bin/pereval-stats-collector.py"
STATS_UNIT_DST="/etc/systemd/system/pereval-stats.service"
STATS_STATE_DIR="/var/lib/pereval-stats"
CERT_SYNC_DST="/usr/local/bin/pereval-cert-sync.py"
CERT_SYNC_UNIT="/etc/systemd/system/pereval-cert-sync.service"
CERT_SYNC_TIMER="/etc/systemd/system/pereval-cert-sync.timer"

say()  { printf '    %s\n' "$*"; }
fail() { printf 'ошибка на сервере (%s): %s\n' "$SERVER_IP" "$*" >&2; exit 1; }

mkdir -p "$BACKUP" "$ETC_DIR" "$SSL_DIR" "$LIB_DIR" "$MAP_DIR" "$WEB_DIR/.well-known/acme-challenge" "$GEO_WEB_DIR" "$STATS_STATE_DIR" /etc/sysctl.d
chmod 0750 "$ETC_DIR"

backup_one() { [[ -f $1 ]] && cp -a "$1" "$BACKUP/$2" || true; }
backup_one "$NGINX_DST" nginx.conf
backup_one /etc/dnsmasq.conf dnsmasq.conf
backup_one "$NODE_ENV_DST" node.env
backup_one "$MAP_DIR/nginx-sni-allow.map" nginx-sni-allow.map
backup_one "$MAP_DIR/nginx-host-allow.map" nginx-host-allow.map

restore() {
	printf 'откатываю изменения\n' >&2
	[[ -f "$BACKUP/nginx.conf" ]] && cp -a "$BACKUP/nginx.conf" "$NGINX_DST"
	[[ -f "$BACKUP/dnsmasq.conf" ]] && cp -a "$BACKUP/dnsmasq.conf" /etc/dnsmasq.conf
	[[ -f "$BACKUP/nginx-sni-allow.map" ]] && cp -a "$BACKUP/nginx-sni-allow.map" "$MAP_DIR/nginx-sni-allow.map"
	[[ -f "$BACKUP/nginx-host-allow.map" ]] && cp -a "$BACKUP/nginx-host-allow.map" "$MAP_DIR/nginx-host-allow.map"
	if [[ $NODE_ROLE == "pro-worker" && -f "$BACKUP/dnsmasq.conf" ]]; then
		systemctl restart dnsmasq.service 2>/dev/null || true
	fi
	systemctl reload nginx 2>/dev/null || systemctl restart nginx 2>/dev/null || true
}

# --- sysctl (как на Free-узлах) ----------------------------------------------
cat >"$SYSCTL_DST" <<'SYSCTL'
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.ipv4.ip_local_port_range = 10240 65535
net.ipv4.tcp_tw_reuse = 1
net.ipv4.tcp_fin_timeout = 15
net.core.somaxconn = 16384
net.core.netdev_max_backlog = 16384
net.ipv4.tcp_max_syn_backlog = 16384
net.netfilter.nf_conntrack_max = 262144
net.ipv4.tcp_keepalive_time = 300
net.ipv4.tcp_keepalive_intvl = 30
net.ipv4.tcp_keepalive_probes = 3
SYSCTL
sysctl -e -p "$SYSCTL_DST" >/dev/null 2>&1 || true

# --- общие модули ------------------------------------------------------------
file_differs() { [[ ! -f "$2" ]] || ! cmp -s "$1" "$2"; }
LIB_CHANGED=0
if file_differs "$STAGE/poolrouting.py" "$LIB_DIR/poolrouting.py" \
	|| file_differs "$STAGE/dnscommon.py" "$LIB_DIR/dnscommon.py" \
	|| file_differs "$STAGE/healthcheck.py" "$LIB_DIR/healthcheck.py"; then
	LIB_CHANGED=1
fi
install -m 0644 "$STAGE/poolrouting.py" "$LIB_DIR/poolrouting.py"
install -m 0644 "$STAGE/dnscommon.py"   "$LIB_DIR/dnscommon.py"
install -m 0644 "$STAGE/healthcheck.py" "$LIB_DIR/healthcheck.py"

# --- node.env (секрет ноды для control plane) ---------------------------------
ENV_CHANGED=0
if [[ -f "$STAGE/node.env" ]]; then
	if file_differs "$STAGE/node.env" "$NODE_ENV_DST"; then
		ENV_CHANGED=1
	fi
	install -m 0640 "$STAGE/node.env" "$NODE_ENV_DST"
	say "обновлён $NODE_ENV_DST"
elif [[ ! -f "$NODE_ENV_DST" ]]; then
	ENV_CHANGED=1
	cat >"$NODE_ENV_DST" <<ENVEOF
CP_ORIGIN=${CP_ORIGIN:-https://pereval.top}
NODE_SECRET=
PRO_DNS_IP=$PRO_DNS_IP
PRO_DOMAIN=$PRO_DOMAIN
TRUSTED_IPS=$TRUSTED_IPS
ENVEOF
	chmod 0640 "$NODE_ENV_DST"
	say "создан шаблон $NODE_ENV_DST — впишите NODE_SECRET (web: pnpm admin node add ...)"
fi

if [[ $NODE_ROLE == "pro-dns" ]]; then
	for f in pro-dns-nginx.conf cache-dnsmasq.conf pro-policy-map.json pro-nodes.json pro_dns.py cert_sync.py; do
		[[ -s "$STAGE/$f" ]] || fail "файл $f не доехал"
	done
	id -u pereval-dns >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin pereval-dns
	mkdir -p "$PRO_DNS_STATE"; chown pereval-dns:pereval-dns "$PRO_DNS_STATE"
	chgrp pereval-dns "$ETC_DIR" "$NODE_ENV_DST" 2>/dev/null || true
	PRO_DNS_NEED_RESTART=$(( LIB_CHANGED || ENV_CHANGED ))
	if file_differs "$STAGE/pro_dns.py" "$PRO_DNS_DST"; then
		PRO_DNS_NEED_RESTART=1
	fi
	install -m 0644 "$STAGE/pro-policy-map.json" "$ETC_DIR/pro-policy-map.json"
	install -m 0644 "$STAGE/pro-nodes.json"      "$ETC_DIR/pro-nodes.json"
	install -m 0755 "$STAGE/pro_dns.py"          "$PRO_DNS_DST"

	if [[ $TRANSPORT == backup ]]; then
		# На резервной ноде собственный публичный сертификат, без ключа сайта.
		systemctl disable --now pereval-cert-sync.timer >/dev/null 2>&1 || true
		openssl x509 -in "$SSL_DIR/fullchain.pem" -checkend 86400 -noout || fail "нужен сертификат резервного DNS"
		openssl verify -purpose sslserver -untrusted "$SSL_DIR/fullchain.pem" "$SSL_DIR/fullchain.pem" || fail "недоверенная цепочка резервного DNS"
		for host in "$PRO_DOMAIN" "token.$PRO_DOMAIN" "$PEER"; do
			openssl x509 -in "$SSL_DIR/fullchain.pem" -noout -checkhost "$host" | grep -q 'does match' || fail "сертификат не покрывает $host"
		done
		chgrp pereval-dns "$SSL_DIR/privkey.pem" "$SSL_DIR/fullchain.pem"
		chmod 0640 "$SSL_DIR/privkey.pem"
		chgrp pereval-dns "$SSL_DIR"; chmod 0750 "$SSL_DIR"
	else
	# сертификат: единый wildcard с control plane (cert_sync по таймеру); пока его нет — самоподписанный
	rm -f /etc/letsencrypt/renewal-hooks/deploy/pereval-pro-dns.sh
	systemctl disable --now certbot.timer >/dev/null 2>&1 || true
	if [[ ! -f "$SSL_DIR/fullchain.pem" || ! -f "$SSL_DIR/privkey.pem" ]]; then
		openssl req -x509 -nodes -newkey rsa:2048 -days 3650 -subj "/CN=$PRO_DOMAIN" \
			-addext "subjectAltName=DNS:$PRO_DOMAIN,DNS:*.$PRO_DOMAIN" \
			-keyout "$SSL_DIR/privkey.pem" -out "$SSL_DIR/fullchain.pem" >/dev/null 2>&1
		say "создан временный самоподписанный сертификат для $PRO_DOMAIN"
	fi
	chgrp pereval-dns "$SSL_DIR/privkey.pem" "$SSL_DIR/fullchain.pem" 2>/dev/null || true
	chmod 0640 "$SSL_DIR/privkey.pem"; chmod 0644 "$SSL_DIR/fullchain.pem"
	install -m 0755 "$STAGE/cert_sync.py" "$CERT_SYNC_DST"
	cat >"$CERT_SYNC_UNIT" <<UNIT
[Unit]
Description=Pereval: fetch the shared TLS certificate from control plane
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=$NODE_ENV_DST
ExecStart=/usr/bin/python3 $CERT_SYNC_DST --out-dir $SSL_DIR --group pereval-dns --key-mode 0640 --expect $PRO_DOMAIN --expect token.$PRO_DOMAIN --reload 'nginx -t && systemctl reload nginx' --reload 'systemctl kill -s HUP pereval-pro-dns.service || true'
UNIT
	cat >"$CERT_SYNC_TIMER" <<UNIT
[Unit]
Description=Pereval: hourly TLS certificate sync with control plane

[Timer]
OnBootSec=2min
OnUnitActiveSec=1h
RandomizedDelaySec=10min
Unit=pereval-cert-sync.service

[Install]
WantedBy=timers.target
UNIT
	systemctl daemon-reload
	systemctl enable --now pereval-cert-sync.timer >/dev/null 2>&1 || true
	# первая синхронизация — до запуска nginx/pro_dns, чтобы DoT/DoH сразу поднялись с боевым сертификатом
	if grep -qE '^NODE_SECRET=.+' "$NODE_ENV_DST"; then
		if python3 "$CERT_SYNC_DST" --out-dir "$SSL_DIR" --group pereval-dns --key-mode 0640 --expect "$PRO_DOMAIN" --expect "token.$PRO_DOMAIN" \
			--cp-origin "$(sed -n 's/^CP_ORIGIN=//p' "$NODE_ENV_DST" | head -1)" --node-secret "$(sed -n 's/^NODE_SECRET=//p' "$NODE_ENV_DST" | head -1)"; then
			say "сертификат синхронизирован с control plane"
		else
			say "ВНИМАНИЕ: cert_sync не смог получить сертификат с control plane — работает текущий"
		fi
	else
		say "ВНИМАНИЕ: NODE_SECRET пуст — боевой сертификат не получен (web/deploy/issue-cert.sh на CP, затем PRO_DNS_SECRET)"
	fi

	fi

	# отключение локального dnsmasq (кеширование выполняется внутри pro_dns.py)
	if systemctl list-unit-files dnsmasq.service >/dev/null 2>&1; then
		systemctl disable --now dnsmasq.service >/dev/null 2>&1 || true
	fi
	pkill -9 -x dnsmasq >/dev/null 2>&1 || true
	rm -f /etc/dnsmasq.d/dnsmasq-geoblock.conf
	if ! grep -qE '^nameserver\s+[0-9]+' /etc/resolv.conf 2>/dev/null || grep -qE '^nameserver\s+127\.' /etc/resolv.conf 2>/dev/null; then
		rm -f /etc/resolv.conf
		printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' >/etc/resolv.conf
	fi

	# nginx (DoH за TLS)
	install -m 0644 "$STAGE/pro-dns-nginx.conf" "$NGINX_DST"
	nginx -t 2>/tmp/nginx-test.log || { cat /tmp/nginx-test.log >&2; restore; fail "nginx -t не прошёл"; }
	systemctl enable nginx >/dev/null 2>&1 || true
	systemctl reload nginx 2>/dev/null || systemctl restart nginx || { restore; fail "nginx не поднялся"; }

	cat >"$STAGE/pereval-pro-dns.service" <<UNIT
[Unit]
Description=Pereval Pro personal DNS (DoH/DoT/Do53) daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=pereval-dns
Group=pereval-dns
EnvironmentFile=$NODE_ENV_DST
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ExecStart=/usr/bin/python3 $PRO_DNS_DST --tier pro --route-cache $PRO_DNS_STATE/routes.json --listen-ip $PRO_DNS_IP --pro-domain $PRO_DOMAIN --policy-map $ETC_DIR/pro-policy-map.json --policy-cache $PRO_DNS_STATE/policy-cache.json --cert $SSL_DIR/fullchain.pem --key $SSL_DIR/privkey.pem --doh-listen 127.0.0.1:8057 --upstream 1.1.1.1:53,8.8.8.8:53 --answer-ttl 30 --health-out $WEB_DIR/pro-health.json
ExecReload=/bin/kill -HUP \$MAINPID
TimeoutStopSec=5
StateDirectory=pereval-pro-dns
StateDirectoryMode=0700
ReadWritePaths=$WEB_DIR
Restart=always
RestartSec=2
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
UNIT
	if file_differs "$STAGE/pereval-pro-dns.service" "$PRO_DNS_UNIT"; then
		PRO_DNS_NEED_RESTART=1
	fi
	install -m 0644 "$STAGE/pereval-pro-dns.service" "$PRO_DNS_UNIT"
	chown -R pereval-dns:pereval-dns "$WEB_DIR"
	systemctl daemon-reload
	systemctl enable pereval-pro-dns.service >/dev/null 2>&1 || true
	if [[ $PRO_DNS_NEED_RESTART -eq 0 ]] && systemctl is-active --quiet pereval-pro-dns.service; then
		systemctl reload pereval-pro-dns.service || { journalctl -u pereval-pro-dns -n 30 --no-pager >&2 || true; fail "pereval-pro-dns не перезагрузился по SIGHUP"; }
		say "pereval-pro-dns перезагружен по SIGHUP без простоя"
	else
		systemctl restart pereval-pro-dns.service || { journalctl -u pereval-pro-dns -n 30 --no-pager >&2 || true; fail "pereval-pro-dns не поднялся"; }
		say "pereval-pro-dns перезапущен"
	fi

	wait_for_services nginx pereval-pro-dns || fail "сервисы не запустились за 30 с"
	for port in 53 853 443 8057; do
		if ss -tlnH "sport = :$port" | grep -q .; then say "порт $port слушается"; else say "ВНИМАНИЕ: порт $port не слушается"; fi
	done
	if command -v dig >/dev/null 2>&1; then
		rc=$(dig +time=2 +tries=1 @"$PRO_DNS_IP" claude.ai 2>/dev/null | sed -n 's/.*status: \([A-Z]*\).*/\1/p' | head -1)
		say "проверка: запрос с неизвестного IP -> ${rc:-нет ответа} (ожидается REFUSED)"
	fi

elif [[ $NODE_ROLE == "pro-worker" ]]; then
	for f in pro-worker-nginx.conf cache-dnsmasq.conf pro-nginx-sni-allow.map pro-nginx-host-allow.map pro-service-map.json pro-nodes.json pro_node_agent.py supercell_proxy.py stats_collector.py; do
		[[ -s "$STAGE/$f" ]] || fail "файл $f не доехал"
	done
	PROBE_ARGS=--probe-windows
	MIRROR_ARGS=()
	if [[ $TRANSPORT == exit ]]; then MIRROR_ARGS=(--mirror-ip "$PEER"); fi
	if [[ $TRANSPORT == mirror ]]; then
		PROBE_ARGS=""
		for unit in pereval-supercell pereval-stats; do
			if systemctl is-active --quiet "$unit"; then systemctl disable --now "$unit"; fi
		done
	fi
	if [[ $TRANSPORT == mirror || $TRANSPORT == exit ]]; then
		purpose=sslserver
		[[ $TRANSPORT != mirror ]] || purpose=sslclient
		openssl verify -purpose "$purpose" -CAfile "$ETC_DIR/mtls/ca.pem" "$ETC_DIR/mtls/node.pem" || fail "ошибка mTLS пары $PEER"
		openssl x509 -noout -checkend 86400 -in "$ETC_DIR/mtls/node.pem" || fail "обновите mTLS пары $PEER"
	fi
	# локальный кеширующий dnsmasq на 127.0.0.1:53 (поднимаем ДО nginx reload)
	rm -f /etc/dnsmasq.d/dnsmasq-geoblock.conf
	DNSMASQ_NEED_RESTART=0
	if file_differs "$STAGE/cache-dnsmasq.conf" /etc/dnsmasq.conf || ! systemctl is-active --quiet dnsmasq.service; then
		DNSMASQ_NEED_RESTART=1
	fi
	install -m 0644 "$STAGE/cache-dnsmasq.conf" /etc/dnsmasq.conf
	dnsmasq --test 2>/tmp/dnsmasq-test.log || { cat /tmp/dnsmasq-test.log >&2; restore; fail "dnsmasq --test не прошёл"; }
	mkdir -p /etc/systemd/system/dnsmasq.service.d
	cat >"$STAGE/dnsmasq-restart.conf" <<'DROPIN'
[Service]
Restart=always
RestartSec=2
DROPIN
	if file_differs "$STAGE/dnsmasq-restart.conf" /etc/systemd/system/dnsmasq.service.d/pereval-restart.conf; then
		install -m 0644 "$STAGE/dnsmasq-restart.conf" /etc/systemd/system/dnsmasq.service.d/pereval-restart.conf
		systemctl daemon-reload
	fi
	systemctl enable dnsmasq.service >/dev/null 2>&1 || true
	if [[ $DNSMASQ_NEED_RESTART -eq 1 ]]; then
		systemctl restart dnsmasq.service || { journalctl -u dnsmasq.service -n 20 --no-pager >&2 || true; restore; fail "локальный кеширующий dnsmasq не поднялся"; }
		say "локальный кеширующий dnsmasq (127.0.0.1:53) запущен"
	else
		say "локальный кеширующий dnsmasq без изменений — кеш сохранён"
	fi
	install -m 0644 "$STAGE/pro-nginx-sni-allow.map"  "$MAP_DIR/nginx-sni-allow.map"
	install -m 0644 "$STAGE/pro-nginx-host-allow.map" "$MAP_DIR/nginx-host-allow.map"
	for pm in "$STAGE"/pro-nginx-sni-allow.*.map "$STAGE"/pro-nginx-host-allow.*.map; do
		[[ -f $pm ]] && install -m 0644 "$pm" "$MAP_DIR/$(basename "${pm#pro-}")"
	done
	install -m 0644 "$STAGE/pro-service-map.json" "$MAP_DIR/service-map.json"
	# карты доп. доменов (Dedicated) — агент заполняет их сам; пустые нужны для nginx -t
	[[ -f "$MAP_DIR/extra-sni-allow.map" ]]  || : >"$MAP_DIR/extra-sni-allow.map"
	[[ -f "$MAP_DIR/extra-host-allow.map" ]] || : >"$MAP_DIR/extra-host-allow.map"
	# cluster-nodes.json для stats_collector: primary = DNS-нода Pro, воркеры = Pro-воркеры
	python3 - "$STAGE/pro-nodes.json" "$MAP_DIR/cluster-nodes.json" <<'PYC'
import json, sys
pro = json.load(open(sys.argv[1], encoding="utf-8"))
out = {"primary": pro.get("dns_ip"), "domain": pro.get("domain"), "include_primary_in_dns": False,
       "probe_sni": pro.get("probe_sni") or "claude.ai", "pools": pro.get("pools") or {},
       "workers": [{k: w.get(k) for k in ("ip", "name", "weight", "pools")} for w in pro.get("workers") or []],
       "check_domain": pro.get("check_domain"),
       # На выходе PROXY protocol восстанавливает IP резервного DNS и для проверок через зеркало.
       "ignore_ips": [ip for ip in (pro.get("dns_ip"), pro.get("cp_ip"), (pro.get("backup") or {}).get("dns_ip")) if ip]}
json.dump(out, open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False, indent=2)
PYC
	# Apply the guard on 9443 before nginx can bind it. Upgrade in one nft
	# transaction, preserving pro_clients and closing any old probe window.
	mkdir -p /etc/nftables.d
	python3 "$STAGE/pro_node_agent.py" --trusted-ips "$TRUSTED_IPS" "${MIRROR_ARGS[@]}" --print-firewall >"$STAGE/pereval-pro.nft"
	nft -c -f "$STAGE/pereval-pro.nft" || fail "не удалось проверить nftables"
	python3 "$STAGE/pro_node_agent.py" --trusted-ips "$TRUSTED_IPS" "${MIRROR_ARGS[@]}" --no-cp || fail "не удалось обновить nftables"
	install -m 0644 "$STAGE/pereval-pro.nft" /etc/nftables.d/pereval-pro.nft
	if ! grep -q 'nftables.d/pereval-pro.nft' /etc/nftables.conf 2>/dev/null; then
		printf '\ninclude "/etc/nftables.d/pereval-pro.nft"\n' >>/etc/nftables.conf
	fi
	systemctl enable nftables >/dev/null 2>&1 || true
	if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
		ufw allow 80/tcp >/dev/null 2>&1 || true
		ufw allow 443/tcp >/dev/null 2>&1 || true
		ufw allow 9339/tcp >/dev/null 2>&1 || true
		if [[ $TRANSPORT == exit ]]; then
			for port in 13080 13443 19339; do ufw allow from "$PEER" to any port "$port" proto tcp; done
		fi
		# Permit only DNAT from external 443 in UFW, never direct 9443.
		PROBE_RULE="-A ufw-before-input -p tcp --dport 9443 -m conntrack --ctstate DNAT --ctorigdstport 443 -j ACCEPT"
		if ! grep -Fxq -- "$PROBE_RULE" /etc/ufw/before.rules; then
			sed "/^\*filter$/,/^COMMIT$/ { /^COMMIT$/i\\$PROBE_RULE
			}" /etc/ufw/before.rules >"$STAGE/ufw-before.rules"
			grep -Fxq -- "$PROBE_RULE" "$STAGE/ufw-before.rules" || fail "нет секции filter в ufw"
			iptables-restore --test <"$STAGE/ufw-before.rules"
			cat "$STAGE/ufw-before.rules" >/etc/ufw/before.rules
			ufw reload
		fi
	fi
	say "nftables: таблица pereval_pro применена"
	install -m 0644 "$STAGE/pro-worker-nginx.conf" "$NGINX_DST"
	nginx -t 2>/tmp/nginx-test.log || { cat /tmp/nginx-test.log >&2; restore; fail "nginx -t не прошёл"; }
	systemctl enable nginx >/dev/null 2>&1 || true
	systemctl reload nginx 2>/dev/null || systemctl restart nginx || { restore; fail "nginx не поднялся"; }

	id -u pereval-supercell >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin pereval-supercell
	mkdir -p "$SUPERCELL_STATE_DIR"
	chown pereval-supercell:pereval-supercell "$SUPERCELL_STATE_DIR"
	SUPERCELL_NEED_RESTART=0
	if file_differs "$STAGE/supercell_proxy.py" "$SUPERCELL_DST"; then
		SUPERCELL_NEED_RESTART=1
	fi
	install -m 0755 "$STAGE/supercell_proxy.py" "$SUPERCELL_DST"
	cat >"$STAGE/pereval-supercell.service" <<UNIT
[Unit]
Description=Pereval Pro Supercell TCP/9339 game relay daemon
After=network-online.target nftables.service
Wants=network-online.target

[Service]
Type=simple
User=pereval-supercell
Group=pereval-supercell
NoNewPrivileges=yes
ExecStart=/usr/bin/python3 $SUPERCELL_DST --state-file $SUPERCELL_STATE_DIR/signatures.json
ExecReload=/bin/kill -HUP \$MAINPID
TimeoutStopSec=5
StateDirectory=pereval-supercell
Restart=always
RestartSec=2
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
UNIT
	if file_differs "$STAGE/pereval-supercell.service" "$SUPERCELL_UNIT"; then
		SUPERCELL_NEED_RESTART=1
	fi
	install -m 0644 "$STAGE/pereval-supercell.service" "$SUPERCELL_UNIT"

	AGENT_NEED_RESTART=$(( LIB_CHANGED || ENV_CHANGED ))
	if file_differs "$STAGE/pro_node_agent.py" "$AGENT_DST"; then
		AGENT_NEED_RESTART=1
	fi
	install -m 0755 "$STAGE/pro_node_agent.py" "$AGENT_DST"
	cat >"$STAGE/pereval-pro-agent.service" <<UNIT
[Unit]
Description=Pereval Pro worker agent (nftables ACL sync with control plane)
After=network-online.target nftables.service nginx.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$NODE_ENV_DST
ExecStart=/usr/bin/python3 $AGENT_DST $PROBE_ARGS ${MIRROR_ARGS[*]}
TimeoutStopSec=5
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
	if file_differs "$STAGE/pereval-pro-agent.service" "$AGENT_UNIT"; then
		AGENT_NEED_RESTART=1
	fi
	install -m 0644 "$STAGE/pereval-pro-agent.service" "$AGENT_UNIT"
	install -m 0755 "$STAGE/stats_collector.py" "$COLLECTOR_DST"
	rm -f "$GEO_WEB_DIR/stats.json" "$GEO_WEB_DIR/.stats.json.tmp"
	cat >"$STATS_UNIT_DST" <<UNIT
[Unit]
Description=Pereval lightweight nginx proxy usage collector
After=network.target nginx.service

[Service]
Type=simple
ExecStart=/usr/bin/python3 $COLLECTOR_DST --service-map $MAP_DIR/service-map.json --cluster-config $MAP_DIR/cluster-nodes.json --node-output $GEO_WEB_DIR/node-stats.json --state-file $STATS_STATE_DIR/state.json --self-domain $PRO_DOMAIN --role worker
TimeoutStopSec=5
Restart=always
RestartSec=5
Nice=10
IOSchedulingClass=idle

[Install]
WantedBy=multi-user.target
UNIT
	systemctl daemon-reload
	systemctl enable pereval-pro-agent.service
	if [[ $TRANSPORT != mirror ]]; then
		systemctl enable pereval-stats.service pereval-supercell.service >/dev/null 2>&1 || true
		if [[ $SUPERCELL_NEED_RESTART -eq 0 ]] && systemctl is-active --quiet pereval-supercell.service; then
			say "pereval-supercell без изменений — оставлен работать без разрыва сессий"
		else
			systemctl restart pereval-supercell.service || { journalctl -u pereval-supercell -n 20 --no-pager >&2 || true; fail "pereval-supercell не поднялся"; }
			say "pereval-supercell перезапущен"
		fi
		systemctl restart pereval-stats.service || { journalctl -u pereval-stats -n 20 --no-pager >&2 || true; fail "pereval-stats не поднялся"; }
	fi
	if [[ $AGENT_NEED_RESTART -eq 0 ]] && systemctl is-active --quiet pereval-pro-agent.service; then
		say "pereval-pro-agent без изменений — оставлен работать"
	else
		systemctl restart pereval-pro-agent.service || { journalctl -u pereval-pro-agent -n 30 --no-pager >&2 || true; fail "pereval-pro-agent не поднялся"; }
		say "pereval-pro-agent перезапущен"
	fi
	units=(dnsmasq nginx pereval-pro-agent)
	if [[ $TRANSPORT != mirror ]]; then units+=(pereval-stats pereval-supercell); fi
	wait_for_services "${units[@]}" || fail "сервисы не запустились за 30 с"
	if command -v dig >/dev/null 2>&1; then
		cache_ip=$(dig +short +time=2 +tries=1 @127.0.0.1 cloudflare.com A 2>/dev/null | head -1)
		if [[ -n $cache_ip ]]; then
			say "проверка локального резолвера 127.0.0.1:53 -> cloudflare.com = $cache_ip"
		else
			say "ВНИМАНИЕ: локальный резолвер 127.0.0.1:53 не ответил на тестовый запрос"
		fi
	fi
	for port in 80 443 9339; do
		if ss -tlnH "sport = :$port" | grep -q .; then say "порт $port слушается (доступ ограничен nftables)"; else say "ВНИМАНИЕ: порт $port не слушается"; fi
	done
	say "nft set pro_clients: $(nft -j list set inet pereval_pro pro_clients 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); print(sum(len(x.get("set",{}).get("elem",[]) or []) for x in d.get("nftables",[]) if "set" in x))' 2>/dev/null || echo '?') адресов"
else
	fail "неизвестная роль $NODE_ROLE"
fi

{ ls -1dt /var/backups/pereval-pro/*/ 2>/dev/null | tail -n +11 | xargs -r rm -rf; } || true
exit 0
REMOTEPRO
}

# ------------------------------------------------ развёртывание одного узла

deploy_node() {
	local node_ip="$1"
	local node_user="$2"
	local node_key="$3"
	local node_port="$4"
	local node_role="$5"
	local node_name="$6"
	local node_secret_env="${7:-}"   # pro-worker: имя env-переменной с секретом ноды

	# Локальные значения используются также при записи node.env.
	local PRO_DOMAIN="$PRO_DOMAIN" PRO_DNS_IP="$PRO_DNS_IP" transport="" peer=""
	if [[ -n $BACKUP_IP && $node_role == pro-dns && $node_ip == "$BACKUP_IP" ]]; then
		PRO_DOMAIN=$BACKUP_DOMAIN
		PRO_DNS_IP=$BACKUP_IP
		node_secret_env=PRO_DNS_RU_SECRET
		transport=backup
		peer=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["check_domain"])' "$PRO_NODES")
	elif [[ -n $BACKUP_IP && $node_role == pro-worker ]]; then
		local origin mirror
		while IFS='|' read -r origin mirror; do
			if [[ $node_ip == "$origin" ]]; then transport=exit; peer=$mirror; break; fi
			if [[ $node_ip == "$mirror" ]]; then transport=mirror; peer=$origin; PRO_DNS_IP=$BACKUP_IP; break; fi
		done < <(printf '%s\n' "$CLUSTER_META" | sed -n 's/^PAIR=//p')
		[[ -n $transport ]] || die "нет пары для $node_ip"
		[[ -s $BUILD_DIR/backup/$node_ip.conf ]] || die "пересоберите конфигурацию mTLS"
	fi
	local target="$node_user@$node_ip"
	local ctl="/tmp/.geoblock-cm-$$-${#ACTIVE_CTLS[@]}"
	local ssh_opts=(
		-i "$node_key"
		-p "$node_port"
		-o IdentitiesOnly=yes
		-o BatchMode=yes
		-o ConnectTimeout=10
		-o StrictHostKeyChecking=accept-new
		-o LogLevel=ERROR
		-o ControlMaster=auto
		-o "ControlPath=$ctl"
		-o ControlPersist=120
	)

	local is_pro=0
	[[ $node_role == "pro-dns" || $node_role == "pro-worker" ]] && is_pro=1

	if ((DRY_RUN)); then
		[[ -z $transport ]] || info "Pro backup: $transport, peer=$peer"
		step "Пробный запуск [$node_role: $node_name ($target:$node_port)], изменений не будет"
		info "SSH-пользователь: $node_user | SSH-ключ: $node_key | порт: $node_port | роль: $node_role"
		if [[ -n ${NODE_SECRETS_DIR:-} && $node_role != worker ]]; then
			info "секрет ноды: NODE_SECRETS_DIR/$node_role-$node_ip"
		elif [[ $node_role == "pro-worker" ]]; then
			local dry_secret_var
			dry_secret_var=$(resolve_pro_worker_secret_var "$node_secret_env")
			info "секрет ноды: ${dry_secret_var:-не задан (${node_secret_env:-secret_env} / PRO_WORKER_SECRET пусты — node.env не обновится)}"
		fi
		if ssh "${ssh_opts[@]}" -o ConnectTimeout=5 "$target" true 2>/dev/null; then
			ACTIVE_CTLS+=("$ctl")
			ACTIVE_TARGETS+=("$target")
			local dry_sudo=""
			if [[ $node_user != root ]]; then
				if ssh "${ssh_opts[@]}" "$target" "sudo -n true" 2>/dev/null; then
					dry_sudo="sudo"
				else
					warn "пользователю $node_user на $node_ip потребуется sudo без пароля"
				fi
			fi
			local dry_probe
			dry_probe=$(ssh "${ssh_opts[@]}" "$target" "$dry_sudo bash -s" <<'DRYPRE' || true
set -uo pipefail
os_name="Linux"
if . /etc/os-release 2>/dev/null; then os_name="${PRETTY_NAME:-Linux}"; fi
printf 'os=%s (%s)\n' "$os_name" "$(hostname 2>/dev/null || echo unknown)"
need_pkgs=()
command -v tar >/dev/null 2>&1 || need_pkgs+=(tar)
command -v nginx >/dev/null 2>&1 || need_pkgs+=(nginx)
command -v logrotate >/dev/null 2>&1 || need_pkgs+=(logrotate)
if ! nginx -V 2>&1 | grep -qE -- '--with-stream($| )' && [[ ! -f /usr/lib/nginx/modules/ngx_stream_module.so && ! -f /etc/nginx/modules-enabled/50-mod-stream.conf ]]; then
	need_pkgs+=(libnginx-mod-stream)
fi
command -v dnsmasq >/dev/null 2>&1 || need_pkgs+=(dnsmasq)
command -v python3 >/dev/null 2>&1 || need_pkgs+=(python3)
command -v openssl >/dev/null 2>&1 || need_pkgs+=(openssl)
command -v dig >/dev/null 2>&1 || need_pkgs+=(dnsutils)
command -v ss >/dev/null 2>&1 || need_pkgs+=(iproute2)
command -v bmon >/dev/null 2>&1 || need_pkgs+=(bmon)
[[ -d /etc/ssl/certs ]] || need_pkgs+=(ca-certificates)
printf 'missing_pkgs=%s\n' "${need_pkgs[*]:-нет (все установлены)}"
if systemctl is-active --quiet systemd-resolved 2>/dev/null && ss -tulnp '( sport = :53 )' 2>/dev/null | grep -qE '127\.0\.0\.5[34]|systemd-resolve'; then
	printf 'port53=занят systemd-resolved (будет автоматически освобождён через DNSStubListener=no)\n'
else
	printf 'port53=готов\n'
fi
DRYPRE
			)
			info "SSH-подключение: OK — $(printf '%s\n' "$dry_probe" | sed -n 's/^os=//p' | head -1)"
			info "пакеты для доустановки: $(printf '%s\n' "$dry_probe" | sed -n 's/^missing_pkgs=//p' | head -1)"
			info "статус порта 53: $(printf '%s\n' "$dry_probe" | sed -n 's/^port53=//p' | head -1)"
		else
			info "автоустановка при отсутствии: tar nginx logrotate libnginx-mod-stream dnsmasq python3 openssl dnsutils iproute2 ca-certificates bmon"
		fi
		info "nginx: почасовая ротация логов, хранение до 72 часов ($LOGROTATE_SCRIPT)"
		info "SSH: отключение аутентификации по паролю, если включена ($SSH_HARDEN_SCRIPT)"
		if ((is_pro)); then
			if [[ $transport == backup ]]; then
				info "Резервный DNS: $BUILD_DIR/backup/pro-{dns-nginx.conf,policy-map.json}, отдельный сертификат из /etc/pereval/ssl"
			elif [[ $transport == mirror ]]; then
				info "Зеркало: $BUILD_DIR/backup/$node_ip.conf, mTLS из /etc/pereval/mtls, nftables и pereval-pro-agent"
			elif [[ $node_role == "pro-dns" ]]; then
				for f in "${PRO_DNS_FILES[@]}" "${LIB_FILES[@]}"; do printf '    %-34s -> %s\n' "$f" "pro-dns ($PRO_DOMAIN)"; done
				printf '    затем: dnsmasq(cache) :53, resolv.conf, nginx (DoH), pereval-pro-dns (:53/:853/:8057), pereval-cert-sync.timer (единый сертификат с CP: %s)\n' "$CERT_DOMAINS"
			else
				for f in "${PRO_WORKER_FILES[@]}" "${LIB_FILES[@]}"; do printf '    %-34s -> %s\n' "$f" "pro-worker"; done
				printf '    затем: dnsmasq(cache 127.0.0.1:53), nginx (SNI/Host-прокси), pereval-supercell (:9339), nftables pereval_pro, pereval-pro-agent, pereval-stats\n'
			fi
			return 0
		fi
		printf '    %-34s -> %s\n' "$BUILD_DIR/cache-dnsmasq.conf" "/etc/dnsmasq.conf (локальный кеш 127.0.0.1:53)"
		printf '    %-34s -> %s\n' "$BUILD_DIR/nginx.conf" "/etc/nginx/nginx.conf"
		for m in nginx-sni-allow.map nginx-host-allow.map nginx-workers-stream.conf nginx-workers-http.conf service-map.json cluster-nodes.json free-policy-map.json; do
			printf '    %-34s -> %s\n' "$BUILD_DIR/$m" "/etc/nginx/geoblock/$m"
		done
		printf '    %-34s -> %s\n' "$SRC_DIR/poolrouting.py, dnscommon.py, healthcheck.py" "/usr/local/lib/pereval/"
		printf '    %-34s -> %s\n' "$SRC_DIR/stats_collector.py" "/usr/local/bin/pereval-stats-collector.py"
		[[ $node_role == "primary" ]] && printf '    %-34s -> %s\n' "$SRC_DIR/pro_dns.py" "/usr/local/bin/pereval-free-dns.py"
		[[ $node_role == "primary" ]] && printf '    %-34s -> %s\n' "$SRC_DIR/cert_sync.py" "/usr/local/bin/pereval-cert-sync.py"
		printf '    %-34s -> %s\n' "sysctl (highload)" "/etc/sysctl.d/99-geoblock-highload.conf"
		if [[ $node_role == "primary" ]]; then
			printf '    затем: sysctl -e -p, dnsmasq --test, nginx -t, restart dnsmasq, reload nginx, reload/restart pereval-free-dns, restart pereval-stats, pereval-cert-sync.timer (единый сертификат с CP: %s), удаление устаревших pereval-doh/pereval-healthcheck/pereval-leads\n' "$CERT_DOMAINS"
		else
			printf '    затем: sysctl -e -p, dnsmasq --test, nginx -t, restart dnsmasq, reload nginx, restart pereval-stats (прямой выход origin)\n'
		fi
		return 0
	fi

	step "Подключаюсь к [$node_role: $node_name] $target:$node_port"
	ssh "${ssh_opts[@]}" "$target" true 2>/dev/null \
		|| die "не удалось подключиться по SSH к $target:$node_port.
    Проверьте адрес, порт, пользователя и что ключ добавлен в authorized_keys.
    Если раньше подключение работало, возможно сработало ограничение частоты
    (ufw limit 22/tcp или fail2ban) — подождите 30 секунд и повторите.
    Для подробностей: ssh -vv -i $node_key -p $node_port $target"
	ACTIVE_CTLS+=("$ctl")
	ACTIVE_TARGETS+=("$target")

	local sudo_cmd=""
	if [[ $node_user != root ]]; then
		ssh "${ssh_opts[@]}" "$target" "sudo -n true" 2>/dev/null \
			|| die "пользователю $node_user на $node_ip нужен sudo без пароля.
    Добавьте на сервере: echo '$node_user ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/$node_user"
		sudo_cmd="sudo"
		info "команды выполняются через sudo"
	fi

	# Проверка окружения и автоматическая доустановка недостающих сервисов и утилит
	local preflight
	preflight=$(ssh "${ssh_opts[@]}" "$target" "$sudo_cmd env NODE_ROLE_HINT=$node_role bash -s" <<'PRE'
set -euo pipefail
if . /etc/os-release 2>/dev/null; then printf 'os=%s\n' "${PRETTY_NAME:-Linux}"; fi

# Освобождаем порт 53 от systemd-resolved ДО установки dnsmasq, чтобы postinst-скрипт
# пакета dnsmasq сразу смог занять порт 53 без ошибки dpkg.
if systemctl is-active --quiet systemd-resolved 2>/dev/null; then
	if ss -tulnp '( sport = :53 )' 2>/dev/null | grep -qE '127\.0\.0\.5[34]|systemd-resolve'; then
		mkdir -p /etc/systemd/resolved.conf.d
		cat >/etc/systemd/resolved.conf.d/geoblock.conf <<'RESCONF'
[Resolve]
DNSStubListener=no
Domains=~.
DNS=1.1.1.1 8.8.8.8
RESCONF
		systemctl restart systemd-resolved || true
		if [[ -L /etc/resolv.conf ]] && readlink /etc/resolv.conf | grep -q 'stub-resolv.conf'; then
			ln -sfn /run/systemd/resolve/resolv.conf /etc/resolv.conf || true
		fi
		if ! grep -qE '^nameserver\s+[0-9]+' /etc/resolv.conf 2>/dev/null || grep -qE '^nameserver\s+127\.' /etc/resolv.conf 2>/dev/null; then
			rm -f /etc/resolv.conf
			printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' >/etc/resolv.conf
		fi
		printf 'freed_port53=yes\n'
	fi
fi

need_pkgs=()
command -v tar >/dev/null 2>&1 || need_pkgs+=(tar)
command -v nginx >/dev/null 2>&1 || need_pkgs+=(nginx)
command -v logrotate >/dev/null 2>&1 || need_pkgs+=(logrotate)
if ! nginx -V 2>&1 | grep -qE -- '--with-stream($| )' && [[ ! -f /usr/lib/nginx/modules/ngx_stream_module.so && ! -f /etc/nginx/modules-enabled/50-mod-stream.conf ]]; then
	need_pkgs+=(libnginx-mod-stream)
fi
command -v dnsmasq >/dev/null 2>&1 || need_pkgs+=(dnsmasq)
command -v python3 >/dev/null 2>&1 || need_pkgs+=(python3)
command -v openssl >/dev/null 2>&1 || need_pkgs+=(openssl)
if [[ "${NODE_ROLE_HINT:-}" == "pro-worker" ]]; then command -v nft >/dev/null 2>&1 || need_pkgs+=(nftables); fi
command -v dig >/dev/null 2>&1 || need_pkgs+=(dnsutils)
command -v ss >/dev/null 2>&1 || need_pkgs+=(iproute2)
command -v bmon >/dev/null 2>&1 || need_pkgs+=(bmon)
[[ -d /etc/ssl/certs ]] || need_pkgs+=(ca-certificates)

if ((${#need_pkgs[@]})); then
	printf 'installing=%s\n' "${need_pkgs[*]}"
	export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
	apt-get update -qq >/dev/null
	apt-get install -y -qq "${need_pkgs[@]}" >/dev/null || {
		systemctl reset-failed dnsmasq 2>/dev/null || true
	}
fi

for u in nginx dnsmasq; do
	if systemctl list-unit-files "$u.service" >/dev/null 2>&1 || systemctl cat "$u" >/dev/null 2>&1; then
		printf 'unit=%s\n' "$u"
	fi
done
if command -v tar >/dev/null 2>&1; then printf 'tar=yes\n'; fi
exit 0
PRE
	)

	info "сервер ($node_ip): $(printf '%s' "$preflight" | sed -n 's/^os=//p' | head -1)"
	if printf '%s' "$preflight" | grep -qx 'freed_port53=yes'; then
		info "порт 53 освобождён от systemd-resolved stub listener"
	fi
	local installed_pkgs
	installed_pkgs=$(printf '%s' "$preflight" | sed -n 's/^installing=//p' | head -1)
	if [[ -n $installed_pkgs ]]; then
		info "автоматически установлены пакеты: $installed_pkgs"
	fi

	for unit in nginx dnsmasq; do
		printf '%s' "$preflight" | grep -qx "unit=$unit" \
			|| die "на сервере $node_ip не удалось подготовить сервис $unit"
	done
	printf '%s' "$preflight" | grep -qx 'tar=yes' \
		|| die "на сервере $node_ip отсутствует tar после автоустановки"

	prepare_local_stage
	# Stage общий для цикла. Всегда возвращаем основные конфиги перед подменой.
	if ((is_pro)); then
		cp "$BUILD_DIR"/pro-{dns-nginx.conf,policy-map.json,worker-nginx.conf} "$LOCAL_STAGE/"
		case "$transport" in
			backup) cp "$BUILD_DIR"/backup/pro-{dns-nginx.conf,policy-map.json} "$LOCAL_STAGE/" ;;
			exit|mirror) cp "$BUILD_DIR/backup/$node_ip.conf" "$LOCAL_STAGE/pro-worker-nginx.conf" ;;
		esac
	fi
	stage_node_env "$node_role" "$node_ip" "$node_secret_env" "$transport"

	local stamp
	stamp=$(date +%Y%m%d-%H%M%S)
	local stage="/tmp/geoblock-$stamp-$$"

	step "Передаю файлы на $node_ip в $stage"
	if ! COPYFILE_DISABLE=1 tar -cf - -C "$LOCAL_STAGE" . \
		| ssh "${ssh_opts[@]}" "$target" "umask 077 && mkdir '$stage' && (tar --warning=no-unknown-keyword -xf - -C '$stage' 2>/dev/null || tar -xf - -C '$stage')"; then
		die "не удалось передать файлы на сервер $node_ip"
	fi

	step "Применяю на сервере $node_ip (роль: $node_role)"
	local apply_rc=0
	if ((is_pro)); then
		local trusted="$PRO_DNS_IP,$PRO_CP_IP,$CLUSTER_PRIMARY"
		ssh "${ssh_opts[@]}" "$target" \
			"$sudo_cmd bash -c 'bash \"$stage/apply-pro.sh\" \"$stage\" \"$stamp\" \"$node_ip\" \"$PRO_DOMAIN\" \"$node_role\" \"$PRO_DNS_IP\" \"$trusted\" \"$CP_ORIGIN\" \"$transport\" \"$peer\"'" || apply_rc=$?
	else
		ssh "${ssh_opts[@]}" "$target" \
			"$sudo_cmd bash -c 'bash \"$stage/apply.sh\" \"$stage\" \"$stamp\" \"$node_ip\" \"$DOMAIN\" \"$node_role\" \"$FREE_DOMAINS\" \"$CP_ORIGIN\" \"$CERT_DOMAINS\"'" || apply_rc=$?
	fi

	ssh "${ssh_opts[@]}" "$target" "rm -rf '$stage'" 2>/dev/null || true

	if ((apply_rc == 0)); then
		step "Настраиваю хранение логов nginx на $node_ip (72 часа)"
		ssh "${ssh_opts[@]}" "$target" "$sudo_cmd bash -s" < "$LOGROTATE_SCRIPT" \
			|| die "не удалось настроить ротацию логов nginx на $node_ip"
		step "Проверяю SSH на сервере $node_ip (отключение входа по паролю)"
		ssh "${ssh_opts[@]}" "$target" "$sudo_cmd bash -s" < "$SSH_HARDEN_SCRIPT" \
			|| die "не удалось отключить аутентификацию по паролю SSH на $node_ip"
		step "Узел $node_ip ($node_role: $node_name) успешно обновлён"
	else
		die "развёртывание на $node_ip ($node_role) не удалось"
	fi
}

# ------------------------------------------------ оркестрация развёртывания

# Определяем режим развёртывания:
# - Если явно задан --role worker или SERVER_IP совпадает с одним из воркеров (без --all):
#   разворачиваем только этот воркер.
# - Если явно задан --role primary или --primary-only:
#   разворачиваем только основной узел SERVER_IP.
# - Если режим auto (по умолчанию) или --all, и в cluster-nodes.json есть воркеры:
#   сначала поочерёдно разворачиваем все воркеры (Worker-first), затем основной узел Primary!

if ((DEPLOY_PRO)); then
	step "Развёртывание Pro: DNS-нода $PRO_DNS_IP, затем воркеры (${#PRO_WORKER_LINES[@]})"
	deploy_node "$PRO_DNS_IP" "$SSH_USER" "$SSH_KEY" "$SSH_PORT" "pro-dns" "pro-dns"
	for wline in "${PRO_WORKER_LINES[@]}"; do
		[[ -z $wline ]] && continue
		IFS='|' read -r w_ip w_name _w_weight w_user w_user_env w_key w_key_env w_port _w_pools w_secret_env <<<"$wline"
		validate_ipv4 "$w_ip"
		eff_user=$(resolve_worker_user "$w_user" "$w_user_env")
		eff_key=$(resolve_worker_key "$w_key" "$w_key_env" "pro-worker $w_name ($w_ip)")
		eff_port=$(resolve_worker_port "$w_port")
		deploy_node "$w_ip" "$eff_user" "$eff_key" "$eff_port" "pro-worker" "$w_name" "$w_secret_env"
	done
	if [[ -n $BACKUP_IP ]]; then
		deploy_node "$BACKUP_IP" "$SSH_USER" "$SSH_KEY" "$SSH_PORT" "pro-dns" "pro-dns-ru"
	fi
elif [[ $ROLE == "pro-worker" ]]; then
	# одиночный воркер: имя и secret_env берём из config/pro-cluster.yaml по IP, если он там описан
	pw_name="$ROLE-$SERVER_IP"; pw_secret_env=""
	for wline in "${PRO_WORKER_LINES[@]}"; do
		[[ -z $wline ]] && continue
		IFS='|' read -r w_ip w_name _w_weight w_user w_user_env w_key w_key_env w_port _w_pools w_secret_env <<<"$wline"
		if [[ $w_ip == "$SERVER_IP" ]]; then pw_name="$w_name"; pw_secret_env="$w_secret_env"; break; fi
	done
	deploy_node "$SERVER_IP" "$SSH_USER" "$SSH_KEY" "$SSH_PORT" "pro-worker" "$pw_name" "$pw_secret_env"
elif [[ $ROLE == "pro-dns" ]]; then
	deploy_node "$SERVER_IP" "$SSH_USER" "$SSH_KEY" "$SSH_PORT" "$ROLE" "$ROLE-$SERVER_IP"
else

matched_worker_line=""
if ((${#WORKER_LINES[@]})); then
	for wline in "${WORKER_LINES[@]}"; do
		[[ -z $wline ]] && continue
		wip="${wline%%|*}"
		if [[ $wip == "$SERVER_IP" ]]; then
			matched_worker_line="$wline"
			break
		fi
	done
fi

if [[ $ROLE == "worker" ]] || { [[ $ROLE == "auto" ]] && (( ! DEPLOY_ALL )) && [[ -n $matched_worker_line ]]; }; then
	if [[ -n $matched_worker_line ]]; then
		IFS='|' read -r w_ip w_name _w_weight w_user w_user_env w_key w_key_env w_port _w_pools w_secret_env <<<"$matched_worker_line"
		eff_user=$(resolve_worker_user "$w_user" "$w_user_env")
		eff_key=$(resolve_worker_key "$w_key" "$w_key_env" "worker $w_name ($w_ip)")
		eff_port=$(resolve_worker_port "$w_port")
		deploy_node "$w_ip" "$eff_user" "$eff_key" "$eff_port" "worker" "$w_name"
	else
		deploy_node "$SERVER_IP" "$SSH_USER" "$SSH_KEY" "$SSH_PORT" "worker" "worker-$SERVER_IP"
	fi
elif [[ $ROLE == "primary" ]] || (( PRIMARY_ONLY )) || (( ${#WORKER_LINES[@]} == 0 )); then
	deploy_node "$SERVER_IP" "$SSH_USER" "$SSH_KEY" "$SSH_PORT" "primary" "primary"
else
	step "Кластерное развёртывание: воркеров=${#WORKER_LINES[@]}, основной узел=$SERVER_IP"
	for wline in "${WORKER_LINES[@]}"; do
		[[ -z $wline ]] && continue
		IFS='|' read -r w_ip w_name _w_weight w_user w_user_env w_key w_key_env w_port _w_pools w_secret_env <<<"$wline"
		validate_ipv4 "$w_ip"
		eff_user=$(resolve_worker_user "$w_user" "$w_user_env")
		eff_key=$(resolve_worker_key "$w_key" "$w_key_env" "worker $w_name ($w_ip)")
		eff_port=$(resolve_worker_port "$w_port")
		deploy_node "$w_ip" "$eff_user" "$eff_key" "$eff_port" "worker" "$w_name"
	done
	deploy_node "$SERVER_IP" "$SSH_USER" "$SSH_KEY" "$SSH_PORT" "primary" "primary"
fi

fi

if (( ! DRY_RUN )); then
	step "Готово"
	if ((NEED_PRO)); then
		info "Pro обновлён ($PRO_DOMAIN). Логи: journalctl -u pereval-pro-dns -f | journalctl -u pereval-pro-agent -f"
	else
		info "кластер обновлён ($n_free_domains доменов)"
		info "логи: journalctl -u pereval-free-dns -f  |  tail -f /var/log/nginx/sni.log"
	fi
fi
