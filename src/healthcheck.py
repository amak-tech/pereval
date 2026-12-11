#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Активный мониторинг воркеров и автоматический failover для «Перевала».

Демон работает на основном узле (Primary) без сторонних зависимостей (только
стандартная библиотека Python 3) и каждые --interval секунд проверяет каждый
воркер из cluster-nodes.json по двум каналам:
  1. TCP/443 — отправка TLS ClientHello с расширением SNI и проверка ответа
     ServerHello (0x16 0x03 ...), что подтверждает работоспособность nginx stream
     и маршрутизации ssl_preread.
  2. TCP/80  — HTTP-запрос GET /healthz и проверка ответа HTTP 200.

Для защиты от дребезга (flapping) используется гистерезис:
  * Воркер помечается недоступным (DOWN) после --fail-threshold подряд неудачных проверок.
  * Воркер возвращается в пул (UP) после --rise-threshold подряд успешных проверок.

Перезапись /etc/dnsmasq.conf и /etc/nginx/geoblock/nginx-workers-*.conf, а также
перезапуск dnsmasq и плавный reload nginx выполняются ТОЛЬКО при фактическом
изменении состава живых воркеров. Если все воркеры недоступны, включается режим
fail-open: DNS начинает возвращать IP основного узла (primary), а nginx на
основном узле переключается на прямое разрешение origin-доменов.

Пулы воркеров: cluster-nodes.json описывает пулы (pools) и принадлежность
воркеров к ним, service-map.json — пул каждого домена. Для каждого сервиса
выбирается одна живая нода его пула (rendezvous-хэш, см. poolrouting.py);
пустой пул уходит по fallback-цепочке, затем на primary.
"""

import argparse
import asyncio
from collections import OrderedDict
import json
import os
from pathlib import Path
import re
import shutil
import signal
import struct
import subprocess
import sys
import time

# poolrouting.py лежит рядом (репозиторий) или в /usr/local/lib/pereval (сервер)
for _cand in (os.path.dirname(os.path.abspath(__file__)), "/usr/local/lib/pereval"):
    if _cand not in sys.path:
        sys.path.insert(0, _cand)
import poolrouting  # noqa: E402

ADDRESS_LINE_RE = re.compile(r'^(\s*#?\s*address=/([^/\s]+)/)([^\s#]+)(.*)$')

HC_HEADER = (
    "# -----------------------------------------------------------------------------\n"
    "# АВТОМАТИЧЕСКИ ОБНОВЛЕНО healthcheck.py — не правьте вручную.\n"
    "# -----------------------------------------------------------------------------\n"
)


def load_service_map(path: Path) -> dict:
    """{домен: {service, pool, ...}} из service-map.json (пустой словарь, если файла нет)."""
    if not path or not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception as exc:
        print(f"[healthcheck] warning: cannot read service map {path}: {exc}", file=sys.stderr)
        return {}


def domain_pools_from_map(service_map: dict) -> dict:
    """{домен: пул} из service-map.json."""
    out = {}
    for d, info in service_map.items():
        if isinstance(info, dict):
            out[d] = str(info.get("pool") or poolrouting.DEFAULT_POOL)
    return out


def atomic_write_text(path: Path, content: str) -> None:
    """Атомарно записывает текстовый файл через временный файл в том же каталоге."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.tmp.{os.getpid()}"
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(path)


