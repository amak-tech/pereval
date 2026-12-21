#!/usr/bin/env bash
# Pereval v2. Compatible with macOS Bash 3.2 and Linux.
export LC_ALL=C
umask 077
origin='@ORIGIN@'
wire='@WIRE@'
os='@OS@'
config='@CONFIG@'
network=unknown
upload=yes
while [ "$#" -gt 0 ]; do
  case "$1" in
    --local) upload=no ;;
    --network) shift; network=$1; case "$network" in wifi|mobile|wired|other) ;; *) exit 2 ;; esac ;;
    *) echo "Usage: bash $0 [--network wifi|mobile|wired|other] [--local]"; exit 2 ;;
  esac
  shift
done
command -v curl >/dev/null || { echo "Для запуска нужен curl."; exit 1; }
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM
[ "$upload" = no ] || echo "Отчёт будет отправлен на $origin для определения ASN и выдачи ID. Только локально: --local"
echo "Проверка | результат | узел | HTTP | DNS | TCP | TLS | первый байт (секунды) | IPv6"
record() { printf '%s\n' "$1" | tee -a "$tmp/report"; }
record "v2|$os|$network"
for ((i=0; i<${#wire}; i+=2)); do printf '%b' "\\x${wire:i:2}"; done > "$tmp/q"
printf '%b' "$(printf '\\x%02x\\x%02x' 0 $((${#wire}/2)))" > "$tmp/frame"
cat "$tmp/q" >> "$tmp/frame"
hex() { od -An -v -tx1 "$1" | tr -d ' \n'; }
alias_for() {
  local type addr label
  node=other
  [ -n "$1" ] || node=-
  while read -r type addr label; do
    if [ "$type" = node ] && [ "$addr" = "$1" ]; then node=$label; break; fi
  done <<< "$config"
}

# Match ID, flags, question, answer owner, class and IPv4. TTL varies.
inspect_dns() {
  local data=$1 ip=$2 tier=$3 expected prefix
  expected=$(printf '%02x%02x%02x%02x' ${ip//./ })
  prefix="${wire:0:4}81"
  case "$data" in
    "${prefix}800001000100000000${wire:24}c00c00010001"????????0004????????)
      if [ "${data: -8}" = "$expected" ]; then result=ok; else result=wrong-ip; fi ;;
    "${prefix}850001000000000000${wire:24}")
      if [ "$tier" = pro ] || [ "$tier" = pro-ru ]; then result=pro-refused; else result=refused; fi ;;
    "${prefix}820001000000000000${wire:24}") result=servfail ;;
    "${prefix}830001000000000000${wire:24}") result=nxdomain ;;
    "${prefix}800001000000000000${wire:24}") result=nodata ;;
    *) result=invalid ;;
  esac
}

