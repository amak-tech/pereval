#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Маршрутизация сервисов по пулам воркеров — общий модуль для generate.py,
healthcheck.py и pro_dns.py. Только стандартная библиотека Python 3.

Идея: воркеры объединены в именованные пулы (default, ai, media, ...). У каждого
сервиса есть пул (явно у сервиса, иначе у категории, иначе «default»). Для
сервиса выбирается ОДНА нода пула детерминированно — rendezvous-хэшем
(highest random weight) по строке «имя сервиса + IP ноды». Так все домены одного
сервиса всегда резолвятся в один и тот же IP, а при выпадении ноды пересаживаются
только сервисы, которые были на ней.

Пул без живых нод уходит по цепочке fallback (pools[name].fallback), а если
и там пусто — в «последний резерв» (Primary для Free, все здоровые ноды для Pro).

Совместимо с Python 3.9+.
"""

from collections import OrderedDict
import hashlib
import ipaddress
import math
import threading
import time

DEFAULT_POOL = "default"
DEFAULT_MAX_CLIENTS = 150
DEFAULT_QUOTA_TTL_SEC = 300.0


def hrw_score(key, node_ip):
    """Детерминированный «вес» пары (ключ, нода) для rendezvous-хэша."""
    h = hashlib.blake2b(("%s\x00%s" % (key, node_ip)).encode("utf-8"), digest_size=8)
    return int.from_bytes(h.digest(), "big")


def weighted_hrw_score(key: str, node_ip: str, weight: int = 1) -> float:
    """Детерминированный взвешенный HRW-вес пары (ключ, нода).

    При равных весах порядок нод строго совпадает с hrw_score(key, node_ip),
    а при разных весах вероятность выбора ноды пропорциональна weight.
    """
    raw = hrw_score(key, node_ip)
    # 53 старших бита дают точное число в (0, 1) без округления до 1.0 в float64
    u = ((raw >> 11) + 0.5) / float(1 << 53)
    w = max(1, int(weight or 1))
    return float(w) / (-math.log(u))


def client_subnet_key(ip: str, ipv4_prefix: int = 24, ipv6_prefix: int = 56) -> str:
    """Нормализует IP клиента в ключ подсети ('1.2.3.0/24' или '2001:db8::/56')."""
    raw = str(ip or "").strip()
    if "%" in raw:
        raw = raw.split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(raw)
    except ValueError:
        return raw.lower() or "0.0.0.0/%d" % int(ipv4_prefix)
    mapped = getattr(addr, "ipv4_mapped", None)
    if mapped is not None:
        addr = mapped
    if isinstance(addr, ipaddress.IPv4Address):
        pref = max(0, min(32, int(ipv4_prefix)))
        return str(ipaddress.IPv4Network((addr, pref), strict=False))
    pref = max(0, min(128, int(ipv6_prefix)))
    return str(ipaddress.IPv6Network((addr, pref), strict=False))


def rendezvous_pick(key, candidates):
    """Выбирает одну ноду из candidates по ключу. Пусто -> None."""
    best = None
    best_score = -1
    for ip in candidates:
        score = hrw_score(key, ip)
        if score > best_score or (score == best_score and (best is None or ip < best)):
            best, best_score = ip, score
    return best


def rendezvous_order(key, candidates, weights=None):
    """Все ноды, отсортированные по убыванию веса (первая = выбранная)."""
    if not weights:
        return sorted(candidates, key=lambda ip: (-hrw_score(key, ip), ip))
    scored = []
    for ip in candidates:
        base = hrw_score(key, ip)
        u = ((base >> 11) + 0.5) / float(1 << 53)
        w = max(1, int(weights.get(ip) or 1))
        wscore = float(w) / (-math.log(u))
        scored.append((-wscore, -base, ip))
    scored.sort()
    return [ip for _ws, _b, ip in scored]


class ClientQuotaTracker:
    """Потокобезопасный учёт активных client_key по нодам в скользящем окне ttl_sec (по умолчанию 300 с)."""

    def __init__(self, ttl_sec: float = DEFAULT_QUOTA_TTL_SEC) -> None:
        self.ttl_sec = max(1.0, float(ttl_sec))
        self._lock = threading.Lock()
        self._nodes = {}  # {node_ip: OrderedDict({client_key: expires_at})}

    @staticmethod
    def _now(now: float = None) -> float:
        return time.monotonic() if now is None else float(now)

    def _prune_node_unlocked(self, node_ip: str, ts: float):
        bucket = self._nodes.get(node_ip)
        if not bucket:
            return None
        # Поскольку ttl_sec фиксирован, элементы в OrderedDict отсортированы по expires_at:
        # очистка с головы работает за амортизированное O(1).
        while bucket:
            first_key = next(iter(bucket))
            if bucket[first_key] <= ts:
                bucket.popitem(last=False)
            else:
                break
        if not bucket:
            self._nodes.pop(node_ip, None)
            return None
        return bucket

    def _touch_unlocked(self, node_ip: str, client_key: str, ts: float) -> None:
        bucket = self._nodes.get(node_ip)
        if bucket is None:
            bucket = OrderedDict()
            self._nodes[node_ip] = bucket
        bucket[client_key] = ts + self.ttl_sec
        bucket.move_to_end(client_key)

    def has_active(self, node_ip: str, client_key: str, now: float = None) -> bool:
        if not node_ip or not client_key:
            return False
        ts = self._now(now)
        with self._lock:
            bucket = self._prune_node_unlocked(str(node_ip), ts)
            return bool(bucket and str(client_key) in bucket)

    def refresh_if_active(self, node_ip: str, client_key: str, now: float = None) -> bool:
        """Если client_key активен на node_ip, продлевает его TTL за одну блокировку и возвращает True."""
        if not node_ip or not client_key:
            return False
        ts = self._now(now)
        nip = str(node_ip)
        ck = str(client_key)
        with self._lock:
            bucket = self._prune_node_unlocked(nip, ts)
            if bucket is not None and ck in bucket:
                bucket[ck] = ts + self.ttl_sec
                bucket.move_to_end(ck)
                return True
            return False

    def admit_or_refresh(self, node_ip: str, client_key: str, max_clients: int = None, now: float = None) -> bool:
        """Проверяет квоту и при допуске сразу регистрирует/продлевает клиента за одну блокировку."""
        if not node_ip or not client_key:
            return False
        ts = self._now(now)
        nip = str(node_ip)
        ck = str(client_key)
        limit = int(max_clients) if (max_clients is not None and int(max_clients) > 0) else 0
        with self._lock:
            bucket = self._prune_node_unlocked(nip, ts)
            if bucket is not None and ck in bucket:
                bucket[ck] = ts + self.ttl_sec
                bucket.move_to_end(ck)
                return True
            if limit > 0 and bucket is not None and len(bucket) >= limit:
                return False
            self._touch_unlocked(nip, ck, ts)
            return True

    def active_count(self, node_ip: str, now: float = None) -> int:
        if not node_ip:
            return 0
        ts = self._now(now)
        with self._lock:
            bucket = self._prune_node_unlocked(str(node_ip), ts)
            return len(bucket) if bucket else 0

    def can_admit(self, node_ip: str, client_key: str, max_clients: int = None, now: float = None) -> bool:
        if not node_ip:
            return False
        if max_clients is None or int(max_clients) <= 0:
            return True
        limit = int(max_clients)
        ck = str(client_key or "")
        ts = self._now(now)
        with self._lock:
            bucket = self._prune_node_unlocked(str(node_ip), ts)
            if not bucket:
                return True
            if ck and ck in bucket:
                return True
            return len(bucket) < limit

    def touch(self, node_ip: str, client_key: str, now: float = None) -> None:
        if not node_ip or not client_key:
            return
        ts = self._now(now)
        nip = str(node_ip)
        ck = str(client_key)
        with self._lock:
            self._prune_node_unlocked(nip, ts)
            self._touch_unlocked(nip, ck, ts)

    def prune(self, now: float = None, keep_nodes=None) -> int:
        """Удаляет истёкшие записи и (если задан keep_nodes) ноды, выведенные из кластера."""
        ts = self._now(now)
        keep = {str(n) for n in keep_nodes} if keep_nodes is not None else None
        removed = 0
        with self._lock:
            for nip in list(self._nodes.keys()):
                if keep is not None and nip not in keep:
                    removed += len(self._nodes.pop(nip, ()))
                    continue
                before = len(self._nodes[nip])
                bucket = self._prune_node_unlocked(nip, ts)
                after = len(bucket) if bucket else 0
                removed += before - after
        return removed

    def active_by_node(self, now: float = None) -> dict:
        ts = self._now(now)
        with self._lock:
            out = {}
            for nip in list(self._nodes.keys()):
                bucket = self._prune_node_unlocked(nip, ts)
                if bucket:
                    out[nip] = len(bucket)
            return out


def normalize_pools(pools):
    """Приводит описание пулов к {name: {"fallback": str|None, "strict_allowlist": bool, "note": str, ...}}.

    Принимает словарь из config/*-cluster.yaml / cluster-nodes.json / pro-policy-map.json.
    Пул «default» добавляется всегда.
    """
    out = OrderedDict()
    if isinstance(pools, dict):
        for name, raw in pools.items():
            raw = raw or {}
            if not isinstance(raw, dict):
                raw = {}
            fb = raw.get("fallback")
            mc = raw.get("max_clients")
            max_clients = None
            if mc is not None and not isinstance(mc, bool):
                try:
                    if int(mc) >= 1:
                        max_clients = int(mc)
                except (TypeError, ValueError):
                    max_clients = None
            entry = {
                "fallback": str(fb).strip() if fb else None,
                "strict_allowlist": bool(raw.get("strict_allowlist", False)),
                "note": str(raw.get("note") or ""),
            }
            if max_clients is not None:
                entry["max_clients"] = max_clients
            out[str(name)] = entry
    if DEFAULT_POOL not in out:
        out[DEFAULT_POOL] = {"fallback": None, "strict_allowlist": False, "note": ""}
    return out


def resolve_node_max_clients(
    node_ip: str,
    pool_name: str,
    pools: dict,
    workers: list,
    cluster_max_clients: int = None,
    default_max_clients: int = DEFAULT_MAX_CLIENTS,
) -> int:
    """Возвращает эффективный лимит клиентов для ноды: worker -> pool -> cluster -> default."""
    def _pos_int(val):
        if val is None or isinstance(val, bool):
            return None
        try:
            iv = int(val)
            return iv if iv >= 1 else None
        except (TypeError, ValueError):
            return None

    worker_pools = []
    for w in workers or []:
        wip = w.get("ip") if isinstance(w, dict) else getattr(w, "ip", None)
        if wip == node_ip:
            wmc = w.get("max_clients") if isinstance(w, dict) else getattr(w, "max_clients", None)
            iv = _pos_int(wmc)
            if iv is not None:
                return iv
            wpools = w.get("pools") if isinstance(w, dict) else getattr(w, "pools", None)
            worker_pools = list(wpools or [])
            break

    pools_map = pools if isinstance(pools, dict) else {}
    if pool_name and pool_name in pools_map:
        pinfo = pools_map.get(pool_name) or {}
        if isinstance(pinfo, dict):
            iv = _pos_int(pinfo.get("max_clients"))
            if iv is not None:
                return iv

    pool_limits = []
    for pname in worker_pools:
        pinfo = pools_map.get(pname) or {}
        if isinstance(pinfo, dict):
            iv = _pos_int(pinfo.get("max_clients"))
            if iv is not None:
                pool_limits.append(iv)
    if pool_limits:
        return min(pool_limits)

    iv = _pos_int(cluster_max_clients)
    if iv is not None:
        return iv

    iv = _pos_int(default_max_clients)
    return iv if iv is not None else DEFAULT_MAX_CLIENTS


def pool_chain(pool_name, pools):
    """Цепочка пулов от запрошенного до конца fallback'ов (без циклов)."""
    pools = pools if pools is not None else {}
    chain = []
    seen = set()
    cur = pool_name or DEFAULT_POOL
    while cur and cur not in seen:
        chain.append(cur)
        seen.add(cur)
        info = pools.get(cur) or {}
        cur = info.get("fallback") if isinstance(info, dict) else None
    if DEFAULT_POOL not in seen:
        chain.append(DEFAULT_POOL)
    return chain


def workers_by_pool(workers, pools, extra_ips=None):
    """{pool: [ip, ...]} из списка воркеров [{ip, pools:[...]}].

    extra_ips (например, Primary при include_primary_in_dns) добавляются во все пулы.
    Воркер без поля pools попадает в «default».
    """
    out = OrderedDict((name, []) for name in pools)
    for w in workers or []:
        ip = w.get("ip") if isinstance(w, dict) else getattr(w, "ip", None)
        if not ip:
            continue
        wpools = w.get("pools") if isinstance(w, dict) else getattr(w, "pools", None)
        wpools = list(wpools or [DEFAULT_POOL])
        for pname in wpools:
            out.setdefault(pname, [])
            if ip not in out[pname]:
                out[pname].append(ip)
    for ip in extra_ips or []:
        for pname in out:
            if ip not in out[pname]:
                out[pname].append(ip)
    return out


def candidates_for(pool_name, pools, healthy_by_pool):
    """Первый непустой набор нод по цепочке пулов. Пусто -> []."""
    for pname in pool_chain(pool_name, pools):
        ips = healthy_by_pool.get(pname) or []
        if ips:
            return list(ips)
    return []


def pick(service_key, pool_name, pools, healthy_by_pool, last_resort=None):
    """IP ноды для сервиса: пул -> fallback-цепочка -> last_resort -> None."""
    cands = candidates_for(pool_name, pools, healthy_by_pool)
    if not cands:
        cands = list(last_resort or [])
    return rendezvous_pick(service_key, cands) if cands else None


def _node_limit(node_ip, pool_name, pools, node_limits):
    if isinstance(node_limits, dict):
        if (pool_name, node_ip) in node_limits:
            return node_limits[(pool_name, node_ip)]
        if node_ip in node_limits:
            return node_limits[node_ip]
    if isinstance(pools, dict) and pool_name in pools:
        pinfo = pools.get(pool_name) or {}
        if isinstance(pinfo, dict) and pinfo.get("max_clients") is not None:
            return pinfo.get("max_clients")
    return None


def iter_pool_candidate_tiers(
    pool_name,
    pools,
    healthy_by_pool,
    last_resort=None,
    preferred_region=None,
    worker_regions=None,
):
    """Возвращает упорядоченные непустые тиры кандидатов (pool_name, [ip, ...]).

    Политика fallback — «пул важнее региона»:
      pool/region -> pool/other -> fallback_pool/region -> fallback_pool/other -> ...
    Если во всей цепочке пулов нет ни одной живой ноды, применяет ту же разбивку к last_resort.
    При preferred_region=None каждый пул даёт один тир со всеми его здоровыми воркерами.
    """
    healthy_by_pool = healthy_by_pool if isinstance(healthy_by_pool, dict) else {}
    pref = str(preferred_region or "").strip().lower() or None
    wreg = worker_regions if isinstance(worker_regions, dict) else {}

    def _split(ips):
        if not pref or not wreg:
            return [ips]
        matched = [ip for ip in ips if wreg.get(ip) == pref]
        others = [ip for ip in ips if wreg.get(ip) != pref]
        out = []
        if matched:
            out.append(matched)
        if others:
            out.append(others)
        return out

    tiers = []
    for pname in pool_chain(pool_name, pools):
        ips = list(healthy_by_pool.get(pname) or [])
        if not ips:
            continue
        for group in _split(ips):
            tiers.append((pname, group))
    if tiers:
        return tiers

    cands = list(last_resort or [])
    if not cands:
        return []
    base_pool = pool_name or DEFAULT_POOL
    return [(base_pool, group) for group in _split(cands)]


def pick_for_client(
    client_key: str,
    pool_name: str,
    pools: dict,
    healthy_by_pool: dict,
    last_resort: list = None,
    weights: dict = None,
    node_limits: dict = None,
    quota_tracker: ClientQuotaTracker = None,
    now: float = None,
    preferred_region: str = None,
    worker_regions: dict = None,
    preview: bool = False,
    enforce_max_clients: bool = True,
    preferred_ip: str = None,
    skip_sticky: bool = False,
):
    """Выбирает IP ноды пула для пользователя с учётом региона, sticky-сессии, весов и квоты max_clients.

    enforce_max_clients=False сохраняет привязки и учёт клиентов без отказа по квоте.
    preview=True проверяет те же условия без регистрации клиента и продления TTL.

    1. Строит упорядоченные тиры через iter_pool_candidate_tiers() («пул важнее региона»).
    2. Внутри тира упорядочивает ноды по взвешенному HRW от ключа '<pool>\\x00<client_key>'.
    3. Если quota_tracker задан:
       - если клиент уже активен на одной из нод тира — продлевает сессию и возвращает её;
       - иначе выбирает первую ноду тира со свободным слотом (< max_clients);
       - если все ноды тира заполнены, переходит к следующему тиру (другой регион пула -> fallback-пул);
       - если все ноды во всех тирах заполнены, возвращает None (DNS отвечает SERVFAIL).
    """
    ck = str(client_key or "").strip() or DEFAULT_POOL
    tiers = iter_pool_candidate_tiers(
        pool_name,
        pools,
        healthy_by_pool,
        last_resort=last_resort,
        preferred_region=preferred_region,
        worker_regions=worker_regions,
    )
    for pname, ips in tiers:
        hrw_key = "%s\x00%s" % (pname, ck)
        ordered = rendezvous_order(hrw_key, ips, weights=weights)
        # Временный выбор Free действует только внутри исходного пула.
        if pname == pool_name and preferred_ip in ordered:
            ordered.remove(preferred_ip)
            ordered.insert(0, preferred_ip)
        if quota_tracker is None:
            return ordered[0] if ordered else None

        active = quota_tracker.has_active if preview else quota_tracker.refresh_if_active
        admit = quota_tracker.can_admit if preview else quota_tracker.admit_or_refresh
        # Сначала сохраняем привязку, если у клиента уже есть активная сессия в этом тире
        # При смене/сбросе маршрута прежний слот остаётся учтённым до конца
        # окна, но не должен отменять выбор клиента или возврат к HRW.
        if not skip_sticky:
            for ip in ordered:
                if active(ip, ck, now=now):
                    return ip

        # Для нового клиента ищем первую ноду со свободным слотом
        for ip in ordered:
            limit = _node_limit(ip, pname, pools, node_limits) if enforce_max_clients else None
            if admit(ip, ck, limit, now=now):
                return ip

    return None


def effective_pool(service_pool, category_pool):
    """Пул сервиса: у сервиса > у категории > default."""
    return (service_pool or category_pool or DEFAULT_POOL).strip() or DEFAULT_POOL


# ------------------------------------------------ рендер nginx worker-конфигов


def _upstream_name(kind, pool_name):
    safe = "".join(ch if (ch.isalnum() or ch == "_") else "_" for ch in pool_name)
    return "pereval_%s_pool_%s" % (kind, safe)


def _map_width(entries):
    return max((len("." + d) for d, _ in entries), default=10) + 2


def render_stream_workers(pools, healthy_by_pool, domain_pools, weights=None,
                          tls_port=443, header=""):
    """nginx-workers-stream.conf для Primary: upstream на пул + map SNI -> upstream.

    domain_pools: {domain: pool} только для доменов, чей пул отличается от default
    (остальные уходят в default через map default). Пул без нод берёт ноды по
    fallback-цепочке; если цепочка пуста — прямой выход на origin.
    """
    weights = weights or {}
    lines = [header] if header else []
    if not any(healthy_by_pool.get(p) for p in pools):
        lines.extend([
            "map $sni_allow_target $sni_upstream {",
            "    default           $sni_allow_target;",
            '    "__WORKERS__"     $ssl_preread_server_name:443;',
            "}",
            "",
        ])
        return "\n".join(lines)

    pool_targets = OrderedDict()
    for pname in pools:
        ips = candidates_for(pname, pools, healthy_by_pool)
        if not ips:
            pool_targets[pname] = "$ssl_preread_server_name:443"
            continue
        uname = _upstream_name("stream", pname)
        pool_targets[pname] = uname
        lines.append("upstream %s {" % uname)
        lines.append("    hash $pereval_client_subnet consistent;")
        for ip in ips:
            lines.append("    server %s:%d weight=%d max_fails=2 fail_timeout=10s;"
                         % (ip, tls_port, int(weights.get(ip) or 1)))
        lines.append("}")
        lines.append("")

    entries = [(d, p) for d, p in sorted(domain_pools.items()) if p != DEFAULT_POOL and p in pool_targets]
    width = _map_width(entries)
    lines.append("map $ssl_preread_server_name $sni_pool_upstream {")
    lines.append("    hostnames;")
    lines.append("    %-*s %s;" % (width, "default", pool_targets[DEFAULT_POOL]))
    for d, p in entries:
        lines.append("    %-*s %s;" % (width, "." + d, pool_targets[p]))
    lines.append("}")
    lines.append("")
    lines.extend([
        "map $sni_allow_target $sni_upstream {",
        '    "127.0.0.1:9"     127.0.0.1:9;',
        '    "127.0.0.1:8443"  127.0.0.1:8443;',
        "    default           $sni_pool_upstream;",
        '    "__WORKERS__"     $sni_pool_upstream;',
        "}",
        "",
    ])
    return "\n".join(lines)


def render_http_workers(pools, healthy_by_pool, domain_pools, weights=None,
                        http_port=80, header=""):
    """nginx-workers-http.conf для Primary: upstream на пул + map Host -> upstream."""
    weights = weights or {}
    lines = [header] if header else []
    if not any(healthy_by_pool.get(p) for p in pools):
        lines.extend([
            "map $http_allow_target $http_upstream {",
            "    default           $http_allow_target;",
            '    "__WORKERS__"     $host;',
            "}",
            "",
        ])
        return "\n".join(lines)

    pool_targets = OrderedDict()
    for pname in pools:
        ips = candidates_for(pname, pools, healthy_by_pool)
        if not ips:
            pool_targets[pname] = "$host"
            continue
        uname = _upstream_name("http", pname)
        pool_targets[pname] = uname
        lines.append("upstream %s {" % uname)
        lines.append("    hash $pereval_client_subnet consistent;")
        for ip in ips:
            lines.append("    server %s:%d weight=%d max_fails=2 fail_timeout=10s;"
                         % (ip, http_port, int(weights.get(ip) or 1)))
        lines.append("    keepalive 32;")
        lines.append("}")
        lines.append("")

    entries = [(d, p) for d, p in sorted(domain_pools.items()) if p != DEFAULT_POOL and p in pool_targets]
    width = _map_width(entries)
    lines.append("map $host $http_pool_upstream {")
    lines.append("    hostnames;")
    lines.append("    %-*s %s;" % (width, "default", pool_targets[DEFAULT_POOL]))
    for d, p in entries:
        lines.append("    %-*s %s;" % (width, "." + d, pool_targets[p]))
    lines.append("}")
    lines.append("")
    lines.extend([
        "map $http_allow_target $http_upstream {",
        '    ""                "";',
        "    default           $http_pool_upstream;",
        '    "__WORKERS__"     $http_pool_upstream;',
        "}",
        "",
    ])
    return "\n".join(lines)