def build_tls_client_hello(server_name: str) -> bytes:
    """Формирует минимальный корректный пакет TLS 1.2 ClientHello с SNI."""
    sni_bytes = server_name.encode("idna")
    # SNI extension (0x0000)
    sni_entry = struct.pack("!BH", 0, len(sni_bytes)) + sni_bytes
    sni_list = struct.pack("!H", len(sni_entry)) + sni_entry
    ext_sni = struct.pack("!HH", 0x0000, len(sni_list)) + sni_list

    # supported_groups (0x000a) & ec_point_formats (0x000b) для совместимости с OpenSSL / BoringSSL
    groups = struct.pack("!HHHH", 6, 0x001D, 0x0017, 0x0018)
    ext_groups = struct.pack("!HH", 0x000A, len(groups)) + groups
    ec_formats = b"\x01\x00"
    ext_ec = struct.pack("!HH", 0x000B, len(ec_formats)) + ec_formats

    # signature_algorithms (0x000d)
    sig_algs = struct.pack("!HHHHH", 8, 0x0403, 0x0804, 0x0401, 0x0503)
    ext_sig = struct.pack("!HH", 0x000D, len(sig_algs)) + sig_algs

    extensions = ext_sni + ext_groups + ext_ec + ext_sig
    ext_block = struct.pack("!H", len(extensions)) + extensions

    client_version = b"\x03\x03"  # TLS 1.2
    random_bytes = os.urandom(32)
    session_id = b"\x00"
    cipher_suites = struct.pack(
        "!HHHHHHH",
        12,
        0xC02F,  # TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256
        0xC02B,  # TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256
        0xC030,  # TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384
        0xC02C,  # TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384
        0xCCA8,  # TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256
        0xCCA9,  # TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256
    )
    compression = b"\x01\x00"

    hello_body = (
        client_version
        + random_bytes
        + session_id
        + cipher_suites
        + compression
        + ext_block
    )
    handshake = b"\x01" + struct.pack("!I", len(hello_body))[1:] + hello_body
    record = b"\x16\x03\x01" + struct.pack("!H", len(handshake)) + handshake
    return record


async def _probe_tls_sni_once(ip: str, port: int, sni: str, timeout: float):
    """Отправляет одиночный TLS ClientHello с указанным SNI и проверяет ответ ServerHello."""
    t0 = time.monotonic()
    deadline = t0 + max(0.1, float(timeout))
    writer = None
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(ip, port), timeout=max(0.05, deadline - time.monotonic())
        )
        writer.write(build_tls_client_hello(sni))
        await asyncio.wait_for(writer.drain(), timeout=max(0.05, deadline - time.monotonic()))
        header = await asyncio.wait_for(
            reader.readexactly(5), timeout=max(0.05, deadline - time.monotonic())
        )
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        # 0x16 = Handshake (ServerHello)
        if header[0] == 0x16 and header[1] == 0x03:
            return True, elapsed_ms, None
        return False, elapsed_ms, f"unexpected TLS record header: {header[:2].hex()}"
    except asyncio.IncompleteReadError as exc:
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        return False, elapsed_ms, f"short TLS response ({len(exc.partial)} bytes)"
    except Exception as exc:
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        return False, elapsed_ms, f"tls_probe_error: {type(exc).__name__}: {exc}"
    finally:
        if writer is not None:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass


async def probe_tls_sni(ip: str, port: int, sni: str, timeout: float, fallback_sni: str = None):
    """Проверяет TCP/443 отправкой TLS ClientHello с указанным SNI (и fallback на локальный домен)."""
    ok, elapsed_ms, err = await _probe_tls_sni_once(ip, port, sni, timeout)
    if ok or not fallback_sni or fallback_sni == sni:
        return ok, elapsed_ms, err
    fb_ok, fb_ms, _fb_err = await _probe_tls_sni_once(ip, port, fallback_sni, timeout)
    if fb_ok:
        return True, fb_ms, None
    return ok, elapsed_ms, err