# Stop once a complete length-prefixed message arrives. DoT servers keep streams open.
probe_dns() {
  local tier=$1 host=$2 ip=$3 proto=$4 pid n data chain=no
  local opts=()
  result=network
  : > "$tmp/reply"
  case "$proto" in
    udp) (exec 3<>"/dev/udp/$ip/53" && cat "$tmp/q" >&3 && exec dd bs=4096 count=1 <&3) >"$tmp/reply" 2>/dev/null & ;;
    tcp) (ulimit -f 32; exec 3<>"/dev/tcp/$ip/53" && cat "$tmp/frame" >&3 && exec cat <&3) >"$tmp/reply" 2>/dev/null & ;;
    dot)
      if ! command -v openssl >/dev/null; then record "$tier.dot|missing|-|000|0|0|0|0|-"; return; fi
      if openssl s_client -help 2>&1 | grep -q verify_hostname; then
        opts=(-verify_hostname "$host")
      else
        chain=yes # macOS LibreSSL lacks -verify_hostname.
      fi
      (ulimit -f 32; exec openssl s_client -quiet -ign_eof -connect "$ip:853" -servername "$host" \
        -verify_return_error "${opts[@]}" <"$tmp/frame") >"$tmp/reply" 2>"$tmp/error" & ;;
  esac
  pid=$!
  for ((n=0; n<50; n++)); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
    [ -s "$tmp/reply" ] || continue
    [ "$proto" = udp ] && break
    data=$(hex "$tmp/reply")
    if [ "${#data}" -ge 4 ] && [ "${#data}" -ge $((4+2*16#${data:0:4})) ]; then break; fi
  done
  kill "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  data=$(hex "$tmp/reply")
  if [ -n "$data" ]; then
    if [ "$proto" = udp ]; then inspect_dns "$data" "$ip" "$tier"
    elif [ "${#data}" -ge 4 ] && [ "${#data}" -eq $((4+2*16#${data:0:4})) ]; then
      inspect_dns "${data:4}" "$ip" "$tier"
    else result=invalid; fi
    if [ "$chain" = yes ] && { [ "$result" = ok ] || [ "$result" = pro-refused ]; }; then result=chain-only; fi
  elif [ "$n" = 50 ]; then result=timeout
  elif [ "$proto" = tcp ]; then result=tcp
  elif [ "$proto" = dot ]; then
    result=tls
    if grep -Eqi 'verify error|certificate verify failed' "$tmp/error"; then result=cert; fi
  fi
  record "$tier.$proto|$result|-|000|0|0|0|0|-"
}

lookup() {
  local pid n
  v6=-; addr=""
  if command -v dscacheutil >/dev/null; then dscacheutil -q host -a name "$1" >"$tmp/lookup" 2>/dev/null &
  elif command -v getent >/dev/null; then getent ahosts "$1" >"$tmp/lookup" 2>/dev/null &
  else return; fi
  pid=$!
  for ((n=0; n<40; n++)); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  kill "$pid" 2>/dev/null
  v6=no
  wait "$pid" 2>/dev/null || return
  addr=$(awk '/^ip_address:/ {print $2; exit} /^[0-9]+\./ {print $1; exit}' "$tmp/lookup")
  if grep -Eq '^ipv6_address:|^[0-9a-fA-F]*:' "$tmp/lookup"; then v6=yes; fi
}

# curl sees the entry address, /ping sees the exit. Accept only the configured pair.
check_pool_exit() {
  local remote=$1 body=$2 type mirror exit_ip expected=$1
  while read -r type mirror exit_ip; do
    if [ "$type" = pair ] && [ "$mirror" = "$remote" ]; then
      expected=$exit_ip
      if [ "$result" != pro ]; then result=mismatch; return; fi
      break
    fi
  done <<< "$config"
  if [[ "$body" != *"\"nodeIp\":\"$expected\""* ]]; then result=mismatch; fi
}

probe_http() {
  local test=$1 host=$2 ip=$3 path=/ meta code dns tcp tls first remote mime rc body
  local args=()
  if [ "$test" = free.doh ]; then
    v6=-; path=/dns-query
    args=(--resolve "$host:443:$ip" -H 'Content-Type: application/dns-message' -H 'Accept: application/dns-message' --data-binary "@$tmp/q")
  else
    lookup "$host"
    case "$test" in beacon|pool.*) path=/ping ;; esac
  fi
  meta=$(curl -q -4 --noproxy '*' -s --max-time 7 --max-filesize 4194304 -o "$tmp/body" \
    -w '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{remote_ip}|%{content_type}' \
    "${args[@]}" "https://$host$path")
  rc=$?
  read -r code dns tcp tls first remote <<< "${meta%%|*}"
  mime=${meta#*|}
  alias_for "$remote"
  result=network
  case "$rc" in
    6) result=dns ;; 7) result=tcp ;; 35) result=tls ;; 51|60|77) result=cert ;;
    28) result=timeout ;;
    0)
      if [[ "$code" != 2?? && ( "$code" != 3?? || "$test" != site.* ) ]]; then result=http
      elif [ "$test" = free.doh ]; then
        if [ "${mime%%;*}" = application/dns-message ]; then inspect_dns "$(hex "$tmp/body")" "$ip" free
        else result=invalid; fi
      elif [[ "$test" = site.* ]]; then result=ok
      else
        body=$(head -c 4096 "$tmp/body" | tr -d ' \r\n\t\000')
        result=invalid
        case "$body" in
          *'"pereval":false'*) result=direct ;;
          *'"pereval":true'*'"mode":"proxy"'*)
            case "$body" in
              *'"tier":"dedicated"'*) result=dedicated ;;
              *'"tier":"free"'*) result=free ;;
              *'"tier":"pro"'*) result=pro ;;
            esac
            if [[ "$test" = pool.* ]]; then check_pool_exit "$remote" "$body"; fi ;;
        esac
      fi ;;
  esac
  record "$test|$result|$node|${code:-000}|${dns:-0}|${tcp:-0}|${tls:-0}|${first:-0}|$v6"
}

dedicated=no
while read -r type key host ip; do
  case "$type" in
    dns)
      lookup "$host"; alias_for "$addr"
      if [ "$addr" = "$ip" ]; then result=ok
      elif [ -n "$addr" ]; then result=wrong-ip
      elif [ "$v6" = - ]; then result=missing
      else result=dns; fi
      record "$key.bootstrap|$result|$node|000|0|0|0|0|$v6"
      for proto in udp tcp dot; do probe_dns "$key" "$host" "$ip" "$proto"; done
      if [ "$key" = free ]; then probe_http free.doh "$host" "$ip"; fi ;;
    https)
      if [[ "$dedicated" = yes && "$key" = pool.* ]]; then continue; fi
      probe_http "$key" "$host"
      if [ "$key" = beacon ] && [ "$result" = dedicated ]; then dedicated=yes; fi ;;
  esac
done <<< "$config"

file="./pereval-$(date +%Y%m%d-%H%M%S)-$RANDOM.txt"
if (set -C; cat "$tmp/report" > "$file"); then echo "Локальный отчёт: $file"
else echo "Не удалось создать файл. Скопируйте строки выше."; fi
[ "$upload" = yes ] || exit 0
status=$(curl -q --noproxy '*' -s --max-time 10 --max-filesize 2048 -o "$tmp/receipt" -w '%{http_code}' \
  -H "Origin: $origin" -H 'Content-Type: text/plain' --data-binary "@$tmp/report" "$origin/api/check/report") &&
  [ "$status" = 201 ] && read -r id < "$tmp/receipt" && [[ "$id" =~ ^PV-[A-F0-9]{16}$ ]] || {
    echo "Отправка не подтверждена. Передайте локальный отчёт поддержке."; exit 1;
  }
network_label=$(sed -n '2p' "$tmp/receipt")
echo "${network_label:-Провайдер и ASN не определены}"
echo "ID проверки для поддержки: $id"