async def probe_http_healthz(ip: str, port: int, host: str, timeout: float):
    """Проверяет TCP/80 GET /healthz."""
    t0 = time.monotonic()
    deadline = t0 + max(0.1, float(timeout))
    writer = None
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(ip, port), timeout=max(0.05, deadline - time.monotonic())
        )
        req = (
            f"GET /healthz HTTP/1.1\r\n"
            f"Host: {host}\r\n"
            f"User-Agent: pereval-healthcheck/1.0\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii", errors="ignore")
        writer.write(req)
        await asyncio.wait_for(writer.drain(), timeout=max(0.05, deadline - time.monotonic()))
        raw = await asyncio.wait_for(reader.readline(), timeout=max(0.05, deadline - time.monotonic()))
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        if not raw:
            return False, elapsed_ms, "empty HTTP response"
        first_line = raw.rstrip(b"\r\n").decode("latin1", errors="replace")
        parts = first_line.split()
        if len(parts) >= 2 and parts[0].startswith("HTTP/") and parts[1] == "200":
            return True, elapsed_ms, None
        return False, elapsed_ms, f"unexpected HTTP status: {first_line}"
    except Exception as exc:
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        return False, elapsed_ms, f"http_probe_error: {type(exc).__name__}: {exc}"
    finally:
        if writer is not None:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass


def render_dnsmasq_conf(template_text: str, dns_ips: list) -> str:
    """Пересобирает конфиг dnsmasq, направляя ВСЕ домены на указанный список IP
    (round-robin). Используется воркерами (один IP — свой) и как запасной путь."""
    if not dns_ips:
        raise ValueError("dns_ips must not be empty")
    n_ips = len(dns_ips)
    out = []
    active_idx = 0
    disabled_idx = 0
    last_active_domain = None
    last_disabled_domain = None

    for line in template_text.splitlines():
        m = ADDRESS_LINE_RE.match(line)
        if not m:
            last_active_domain = None
            last_disabled_domain = None
            out.append(line)
            continue

        prefix, domain, _old_ip, suffix = m.groups()
        is_commented = prefix.lstrip().startswith("#")
        if is_commented:
            if domain == last_disabled_domain:
                continue
            last_disabled_domain = domain
            last_active_domain = None
            rot = disabled_idx % n_ips
            for ip in dns_ips[rot:] + dns_ips[:rot]:
                out.append(f"{prefix}{ip}{suffix}")
            disabled_idx += 1
        else:
            if domain == last_active_domain:
                continue
            last_active_domain = domain
            last_disabled_domain = None
            rot = active_idx % n_ips
            for ip in dns_ips[rot:] + dns_ips[:rot]:
                out.append(f"{prefix}{ip}{suffix}")
            active_idx += 1

    return "\n".join(out) + "\n"


def render_dnsmasq_conf_pooled(template_text: str, pools: dict, healthy_by_pool: dict,
                               service_map: dict, last_resort: list) -> str:
    """Пересобирает конфиг dnsmasq по пулам: каждый домен -> нода пула своего сервиса
    (rendezvous-хэш по имени сервиса среди здоровых нод пула; пустой пул ->
    fallback-цепочка -> last_resort, обычно Primary)."""
    if not last_resort and not any(healthy_by_pool.values()):
        raise ValueError("no healthy nodes and no last_resort")
    out = []
    last_domain = None
    for line in template_text.splitlines():
        m = ADDRESS_LINE_RE.match(line)
        if not m:
            last_domain = None
            out.append(line)
            continue
        prefix, domain, _old_ip, suffix = m.groups()
        if domain == last_domain:
            continue  # старый формат с несколькими IP на домен -> одна строка
        last_domain = domain
        info = service_map.get(domain) or {}
        service = str(info.get("service") or domain)
        pool = str(info.get("pool") or poolrouting.DEFAULT_POOL)
        ip = poolrouting.pick(service, pool, pools, healthy_by_pool, last_resort=last_resort)
        if ip is None:
            ip = _old_ip
        out.append(f"{prefix}{ip}{suffix}")
    return "\n".join(out) + "\n"


def render_nginx_stream_workers(healthy_workers: list, tls_port: int = 443, pools: dict = None,
                                domain_pools: dict = None) -> str:
    """nginx-workers-stream.conf: upstream на каждый пул + map SNI -> upstream."""
    pools = poolrouting.normalize_pools(pools or {})
    healthy_by_pool = poolrouting.workers_by_pool(healthy_workers, pools)
    weights = {w["ip"]: int(w.get("weight") or 1) for w in healthy_workers}
    return poolrouting.render_stream_workers(pools, healthy_by_pool, domain_pools or {},
                                             weights=weights, tls_port=tls_port, header=HC_HEADER)


def render_nginx_http_workers(healthy_workers: list, http_port: int = 80, pools: dict = None,
                              domain_pools: dict = None) -> str:
    """nginx-workers-http.conf: upstream на каждый пул + map Host -> upstream."""
    pools = poolrouting.normalize_pools(pools or {})
    healthy_by_pool = poolrouting.workers_by_pool(healthy_workers, pools)
    weights = {w["ip"]: int(w.get("weight") or 1) for w in healthy_workers}
    return poolrouting.render_http_workers(pools, healthy_by_pool, domain_pools or {},
                                           weights=weights, http_port=http_port, header=HC_HEADER)


def load_state(state_file: Path) -> dict:
    if not state_file or not state_file.is_file():
        return {}
    try:
        return json.loads(state_file.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(state_file: Path, state: dict) -> None:
    if not state_file:
        return
    try:
        atomic_write_text(state_file, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
    except Exception as exc:
        print(f"[healthcheck] warning: failed to save state to {state_file}: {exc}", file=sys.stderr)


def apply_configs_and_reload(
    dnsmasq_template: Path = None,
    dnsmasq_out: Path = None,
    nginx_stream_out: Path = None,
    nginx_http_out: Path = None,
    active_dns_ips: list = None,
    healthy_workers: list = None,
    tls_port: int = 443,
    http_port: int = 80,
    no_service_reload: bool = False,
    allow_dnsmasq_restart: bool = False,
    pools: dict = None,
    service_map: dict = None,
    dns_extra_ips: list = None,
) -> tuple:
    """Атомарно обновляет конфиги nginx worker upstreams, проверяет их и перезагружает nginx."""
    dns_updated = False
    nginx_updated = False
    healthy_workers = healthy_workers or []
    pools = poolrouting.normalize_pools(pools or {})
    service_map = service_map or {}
    domain_pools = domain_pools_from_map(service_map)

    # Обновление nginx worker upstreams (по пулам)
    stream_content = render_nginx_stream_workers(healthy_workers, tls_port=tls_port,
                                                 pools=pools, domain_pools=domain_pools)
    http_content = render_nginx_http_workers(healthy_workers, http_port=http_port,
                                             pools=pools, domain_pools=domain_pools)

    prev_stream = nginx_stream_out.read_text(encoding="utf-8") if nginx_stream_out.is_file() else None
    prev_http = nginx_http_out.read_text(encoding="utf-8") if nginx_http_out.is_file() else None

    if prev_stream != stream_content or prev_http != http_content:
        atomic_write_text(nginx_stream_out, stream_content)
        atomic_write_text(nginx_http_out, http_content)
        nginx_updated = True
        if not no_service_reload and shutil.which("nginx"):
            try:
                test_res = subprocess.run(["nginx", "-t"], capture_output=True, text=True, timeout=15)
            except subprocess.TimeoutExpired:
                test_res = None
            if test_res is None or test_res.returncode != 0:
                err_msg = "timeout" if test_res is None else test_res.stderr
                print(f"[healthcheck] nginx -t failed, rolling back worker configs: {err_msg}",
                      file=sys.stderr)
                if prev_stream is not None:
                    atomic_write_text(nginx_stream_out, prev_stream)
                else:
                    nginx_stream_out.unlink(missing_ok=True)
                if prev_http is not None:
                    atomic_write_text(nginx_http_out, prev_http)
                else:
                    nginx_http_out.unlink(missing_ok=True)
                nginx_updated = False
            elif shutil.which("systemctl"):
                try:
                    subprocess.run(["systemctl", "reload", "nginx"], capture_output=True, text=True, timeout=15)
                except subprocess.TimeoutExpired:
                    print("[healthcheck] systemctl reload nginx timed out", file=sys.stderr)

    return dns_updated, nginx_updated


def worker_probe_params(worker: dict, regions: dict, default_timeout: float,
                        default_fail: int, default_rise: int):
    """Возвращает (timeout, fail_threshold, rise_threshold) с учётом региона воркера."""
    timeout = float(default_timeout)
    fail_thr = max(1, int(default_fail))
    rise_thr = max(1, int(default_rise))
    region = str((worker or {}).get("region") or "").strip().lower()
    rcfg = regions.get(region) if (region and isinstance(regions, dict)) else None
    if isinstance(rcfg, dict):
        raw_t = rcfg.get("probe_timeout")
        if raw_t is not None and not isinstance(raw_t, bool):
            try:
                t = float(raw_t)
                if t > 0:
                    timeout = t
            except (TypeError, ValueError):
                pass
        raw_f = rcfg.get("fail_threshold")
        if raw_f is not None and not isinstance(raw_f, bool):
            try:
                f = int(raw_f)
                if f >= 1:
                    fail_thr = f
            except (TypeError, ValueError):
                pass
        raw_r = rcfg.get("rise_threshold")
        if raw_r is not None and not isinstance(raw_r, bool):
            try:
                r = int(raw_r)
                if r >= 1:
                    rise_thr = r
            except (TypeError, ValueError):
                pass
    return timeout, fail_thr, rise_thr


async def run_cycle(args, state: dict) -> dict:
    """Выполняет один цикл опроса всех воркеров и синхронизирует конфиги при смене состояния."""
    if not args.cluster_config.is_file():
        raise FileNotFoundError(f"cluster config not found: {args.cluster_config}")

    cluster = json.loads(args.cluster_config.read_text(encoding="utf-8"))
    primary_ip = cluster.get("primary") or "153.80.200.170"
    domain = cluster.get("domain") or "free.pereval.top"
    include_primary_in_dns = bool(cluster.get("include_primary_in_dns", False))
    probe_sni = cluster.get("probe_sni") or domain
    pools = poolrouting.normalize_pools(cluster.get("pools") or {})
    regions = cluster.get("regions") if isinstance(cluster.get("regions"), dict) else {}
    service_map = load_service_map(args.service_map)
    raw_workers = [
        w for w in (cluster.get("workers") or [])
        if isinstance(w, dict) and w.get("ip") and w.get("ip") != primary_ip
    ]

    now_ts = int(time.time())
    worker_states = state.setdefault("workers", {})
    current_worker_ips = {w["ip"] for w in raw_workers}
    for stale_ip in list(worker_states.keys()):
        if stale_ip not in current_worker_ips:
            worker_states.pop(stale_ip, None)
    params_by_ip = {
        w["ip"]: worker_probe_params(w, regions, args.timeout, args.fail_threshold, args.rise_threshold)
        for w in raw_workers
    }

    async def check_one(w):
        ip = w["ip"]
        timeout, _f, _r = params_by_ip[ip]
        (tls_ok, tls_ms, tls_err), (http_ok, http_ms, http_err) = await asyncio.gather(
            probe_tls_sni(ip, args.tls_port, probe_sni, timeout, fallback_sni=domain),
            probe_http_healthz(ip, args.http_port, domain, timeout),
        )
        return ip, tls_ok, tls_ms, tls_err, http_ok, http_ms, http_err

    results = await asyncio.gather(*(check_one(w) for w in raw_workers))
    results_by_ip = {r[0]: r[1:] for r in results}

    healthy_workers = []
    status_workers = []

    for idx, w in enumerate(raw_workers, 1):
        ip = w["ip"]
        name = w.get("name") or f"worker-{idx}"
        weight = int(w.get("weight") or 1)
        _t, fail_thr, rise_thr = params_by_ip[ip]
        wstate = worker_states.setdefault(ip, {
            "healthy": True,
            "consecutive_failures": 0,
            "consecutive_successes": 0,
            "last_transition_ts": now_ts,
        })

        tls_ok, tls_ms, tls_err, http_ok, http_ms, http_err = results_by_ip[ip]
        probe_ok = bool(tls_ok and http_ok)
        latency_ms = round(max(tls_ms, http_ms), 2)
        last_error = None if probe_ok else (tls_err or http_err)

        prev_healthy = bool(wstate.get("healthy", True))
        if probe_ok:
            wstate["consecutive_successes"] = int(wstate.get("consecutive_successes", 0)) + 1
            wstate["consecutive_failures"] = 0
            if not prev_healthy and wstate["consecutive_successes"] >= rise_thr:
                wstate["healthy"] = True
                wstate["last_transition_ts"] = now_ts
                print(f"[healthcheck] worker {name} ({ip}) transitioned UP "
                      f"(after {wstate['consecutive_successes']} successes)", file=sys.stderr)
        else:
            wstate["consecutive_failures"] = int(wstate.get("consecutive_failures", 0)) + 1
            wstate["consecutive_successes"] = 0
            if prev_healthy and wstate["consecutive_failures"] >= fail_thr:
                wstate["healthy"] = False
                wstate["last_transition_ts"] = now_ts
                print(f"[healthcheck] worker {name} ({ip}) transitioned DOWN: {last_error} "
                      f"(after {wstate['consecutive_failures']} failures)", file=sys.stderr)

        is_healthy = bool(wstate["healthy"])
        w_pools = [str(p) for p in (w.get("pools") or [poolrouting.DEFAULT_POOL])]
        if is_healthy:
            healthy_workers.append({"ip": ip, "name": name, "weight": weight, "pools": w_pools})

        status_workers.append(OrderedDict([
            ("ip", ip),
            ("name", name),
            ("weight", weight),
            ("pools", w_pools),
            ("status", "up" if is_healthy else "down"),
            ("healthy", is_healthy),
            ("tls_443_ok", tls_ok),
            ("http_80_ok", http_ok),
            ("latency_ms", latency_ms),
            ("consecutive_failures", wstate["consecutive_failures"]),
            ("consecutive_successes", wstate["consecutive_successes"]),
            ("last_transition_ts", wstate["last_transition_ts"]),
            ("last_error", last_error),
        ]))

    # Вычисляем целевой набор IP-адресов для DNS
    if not raw_workers:
        mode = "single"
        fail_open_active = False
        active_dns_ips = [primary_ip]
    elif not healthy_workers:
        mode = "fail_open_primary"
        fail_open_active = True
        active_dns_ips = [primary_ip]
    else:
        mode = "workers"
        fail_open_active = False
        active_dns_ips = []
        if include_primary_in_dns:
            active_dns_ips.append(primary_ip)
        for hw in healthy_workers:
            if hw["ip"] not in active_dns_ips:
                active_dns_ips.append(hw["ip"])

    active_worker_ips = [hw["ip"] for hw in healthy_workers]
    prev_worker_ips = state.get("active_worker_ips")
    prev_dns_ips = state.get("active_dns_ips")

    need_sync = (
        prev_worker_ips != active_worker_ips
        or prev_dns_ips != active_dns_ips
        or not args.nginx_stream_out.is_file()
        or not args.nginx_http_out.is_file()
    )

    if need_sync:
        await asyncio.to_thread(
            apply_configs_and_reload,
            nginx_stream_out=args.nginx_stream_out,
            nginx_http_out=args.nginx_http_out,
            active_dns_ips=active_dns_ips,
            healthy_workers=healthy_workers,
            tls_port=args.tls_port,
            http_port=args.http_port,
            no_service_reload=args.no_service_reload,
            pools=pools,
            service_map=service_map,
            dns_extra_ips=[primary_ip] if (include_primary_in_dns and healthy_workers) else None,
        )
        state["active_worker_ips"] = active_worker_ips
        state["active_dns_ips"] = active_dns_ips

    health_payload = OrderedDict([
        ("updated_at", now_ts),
        ("primary", primary_ip),
        ("domain", domain),
        ("mode", mode),
        ("fail_open_active", fail_open_active),
        ("active_dns_ips", active_dns_ips),
        ("active_worker_ips", active_worker_ips),
        ("pools", OrderedDict(
            (pname, poolrouting.candidates_for(pname, pools,
                                               poolrouting.workers_by_pool(healthy_workers, pools)) or active_dns_ips)
            for pname in pools
        )),
        ("workers", status_workers),
    ])
    atomic_write_text(args.status_out, json.dumps(health_payload, ensure_ascii=False, indent=2) + "\n")
    save_state(args.state_file, state)
    return health_payload


async def daemon_loop(args) -> int:
    state = load_state(args.state_file)
    stop_event = asyncio.Event()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    while not stop_event.is_set():
        try:
            await run_cycle(args, state)
        except Exception as exc:
            print(f"[healthcheck] cycle error: {exc}", file=sys.stderr)
        if args.once:
            break
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=args.interval)
        except asyncio.TimeoutError:
            pass

    return 0


def parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="Активный мониторинг воркеров и автоматический failover для «Перевала»."
    )
    p.add_argument("--cluster-config", type=Path,
                   default=Path("/etc/nginx/geoblock/cluster-nodes.json"),
                   help="путь к cluster-nodes.json")
    p.add_argument("--dnsmasq-template", type=Path,
                   default=Path("/etc/nginx/geoblock/dnsmasq-base.conf"),
                   help="путь к базовому конфигу dnsmasq")
    p.add_argument("--dnsmasq-out", type=Path,
                   default=Path("/etc/dnsmasq.conf"),
                   help="путь к активному /etc/dnsmasq.conf")
    p.add_argument("--nginx-stream-out", type=Path,
                   default=Path("/etc/nginx/geoblock/nginx-workers-stream.conf"),
                   help="путь к nginx-workers-stream.conf")
    p.add_argument("--nginx-http-out", type=Path,
                   default=Path("/etc/nginx/geoblock/nginx-workers-http.conf"),
                   help="путь к nginx-workers-http.conf")
    p.add_argument("--service-map", type=Path,
                   default=Path("/etc/nginx/geoblock/service-map.json"),
                   help="путь к service-map.json (домен -> сервис/пул)")
    p.add_argument("--status-out", type=Path,
                   default=Path("/var/www/geoblock/cluster-health.json"),
                   help="путь к JSON-файлу состояния кластера")
    p.add_argument("--state-file", type=Path,
                   default=Path("/var/lib/pereval-healthcheck/state.json"),
                   help="путь к файлу сохранения состояния гистерезиса")
    p.add_argument("--interval", type=float, default=5.0,
                   help="интервал опроса воркеров в секундах (по умолчанию 5)")
    p.add_argument("--timeout", type=float, default=3.0,
                   help="таймаут одной проверки в секундах (по умолчанию 3)")
    p.add_argument("--fail-threshold", type=int, default=2,
                   help="число ошибок подряд для вывода воркера из пула (по умолчанию 2)")
    p.add_argument("--rise-threshold", type=int, default=2,
                   help="число успешных проверок подряд для возврата воркера (по умолчанию 2)")
    p.add_argument("--min-reload-interval", type=float, default=15.0,
                   help="минимальный интервал между перезапусками dnsmasq в секундах")
    p.add_argument("--tls-port", type=int, default=443,
                   help="TCP-порт TLS SNI прокси на воркерах (по умолчанию 443)")
    p.add_argument("--http-port", type=int, default=80,
                   help="TCP-порт HTTP прокси на воркерах (по умолчанию 80)")
    p.add_argument("--no-service-reload", action="store_true",
                   help="только записывать конфиги без вызова systemctl/nginx/dnsmasq")
    p.add_argument("--once", action="store_true",
                   help="выполнить один цикл проверки и завершиться")
    return p.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    return asyncio.run(daemon_loop(args))


if __name__ == "__main__":
    sys.exit(main())
