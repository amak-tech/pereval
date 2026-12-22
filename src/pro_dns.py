#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Персональный DNS-сервер «Перевал Pro» (pereval-pro-dns.service).

Работает на DNS-ноде Pro от непривилегированного пользователя (pereval-dns) с
CAP_NET_BIND_SERVICE, в одном процессе и одном цикле asyncio. Только стандартная
библиотека Python 3.9+. Слушатели:
  * UDP и TCP :53 на публичном IP (--listen-ip) — классический DNS, подписчик
    опознаётся по IP-адресу источника (карта `ips` политики). TCP — по RFC 7766:
    2-байтовый префикс длины, конвейер нескольких запросов в одном соединении,
    ответы могут приходить не по порядку, таймаут простоя и лимит in-flight.
  * DoT :853 (--dot-port) — TLS терминирует сам демон (ssl.SSLContext из
    --cert/--key). Токен подписчика — первая метка SNI вида
    <token>.<pro_domain>; SNI нет или он чужой — REFUSED и закрытие соединения
    (fail closed). SIGHUP перечитывает сертификат без рестарта.
  * DoH на 127.0.0.1:8057 (--doh-listen) за nginx: nginx превращает
    https://<pro_domain>/dns/<token> в /dns-query + заголовки X-Pereval-Token и
    X-Real-IP. Нет/неизвестен токен — HTTP 403. Также GET /healthz и
    GET /metrics.json (только счётчики).

Политика доступа (tokens, ips, override воркеров) приходит из control plane по
long-poll GET /api/internal/v1/policy и кешируется в --policy-cache; каталог
доменов/пулов/воркеров — из pro-policy-map.json (генерируется generate.py).
Для домена из каталога подписчику в режиме proxy отдаётся синтезированная
A-запись с IP воркера его пула, для AAAA/HTTPS/SVCB/ANY — пустой NOERROR
(NODATA). Если маршрут не найден или исчерпана квота, на эти запросы отвечаем
SERVFAIL. Прочие типы запросов форвардятся в локальный dnsmasq
(--upstream) через UdpDnsPool с TCP-fallback при TC.

Побочные эффекты: новые IP подписчиков немедленно уходят в control plane
(ACL для nftables на воркерах), активность — пачками раз в 5 секунд, с
хэшами IP (суточная соль), а не адресами. Имена запросов и IP клиентов в
логи не попадают — только счётчики.

Здоровье воркеров проверяется каждые 5 секунд (TLS ClientHello с SNI на :443 и
GET /healthz на :80, гистерезис 2/2 по умолчанию). Резервный Pro DNS проверяет
обе пробы через зеркало и при отсутствии рабочих пар отвечает SERVFAIL.
Состояние пишется в --health-out (pro-health.json).
"""

import argparse
import hashlib
import asyncio
import json
import os
import re
import secrets
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import time
from collections import OrderedDict
from pathlib import Path

# dnscommon.py, healthcheck.py и poolrouting.py лежат рядом (репозиторий) или в
# /usr/local/lib/pereval (сервер)
for _cand in (os.path.dirname(os.path.abspath(__file__)), "/usr/local/lib/pereval"):
    if _cand not in sys.path:
        sys.path.insert(0, _cand)
import dnscommon  # noqa: E402
import healthcheck  # noqa: E402
import poolrouting  # noqa: E402

LOG_PREFIX = "[pro-dns]"
TOKEN_RE = re.compile(r"^[a-z2-7]{20}$")
MODES = ("proxy", "plain", "deny")
NODATA_QTYPES = frozenset((dnscommon.QTYPE_AAAA, dnscommon.QTYPE_HTTPS, dnscommon.QTYPE_SVCB, dnscommon.QTYPE_ANY))
DEFAULT_QPS_LIMIT = 50
RATE_BURST_FACTOR = 2.0          # ёмкость token bucket = qps_limit * фактор
ACL_REPORT_INTERVAL = 600        # повторно сообщать IP подписчика не чаще раза в 10 минут
ACL_FRESH_TTL = 3600.0           # после этого окна (меньше 2ч TTL в CP) снова ждём синхронизацию ACL
ACL_SYNC_TIMEOUT = 0.5           # макс. ожидание подтверждения нового Pro IP в CP перед выдачей A-записи
ACL_SYNC_GRACE = 0.05            # короткая пауза после 200 от CP на доставку ACL до воркеров
ACTIVITY_FLUSH_INTERVAL = 5.0
RECENT_WINDOW = 300              # «активные токены» в метриках — за последние 5 минут
POLICY_API = "/api/internal/v1/policy"
ACTIVITY_API = "/api/internal/v1/dns/activity"
NGINX_WORKERS_HEADER = "# Обновлено автоматически pereval-free-dns (pro_dns.py)"
NGINX_RELOAD_TIMEOUT = 10.0

# Решения по запросу (ключи счётчиков)
D_SERVFAIL = "servfail"
D_REFUSED = "refused"            # неизвестная личность / deny / битый запрос
D_RATELIMIT = "ratelimited"
D_SYNTH_A = "synth_a"            # подменённая A-запись воркера
D_NODATA = "nodata"              # AAAA/HTTPS/SVCB проксируемого домена
D_FORWARD = "forward"            # ушёл в upstream (dnsmasq)
D_FORMERR = "formerr"
D_DROP = "drop"


def log(msg: str):
    print("%s %s" % (LOG_PREFIX, msg), file=sys.stderr, flush=True)


def now_ts() -> float:
    return time.time()


def atomic_write_json(path: Path, obj) -> None:
    healthcheck.atomic_write_text(Path(path), json.dumps(obj, ensure_ascii=False, indent=2) + "\n")


def token_from_sni(server_name, pro_domain: str):
    """Токен из SNI «<token>.<pro_domain>». None, если SNI нет, домен чужой или токен
    не похож на 20 символов base32 (a-z, 2-7)."""
    if not server_name or not pro_domain:
        return None
    sni = str(server_name).strip().rstrip(".").lower()
    suffix = "." + pro_domain.strip().rstrip(".").lower()
    if not sni.endswith(suffix):
        return None
    label = sni[:-len(suffix)]
    if "." in label or not TOKEN_RE.match(label):
        return None
    return label


# =============================================================================
# Каталог доменов (pro-policy-map.json)
# =============================================================================


def _client_limit(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        limit = int(value)
    except (TypeError, ValueError):
        return None
    return limit if limit >= 1 else None


class PolicyMap:
    """Каталог: домены -> {service, category_id, tier, pool}, категории, пулы, воркеры, passthrough."""

    def __init__(self, data: dict = None):
        data = data if isinstance(data, dict) else {}
        self.tier = str(data.get("tier") or "pro").strip().lower()
        self.domain = str(data.get("domain") or "").strip().rstrip(".").lower()
        self.free_domains = [
            str(d).strip().rstrip(".").lower()
            for d in (data.get("free_domains") or [])
            if str(d).strip()
        ]
        self.check_domain = str(data.get("check_domain") or "").strip().rstrip(".").lower()
        self.dns_ip = str(data.get("dns_ip") or "").strip()
        self.check_ip = str(data.get("check_ip") or self.dns_ip or "").strip()
        self.primary = str(data.get("primary") or self.dns_ip or "").strip()
        self.include_primary_in_dns = bool(data.get("include_primary_in_dns", False))
        self.probe_sni = str(data.get("probe_sni") or self.domain or "").strip()
        self.enforce_max_clients = data.get("enforce_max_clients") is not False
        self.max_clients = _client_limit(data.get("max_clients"))
        self.primary_max_clients = _client_limit(data.get("primary_max_clients"))
        self.pools = poolrouting.normalize_pools(data.get("pools") or {})
        self.proxy_checks = {host: pool for pool, host in (data.get("proxy_checks") or {}).items()
                             if pool in self.pools}
        self.regions = dict(data.get("regions") or {}) if isinstance(data.get("regions"), dict) else {}
        self.workers = [
            dict(w) for w in (data.get("workers") or [])
            if isinstance(w, dict) and w.get("ip")
        ]
        # Ключи HRW и квот остаются адресами выходов. Подмена только на границе DNS.
        self.mirrors = data.get("mirrors")
        if self.mirrors is not None:
            exits = {w["ip"] for w in self.workers}
            if (not self.mirrors or set(self.mirrors) != exits
                    or len(set(self.mirrors.values())) != len(exits)
                    or any(dnscommon.normalize_ip(ip) != ip or ip in exits for ip in self.mirrors.values())):
                raise ValueError("invalid mirror pairs")
        self.categories = OrderedDict()
        for cat in data.get("categories") or []:
            if isinstance(cat, dict) and cat.get("id"):
                self.categories[str(cat["id"])] = cat
        self.passthrough = frozenset(
            str(d).strip().rstrip(".").lower()
            for d in (data.get("passthrough") or [])
            if str(d).strip()
        )
        self.domains = {}
        for dom, info in (data.get("domains") or {}).items():
            if not isinstance(info, dict):
                continue
            key = str(dom).strip().rstrip(".").lower()
            if not key:
                continue
            self.domains[key] = {
                "service": str(info.get("service") or key),
                "category_id": str(info.get("category_id") or ""),
                "tier": str(info.get("tier") or ""),
                "pool": str(info.get("pool") or poolrouting.DEFAULT_POOL),
                "admin_only": bool(info.get("admin_only", False)),
            }

    @classmethod
    def load(cls, path) -> "PolicyMap":
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        catalog = cls(data)
        if not catalog.domains or len(catalog.domains) != len(data["domains"]):
            raise ValueError("empty or invalid domain catalog")
        return catalog

    def is_passthrough(self, qname: str) -> bool:
        """Суффиксная проверка по списку passthrough (домены, которые нельзя проксировать)."""
        name = (qname or "").strip().rstrip(".").lower()
        if not name or not self.passthrough:
            return False
        labels = name.split(".")
        for i in range(len(labels) - 1):
            if ".".join(labels[i:]) in self.passthrough:
                return True
        return False

    def match(self, qname: str):
        """Суффиксное совпадение: отбрасываем метки слева до первого попадания.
        Возвращает (домен_каталога, info) или (None, None)."""
        name = (qname or "").strip().rstrip(".").lower()
        if not name or not self.domains:
            return None, None
        labels = name.split(".")
        for i in range(len(labels) - 1):  # TLD в одиночку не проверяем
            cand = ".".join(labels[i:])
            info = self.domains.get(cand)
            if info is not None:
                return cand, info
        return None, None


# =============================================================================
# Политика доступа (control plane)
# =============================================================================


class Policy:
    """Снимок политики: tokens, ips, override воркеров, версия."""

    def __init__(self, version: int = 0, generated_at: str = "", tokens: dict = None,
                 ips: dict = None, workers=None, source: str = "none"):
        self.version = int(version or 0)
        self.generated_at = str(generated_at or "")
        self.tokens = tokens or {}
        self.ips = ips or {}
        self.workers = workers  # None -> воркеры из pro-policy-map.json
        self.source = source
        self.loaded_at = now_ts()

    @staticmethod
    def _norm_user(raw: dict, default_qps: int) -> dict:
        raw = raw if isinstance(raw, dict) else {}
        mode = str(raw.get("mode") or "proxy").strip().lower()
        if mode not in MODES:
            mode = "deny"
        disabled = raw.get("disabled_categories") or []
        if not isinstance(disabled, (list, tuple, set)):
            disabled = []
        try:
            qps = int(raw.get("qps_limit") or default_qps)
        except (TypeError, ValueError):
            qps = default_qps
        pref_reg = raw.get("preferred_region")
        if isinstance(pref_reg, str):
            pref_reg = pref_reg.strip().lower() or None
        else:
            pref_reg = None
        return {
            "user_id": str(raw.get("user_id") or ""),
            "mode": mode,
            "disabled_categories": frozenset(str(c) for c in disabled),
            "preferred_region": pref_reg,
            "qps_limit": max(1, qps),
            "is_admin": bool(raw.get("is_admin", False)),
        }

    @classmethod
    def from_dict(cls, data: dict, source: str = "cp", default_qps: int = DEFAULT_QPS_LIMIT) -> "Policy":
        if not isinstance(data, dict):
            raise ValueError("policy must be a JSON object")
        tokens = {}
        for tok, raw in (data.get("tokens") or {}).items():
            key = str(tok).strip().lower()
            if not TOKEN_RE.match(key):
                continue
            tokens[key] = cls._norm_user(raw, default_qps)
        ips = {}
        for ip, raw in (data.get("ips") or {}).items():
            key = dnscommon.normalize_ip(ip)
            if key is None:
                continue
            ips[key] = cls._norm_user(raw, default_qps)
        workers = data.get("workers")
        if workers is not None:
            workers = [dict(w) for w in workers if isinstance(w, dict) and w.get("ip")] if isinstance(workers, list) else None
        return cls(data.get("version") or 0, data.get("generated_at") or "", tokens, ips, workers, source)

    def to_dict(self) -> dict:
        def _dump(u):
            d = {
                "user_id": u["user_id"],
                "mode": u["mode"],
                "disabled_categories": sorted(u["disabled_categories"]),
                "qps_limit": u["qps_limit"],
            }
            if u.get("preferred_region"):
                d["preferred_region"] = u["preferred_region"]
            if u.get("is_admin"):
                d["is_admin"] = True
            return d
        return {
            "version": self.version,
            "generated_at": self.generated_at,
            "tokens": {k: _dump(v) for k, v in self.tokens.items()},
            "ips": {k: _dump(v) for k, v in self.ips.items()},
            "workers": self.workers,
        }


class Identity:
    """Кто спрашивает: kind = token | ip | none; key — токен или IP; user — запись
    политики (None, если неизвестен); client_ip — адрес клиента (для ACL)."""

    __slots__ = ("kind", "key", "user", "client_ip")

    def __init__(self, kind: str, key, user, client_ip):
        self.kind = kind
        self.key = key
        self.user = user
        self.client_ip = client_ip

    @property
    def token(self):
        return self.key if self.kind == "token" else None

    @property
    def known(self) -> bool:
        return self.user is not None

    @property
    def mode(self) -> str:
        return self.user["mode"] if self.user else "deny"


# =============================================================================
# Ограничитель скорости, измеритель QPS, здоровье воркеров
# =============================================================================


class TokenBucketLimiter:
    """Token bucket на ключ (токен или IP): refill = rate/с, ёмкость = rate * burst."""

    def __init__(self, burst_factor: float = RATE_BURST_FACTOR, max_entries: int = 100000):
        self.burst_factor = max(1.0, float(burst_factor))
        self.max_entries = max(1, int(max_entries))
        self.buckets = OrderedDict()  # key -> [tokens, last_ts]

    @staticmethod
    def _now(now: float = None) -> float:
        return time.monotonic() if now is None else float(now)

    def allow(self, key: str, rate: float, now: float = None) -> bool:
        ts = self._now(now)
        rate = max(0.1, float(rate))
        cap = rate * self.burst_factor
        b = self.buckets.get(key)
        if b is None:
            if len(self.buckets) >= self.max_entries:
                self.buckets.popitem(last=False)
            self.buckets[key] = [cap - 1.0, ts]
            return True
        self.buckets.move_to_end(key)
        tokens, last = b
        dt = max(0.0, ts - last)
        tokens = min(cap, tokens + dt * rate)
        if tokens >= 1.0:
            b[0] = tokens - 1.0
            b[1] = ts
            return True
        b[0] = tokens
        b[1] = ts
        return False

    def prune(self, now: float = None, idle: float = 600.0) -> int:
        ts = self._now(now)
        stale = [k for k, b in self.buckets.items() if ts - b[1] > idle]
        for k in stale:
            del self.buckets[k]
        return len(stale)


class QpsMeter:
    """Скользящее окно 60 секунд по секундным корзинам."""

    def __init__(self, window: int = 60):
        self.window = window
        self.slots = [0] * window
        self.stamps = [-1] * window
        self.total = 0

    def hit(self, now: float = None, n: int = 1):
        sec = int(now_ts() if now is None else now)
        idx = sec % self.window
        if self.stamps[idx] != sec:
            self.stamps[idx] = sec
            self.slots[idx] = 0
        self.slots[idx] += n
        self.total += n

    def qps(self, now: float = None) -> float:
        sec = int(now_ts() if now is None else now)
        acc = 0
        for i in range(self.window):
            if sec - self.stamps[i] < self.window and self.stamps[i] >= 0:
                acc += self.slots[i]
        return round(acc / float(self.window), 2)


class WorkerHealth:
    """Гистерезис UP/DOWN по воркерам и список живых."""

    def __init__(self, fail_threshold: int = 2, rise_threshold: int = 2):
        self.fail_threshold = max(1, fail_threshold)
        self.rise_threshold = max(1, rise_threshold)
        self.states = {}  # ip -> dict

    def update(self, ip: str, name: str, ok: bool, latency_ms: float, err, now: float,
               fail_threshold: int = None, rise_threshold: int = None):
        f_thr = max(1, int(fail_threshold)) if fail_threshold is not None else self.fail_threshold
        r_thr = max(1, int(rise_threshold)) if rise_threshold is not None else self.rise_threshold
        st = self.states.setdefault(ip, {
            "name": name, "healthy": True, "fails": 0, "rises": 0,
            "last_transition_ts": int(now), "last_error": None, "latency_ms": 0.0,
        })
        st["name"] = name
        st["latency_ms"] = round(latency_ms, 2)
        st["last_error"] = None if ok else err
        if ok:
            st["rises"] += 1
            st["fails"] = 0
            if not st["healthy"] and st["rises"] >= r_thr:
                st["healthy"] = True
                st["last_transition_ts"] = int(now)
                log("worker %s (%s) UP" % (name, ip))
        else:
            st["fails"] += 1
            st["rises"] = 0
            if st["healthy"] and st["fails"] >= f_thr:
                st["healthy"] = False
                st["last_transition_ts"] = int(now)
                log("worker %s (%s) DOWN: %s" % (name, ip, err))
        return st["healthy"]

    def forget_missing(self, keep_ips):
        for ip in list(self.states):
            if ip not in keep_ips:
                del self.states[ip]

    def is_healthy(self, ip: str) -> bool:
        st = self.states.get(ip)
        return True if st is None else bool(st["healthy"])


# =============================================================================
# Отчёты в control plane: ACL (новые IP) и активность (хэши IP)
# =============================================================================


class ActivityTracker:
    """Копит ACL-события и активность по (token, user_id, ip_hash) для POST в CP."""

    def __init__(self, salt_seed: str, max_ips_per_day: int = 100,
                 acl_interval: float = ACL_REPORT_INTERVAL, max_entries: int = 50000,
                 acl_fresh_ttl: float = ACL_FRESH_TTL):
        self.salt_seed = salt_seed
        self.max_ips_per_day = max(1, int(max_ips_per_day))
        self.acl_interval = acl_interval
        self.acl_fresh_ttl = acl_fresh_ttl
        self.max_entries = max_entries
        self.known_ips = OrderedDict()      # (key, ip) -> last_reported_ts
        self.acl_confirmed = OrderedDict()  # (key, ip) -> last_confirmed_by_cp_ts
        self.acl_waiters = {}      # (key, ip) -> asyncio.Event (ожидание доставки нового IP в CP)
        self.pending_acl = OrderedDict()  # (key, ip) -> {"ip","token","user_id"}
        self.activity = {}         # (token|None, user_id, ip_hash) -> [queries, first, last]
        self.token_ips = {}        # token -> set(ip_hash) за сутки UTC
        self.pending_alerts = OrderedDict()  # token -> alert dict
        self.alerted_counts = {}   # token -> последний count, о котором сообщали
        self.day = dnscommon.utc_day()
        # asyncio.Event создаётся уже внутри цикла (см. attach_loop): в Python 3.9
        # Event, созданный вне цикла, привязывается к другому loop.
        self.acl_event = None
        self.dropped = 0

    def attach_loop(self):
        """Создаёт событие «есть новые ACL» внутри работающего цикла asyncio."""
        if self.acl_event is None:
            self.acl_event = asyncio.Event()
            if self.pending_acl:
                self.acl_event.set()

    def _notify_acl(self):
        if self.acl_event is not None:
            self.acl_event.set()

    def _rotate_day(self, now: float):
        day = dnscommon.utc_day(now)
        if day != self.day:
            self.day = day
            self.token_ips.clear()
            self.alerted_counts.clear()

    def record(self, ident: Identity, now: float = None, count_activity: bool = True):
        """Учитывает один запрос известного подписчика.
        Возвращает asyncio.Event, если новый/просроченный IP ещё ждёт подтверждения ACL в CP."""
        if not ident.known:
            return None
        now = now_ts() if now is None else now
        self._rotate_day(now)
        user = ident.user
        ip = ident.client_ip or ""
        token = ident.token
        ip_hash = dnscommon.hash_ip(ip, self.salt_seed, self.day) if ip else ""
        acl_wait_ev = None

        # ACL: только режим proxy — воркеры открывают порты 80/443 этому IP
        if user["mode"] == "proxy" and ip:
            k = (ident.key, ip)
            last = self.known_ips.get(k)
            if last is None or now - last >= self.acl_interval:
                self.known_ips[k] = now
                self.known_ips.move_to_end(k)
                while len(self.known_ips) > self.max_entries:
                    self.known_ips.popitem(last=False)
                if k not in self.pending_acl and len(self.pending_acl) < self.max_entries:
                    self.pending_acl[k] = {"ip": ip, "token": token, "user_id": user["user_id"]}
                    self._notify_acl()
            confirmed_ts = self.acl_confirmed.get(k)
            needs_sync = confirmed_ts is None or (now - confirmed_ts >= self.acl_fresh_ttl)
            if self.acl_event is not None and needs_sync and (k in self.pending_acl or k in self.acl_waiters):
                ev = self.acl_waiters.get(k)
                if ev is None:
                    ev = asyncio.Event()
                    self.acl_waiters[k] = ev
                acl_wait_ev = ev

        if not count_activity:
            return acl_wait_ev

        # Активность: без IP, только хэш
        ak = (token, user["user_id"], ip_hash)
        ent = self.activity.get(ak)
        if ent is None:
            if len(self.activity) >= self.max_entries:
                self.dropped += 1
                return acl_wait_ev
            self.activity[ak] = [1, int(now), int(now)]
        else:
            ent[0] += 1
            ent[2] = int(now)

        # Слишком много разных IP у одного токена за сутки (ограничиваем размер set)
        if token and ip_hash:
            s = self.token_ips.get(token)
            if s is None:
                if len(self.token_ips) < self.max_entries:
                    s = set()
                    self.token_ips[token] = s
            if s is not None and ip_hash not in s and len(s) <= self.max_ips_per_day:
                s.add(ip_hash)
                cnt = len(s)
                if cnt > self.max_ips_per_day and self.alerted_counts.get(token) != cnt:
                    self.alerted_counts[token] = cnt
                    self.pending_alerts[token] = {
                        "type": "too_many_ips", "token": token,
                        "user_id": user["user_id"], "count": cnt,
                    }
        return acl_wait_ev

    def mark_acl_flushed(self, payload: dict, now: float = None):
        """Отмечает ACL-записи из успешно отправленного payload как принятые CP и будит ожидающих."""
        now = now_ts() if now is None else now
        for ent in payload.get("acl") or []:
            k = (ent.get("token") or ent.get("ip"), ent.get("ip"))
            self.acl_confirmed[k] = now
            self.acl_confirmed.move_to_end(k)
            while len(self.acl_confirmed) > self.max_entries:
                self.acl_confirmed.popitem(last=False)
            ev = self.acl_waiters.pop(k, None)
            if ev is not None:
                ev.set()

    def prune_known_ips(self, now: float = None, ttl: float = 86400.0) -> int:
        now = now_ts() if now is None else now
        stale = [k for k, ts in self.known_ips.items() if now - ts > ttl]
        for k in stale:
            del self.known_ips[k]
        for k in [k for k, ts in self.acl_confirmed.items() if now - ts > ttl]:
            del self.acl_confirmed[k]
        for k in [k for k in self.acl_waiters if k not in self.pending_acl and k not in self.known_ips]:
            ev = self.acl_waiters.pop(k, None)
            if ev is not None:
                ev.set()
        return len(stale)

    def has_pending(self) -> bool:
        return bool(self.pending_acl or self.activity or self.pending_alerts)

    def build_payload(self, node: str, health: dict, now: float = None) -> dict:
        """Снимает накопленное и формирует тело POST /dns/activity."""
        now = now_ts() if now is None else now
        acl = list(self.pending_acl.values())
        self.pending_acl = OrderedDict()
        if self.acl_event is not None:
            self.acl_event.clear()
        activity = []
        for (token, user_id, ip_hash), (q, first, last) in self.activity.items():
            activity.append({
                "token": token, "user_id": user_id, "ip_hash": ip_hash,
                "queries": q, "first_seen": first, "last_seen": last,
            })
        self.activity = {}
        alerts = list(self.pending_alerts.values())
        self.pending_alerts = OrderedDict()
        return {
            "node": node,
            "ts": int(now),
            "acl": acl,
            "activity": activity,
            "alerts": alerts,
            "health": health,
        }

    def requeue(self, payload: dict, notify: bool = True):
        """Возвращает неотправленное обратно (после ошибки POST)."""
        for ent in payload.get("acl") or []:
            k = (ent.get("token") or ent.get("ip"), ent.get("ip"))
            if k not in self.pending_acl and len(self.pending_acl) < self.max_entries:
                self.pending_acl[k] = ent
        if notify and self.pending_acl:
            self._notify_acl()
        for ent in payload.get("activity") or []:
            ak = (ent.get("token"), ent.get("user_id"), ent.get("ip_hash"))
            cur = self.activity.get(ak)
            if cur is None:
                if len(self.activity) < self.max_entries:
                    self.activity[ak] = [ent["queries"], ent["first_seen"], ent["last_seen"]]
                else:
                    self.dropped += 1
            else:
                cur[0] += ent["queries"]
                cur[1] = min(cur[1], ent["first_seen"])
                cur[2] = max(cur[2], ent["last_seen"])
        for al in payload.get("alerts") or []:
            self.pending_alerts.setdefault(al.get("token"), al)


# =============================================================================
# Клиент control plane
# =============================================================================


class ControlPlane:
    """GET/POST JSON к control plane с Bearer-секретом."""

    def __init__(self, origin: str, secret: str, timeout: float = 15.0, ca_file: str = None):
        self.origin = origin.rstrip("/")
        self.secret = secret
        self.timeout = timeout
        self.ssl_context = None
        if self.origin.lower().startswith("https://"):
            self.ssl_context = ssl.create_default_context(cafile=ca_file) if ca_file else ssl.create_default_context()

    def _headers(self, extra: dict = None) -> dict:
        h = {"Authorization": "Bearer %s" % self.secret}
        if extra:
            h.update(extra)
        return h

    async def get_json(self, path: str, timeout: float = None):
        resp = await dnscommon.http_request(
            self.origin + path, "GET", headers=self._headers(),
            timeout=timeout or self.timeout, ssl_context=self.ssl_context,
        )
        return resp.status, _parse_json_body(resp)

    async def post_json(self, path: str, obj, timeout: float = None):
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        resp = await dnscommon.http_request(
            self.origin + path, "POST", headers=self._headers({"Content-Type": "application/json"}),
            body=body, timeout=timeout or self.timeout, ssl_context=self.ssl_context,
        )
        return resp.status, _parse_json_body(resp)


def _parse_json_body(resp):
    if not resp.body:
        return None
    try:
        return json.loads(resp.body.decode("utf-8"))
    except Exception:
        return None


# =============================================================================
# Сам сервер
# =============================================================================


class RouteSwitches:
    """Одноразовые пробы и маршруты. У Pro срок None, у Free — скользящая неделя."""
    FREE_TTL = 7 * 86400
    PROBE_TTL = 60
    MAX_ROUTES = 20000

    def __init__(self, path, quota_ttl, *, permanent):
        self.permanent = permanent
        self._write_lock = None
        self.path = Path(path) if path else None
        self.quota_ttl = quota_ttl
        self.routes = {}
        self.probes = OrderedDict()
        self.changes = {}
        self.dirty = False
        self.renewed = False
        self.last_save = 0.0
        if self.path and self.path.exists():
            try:
                now = now_ts()
                for digest, pool, ip, until in json.loads(self.path.read_text()):
                    # При обновлении переносим только ещё действующие временные привязки.
                    active = isinstance(until, (float, int)) and now < until <= now + self.FREE_TTL
                    if ((active or (self.permanent and until is None))
                            and isinstance(digest, str) and isinstance(pool, str)
                            and isinstance(ip, str) and len(self.routes) < self.MAX_ROUTES):
                        self.routes[digest, pool] = (ip, None if self.permanent else until)
                self.dirty = True
            except (OSError, ValueError, TypeError):
                log("warning: cannot load cached routes")

    @staticmethod
    def digest(key):
        return hashlib.sha256(key.encode()).hexdigest()

    @classmethod
    def slot(cls, key, pool):
        return cls.digest(key), pool

    def preference(self, key, pool, shared_pools=()):
        if not self.routes:
            return None, False
        slot = self.slot(key, pool)
        route = self.routes.get(slot)
        # Воркер может обслуживать несколько пулов. Квота у них общая,
        # но активный слот ручного маршрута не должен менять выбор соседнего пула.
        if not route:
            return None, any((slot[0], other) in self.routes for other in shared_pools)
        ip, until = route
        if until is None:
            return ip, True
        now = now_ts()
        return (ip if now < until else None), now < until + self.quota_ttl

    def renew(self, key, pool, worker):
        slot = self.slot(key, pool)
        ip, until = self.routes.get(slot, (None, 0))
        now = now_ts()
        if ip == worker and until is not None and now < until < now + self.FREE_TTL:
            self.routes[slot] = (ip, now + self.FREE_TTL)
            self.renewed = True

    def status(self, key, pools):
        now = now_ts()
        result = {}
        for pool in pools:
            ip, until = self.routes.get(self.slot(key, pool), (None, 0))
            if ip and (until is None or until > now):
                # В Pro показываем сохранённый выход даже при временном failover.
                result[pool] = ip if until is None else until
        return result

    def prune(self):
        now = now_ts()
        while self.probes and next(iter(self.probes.values()))["until"] <= now:
            self.probes.popitem(last=False)
        self.changes = {k: hits for k, hits in self.changes.items() if hits[-1] > now - 3600}
        for slot, (ip, until) in list(self.routes.items()):
            if until is not None and until <= now:
                if ip:
                    self.dirty = True
                    self.routes[slot] = (None, until)
                if until + self.quota_ttl <= now:
                    del self.routes[slot]

    @property
    def write_lock(self):
        # В Python 3.9 Lock привязывается к циклу при создании.
        if self._write_lock is None:
            self._write_lock = asyncio.Lock()
        return self._write_lock

    async def flush(self, periodic=False):
        async with self.write_lock:
            await self._flush(periodic)

    async def _flush(self, periodic=False):
        self.prune()
        # Продления объединяем в один снимок в минуту. Смена, сброс и
        # истечение срока записываются уже в ближайшем цикле healthcheck.
        save_renewals = self.renewed and (not periodic or time.monotonic() - self.last_save >= 60)
        if self.path and (self.dirty or save_renewals):
            rows = [[digest, pool, ip, until] for (digest, pool), (ip, until) in self.routes.items() if ip]
            self.dirty = False
            self.renewed = False
            try:
                await asyncio.to_thread(atomic_write_json, self.path, rows)
                self.last_save = time.monotonic()
            except OSError:
                self.dirty = True
                log("warning: cannot save cached routes")
                return False
        return True

    async def handle_request(self, srv, data):
        if not self.permanent or not self.path or data.get("action") not in ("apply", "reset"):
            return self.request(srv, data)
        # Подтверждаем постоянный выбор и сброс только после атомарной записи.
        async with self.write_lock:
            key, pool = data.get("user_id"), data.get("pool")
            if not isinstance(key, str) or not isinstance(pool, str):
                return 400, {"error": "invalid"}
            slot = self.slot(key, pool)
            previous = self.routes.get(slot)
            hits = self.changes.get(slot[0])
            status, result = self.request(srv, data)
            if status == 200 and not await self._flush():
                if previous is None:
                    self.routes.pop(slot, None)
                else:
                    self.routes[slot] = previous
                if hits is None:
                    self.changes.pop(slot[0], None)
                else:
                    self.changes[slot[0]] = hits
                return 503, {"error": "storage"}
            return status, result

    def resolve_probe(self, host, key):
        probe = self.probes.get(host)
        if probe and probe["key"] == key and probe["until"] > now_ts():
            probe["seen"] = True
            return probe["ip"]
        return None

    def request(self, srv, data):
        pool, action = data.get("pool"), data.get("action")
        if not isinstance(pool, str) or pool not in srv.policy_map.pools:
            return 400, {"error": "invalid"}
        region = None
        if srv.tier == "free":
            ip = dnscommon.normalize_ip(data.get("ip"))
            if not ip or ":" in ip:
                return 400, {"error": "invalid"}
            key = srv.identify_free(ip).key
        else:
            # CP передаёт ID пользователя из сессии, сам DNS проверяет свою политику.
            key = data.get("user_id")
            if not isinstance(key, str) or key not in srv.proxy_users:
                return 403, {"error": "inactive"}
            region = srv.proxy_users[key]
        slot = self.slot(key, pool)
        current = srv.pick_worker(key, pool, region, preview=True)
        now = now_ts()
        if action == "reset":
            if slot in self.routes:
                self.routes[slot] = (None, now)
                self.dirty = True
        else:
            hits = [t for t in self.changes.get(slot[0], ()) if t > now - 3600]
            if len(hits) >= 5 or (hits and hits[-1] > now - 60):
                return 429, {"error": "limit"}

            def available(worker):
                limit = srv.node_limits.get((pool, worker)) if srv.policy_map.enforce_max_clients else None
                # В резервном DNS current — адрес зеркала, квоты и /ping — адрес выхода.
                return (worker in srv.healthy_by_pool.get(pool, ())
                        and worker in srv.all_worker_ips and srv.entry_ip(worker) != current
                        and (not region or srv.worker_regions.get(worker) == region)
                        and srv.quota_tracker.can_admit(worker, key, limit))

            if action == "prepare":
                candidates = [w for w in srv.healthy_by_pool.get(pool, ()) if available(w)]
                if not candidates or not srv.check_domain.startswith("check."):
                    return 409, {"error": "region" if region else "unavailable"}
                hosts = []
                for worker in secrets.SystemRandom().sample(candidates, min(len(candidates), 10)):
                    host = "check-s%s-proxy.%s" % (secrets.token_hex(12), srv.check_domain.removeprefix("check."))
                    self.probes[host] = dict(key=key, pool=pool, ip=worker, current=current, region=region,
                                             until=now + self.PROBE_TTL, seen=False)
                    if len(self.probes) > 10000:
                        self.probes.popitem(last=False)
                    hosts.append(host)
                return 200, {"hosts": hosts}

            host = data.get("host")
            probe = self.probes.get(host) if isinstance(host, str) else None
            if (action != "apply" or not probe or not probe["seen"] or probe["until"] <= now
                    or probe["key"] != key or probe["pool"] != pool or probe["region"] != region
                    or probe["current"] != current
                    or probe["ip"] != data.get("worker") or not available(probe["ip"])):
                return 409, {"error": "stale"}
            if slot not in self.routes and len(self.routes) >= self.MAX_ROUTES:
                return 503, {"error": "busy"}
            del self.probes[host]
            self.changes[slot[0]] = hits + [now]
            self.routes[slot] = (probe["ip"], None if self.permanent else now + self.FREE_TTL)
            self.dirty = True
        selected = self.status(key, [pool]).get(pool)
        result = {"route": srv.pick_worker(key, pool, region, preview=True),
                  "until": None if self.permanent else selected, "ttl": srv.args.answer_ttl}
        if self.permanent:
            result["pinned"] = selected
        return 200, result


class ProDnsServer:
    """Состояние и логика демона: политика, маршрутизация, слушатели, фоновые циклы."""

    def __init__(self, args, policy_map: PolicyMap, policy: Policy):
        self.args = args
        self.policy_map = policy_map
        self.policy = policy
        self.tier = (getattr(args, "tier", None) or policy_map.tier or "pro").strip().lower()
        if self.tier in ("free", "dedicated"):
            args.no_cp = True
        self.pro_domain = (args.pro_domain or policy_map.domain or "").strip().rstrip(".").lower()
        self.probe_sni = policy_map.probe_sni or self.pro_domain
        self.check_domain = (policy_map.check_domain or "").strip().rstrip(".").lower()
        self.check_ip = (
            getattr(args, "check_ip", None)
            or policy_map.check_ip
            or args.listen_ip
            or policy_map.dns_ip
            or ""
        ).strip()
        self.started_at = now_ts()
        self._last_cache_prune = self.started_at
        self.stop_event = None

        cache_size = getattr(args, "cache_size", 50000)
        self.cache = dnscommon.DnsCache(max_entries=cache_size) if cache_size and cache_size > 0 else None
        self.upstream = dnscommon.UdpDnsPool(
            args.upstream,
            pool_size=args.udp_pool,
            timeout=args.upstream_timeout,
            cache=self.cache,
        )
        self.quota_tracker = poolrouting.ClientQuotaTracker(ttl_sec=getattr(args, "quota_ttl", 300.0))
        self.switches = (RouteSwitches(getattr(args, "route_cache", None), self.quota_tracker.ttl_sec,
                                       permanent=self.tier == "pro")
                         if self.tier in ("free", "pro") else None)
        self.proxy_users = {}
        self.default_max_clients = int(
            getattr(args, "max_clients", None)
            or policy_map.max_clients
            or poolrouting.DEFAULT_MAX_CLIENTS
        )
        self.weights = {}
        self.node_limits = {}
        self.last_resort_ips = []

        self.limiter = TokenBucketLimiter()
        self.qps = QpsMeter()
        self.counters = OrderedDict((k, 0) for k in (
            "queries", "udp", "tcp", "dot", "doh",
            D_SYNTH_A, D_NODATA, D_FORWARD, D_SERVFAIL, D_REFUSED, D_RATELIMIT, D_FORMERR, D_DROP,
            "unknown_identity", "deny_mode", "plain_mode", "proxy_mode",
            "upstream_errors", "dot_no_token", "doh_forbidden", "truncated_udp",
            "over_quota", "policy_updates", "policy_errors", "activity_posts", "activity_post_errors",
            "acl_sync_waits", "acl_sync_timeouts",
        ))
        self.recent_idents = OrderedDict()  # key -> last_seen (для метрики активных токенов)
        self._max_recent_idents = 100000

        salt_seed = "%s:%s" % (self.pro_domain or "pereval-pro", policy_map.dns_ip or args.listen_ip or "")
        self.tracker = ActivityTracker(salt_seed, max_ips_per_day=args.max_ips_per_day)

        self.health = WorkerHealth(args.fail_threshold, args.rise_threshold)
        self.healthy_by_pool = OrderedDict()
        self.all_worker_ips = []
        self.fail_open = False
        self.recompute_routing()
        self.sync_switch_policy()

        self.cp = None
        if not args.no_cp:
            if not args.cp_origin or not args.node_secret:
                raise SystemExit("CP_ORIGIN и NODE_SECRET обязательны (или укажите --no-cp)")
            self.cp = ControlPlane(args.cp_origin, args.node_secret, timeout=args.cp_timeout, ca_file=args.cp_ca_file)

        self.tls_ctx = None       # актуальный контекст (переключается в sni_callback)
        self.listen_ctx = None    # контекст, с которым создан слушатель :853
        self.servers = []
        self.udp_transports = []
        self.udp_listeners = []
        self.tasks = []
        self._tcp_conns = 0
        self._max_tcp_conns = max(1, int(args.max_tcp_conns))
        self._doh_server = None
        self._active_writers = set()
        self._idle_writers = set()

    # --------------------------------------------------------------- политика

    def workers(self) -> list:
        """Список воркеров: override из политики (если не null) или из каталога."""
        if self.policy.workers is not None:
            if self.policy_map.mirrors:
                return [w for w in self.policy.workers if w.get("ip") in self.policy_map.mirrors]
            return self.policy.workers
        return self.policy_map.workers

    def recompute_routing(self):
        """Пересчитывает healthy_by_pool, веса, лимиты max_clients и список всех IP воркеров."""
        workers = self.workers()
        self.all_worker_ips = []
        self.weights = {}
        self.worker_regions = {}
        self.node_limits = {}
        self.shared_pools = {}
        for w in workers:
            pools = set(w.get("pools") or [])
            if len(pools) > 1:
                for pool in pools:
                    self.shared_pools.setdefault(pool, set()).update(pools - {pool})
            ip = str(w.get("ip"))
            if ip not in self.all_worker_ips:
                self.all_worker_ips.append(ip)
            self.weights[ip] = max(1, int(w.get("weight") or 1))
            reg = w.get("region")
            if isinstance(reg, str) and reg.strip():
                self.worker_regions[ip] = reg.strip().lower()
            for pname in self.policy_map.pools:
                self.node_limits[(pname, ip)] = poolrouting.resolve_node_max_clients(
                    ip, pname, self.policy_map.pools, workers,
                    cluster_max_clients=self.policy_map.max_clients,
                    default_max_clients=self.default_max_clients,
                )
            self.node_limits[ip] = poolrouting.resolve_node_max_clients(
                ip, "", self.policy_map.pools, workers,
                cluster_max_clients=self.policy_map.max_clients,
                default_max_clients=self.default_max_clients,
            )
        if self.policy_map.primary:
            pip = self.policy_map.primary
            primary_limit = self.policy_map.primary_max_clients if self.tier == "free" else None
            for pname in (*self.policy_map.pools, ""):
                key = (pname, pip) if pname else pip
                self.node_limits.setdefault(key, primary_limit or poolrouting.resolve_node_max_clients(
                    pip, pname, self.policy_map.pools, workers,
                    cluster_max_clients=self.policy_map.max_clients,
                    default_max_clients=self.default_max_clients,
                ))

        self.health.forget_missing(set(self.all_worker_ips))
        healthy = [w for w in workers if self.route_healthy(w["ip"])]
        self.fail_open = bool(workers and not healthy and self.tier == "free" and self.policy_map.primary)
        extra_ips = (
            [self.policy_map.primary]
            if (self.tier == "free" and self.policy_map.include_primary_in_dns and self.policy_map.primary)
            else None
        )
        if self.tier == "free" and (not workers or self.fail_open) and self.policy_map.primary:
            self.healthy_by_pool = OrderedDict((p, [self.policy_map.primary]) for p in self.policy_map.pools)
        else:
            self.healthy_by_pool = poolrouting.workers_by_pool(healthy, self.policy_map.pools, extra_ips=extra_ips)
        if self.tier == "free" and self.policy_map.primary:
            self.last_resort_ips = [self.policy_map.primary]
        else:
            self.last_resort_ips = [w["ip"] for w in healthy]

    def sync_switch_policy(self):
        if self.tier != "pro":
            return
        # И токены (включая ротацию), и привязанные IP используют один ключ HRW.
        self.proxy_users = {
            user["user_id"]: user.get("preferred_region")
            for records in (self.policy.tokens, self.policy.ips) for user in records.values()
            if user.get("user_id") and user.get("mode") == "proxy"
        }

    def apply_policy(self, policy: Policy, persist: bool = True):
        prev_version = self.policy.version
        self.policy = policy
        self.recompute_routing()
        self.sync_switch_policy()
        self.counters["policy_updates"] += 1
        if persist and self.args.policy_cache:
            try:
                atomic_write_json(self.args.policy_cache, policy.to_dict())
            except Exception as exc:
                log("warning: cannot write policy cache %s: %s" % (self.args.policy_cache, exc))
        log("policy v%d applied (%s): %d tokens, %d ips, workers override=%s (prev v%d)" % (
            policy.version, policy.source, len(policy.tokens), len(policy.ips),
            "yes" if policy.workers is not None else "no", prev_version))

    def reload_policy_map(self):
        try:
            updated = PolicyMap.load(self.args.policy_map)
            if bool(updated.mirrors) != bool(self.policy_map.mirrors):
                raise ValueError("changing DNS role requires restart")
            if updated.mirrors != self.policy_map.mirrors:
                self.health.states.clear()
            self.policy_map = updated
            if not self.pro_domain:
                self.pro_domain = self.policy_map.domain
            self.probe_sni = self.policy_map.probe_sni or self.pro_domain
            self.check_domain = (self.policy_map.check_domain or "").strip().rstrip(".").lower()
            self.check_ip = (
                getattr(self.args, "check_ip", None)
                or self.policy_map.check_ip
                or self.args.listen_ip
                or self.policy_map.dns_ip
                or ""
            ).strip()
            if self.cache is not None:
                self.cache.clear()
            self.recompute_routing()
            self.sync_switch_policy()
            self._schedule_nginx_sync()
            log("policy map reloaded: %d domains, %d passthrough, %d workers" % (
                len(self.policy_map.domains), len(self.policy_map.passthrough), len(self.policy_map.workers)))
        except Exception as exc:
            log("warning: policy map reload failed, keeping previous: %s" % exc)

    # ------------------------------------------------------------- личности

    def identify_free(self, client_ip) -> Identity:
        ip = dnscommon.normalize_ip(client_ip) if client_ip else None
        eff_ip = ip or "127.0.0.1"
        client_key = poolrouting.client_subnet_key(eff_ip, ipv4_prefix=32, ipv6_prefix=64)
        user = {
            "user_id": client_key,
            "mode": "proxy",
            "disabled_categories": frozenset(),
            "qps_limit": max(1, int(self.args.default_qps)),
            "is_admin": False,
        }
        return Identity("ip", client_key, user, eff_ip)

    def identify_token(self, token, client_ip) -> Identity:
        tok = (token or "").strip().lower()
        if not TOKEN_RE.match(tok):
            return Identity("none", None, None, client_ip)
        if self.tier == "dedicated":
            digest = hashlib.sha256(("pereval-secret:" + tok).encode("ascii")).hexdigest()
            return self.dedicated_identity(digest, client_ip)
        return Identity("token", tok, self.policy.tokens.get(tok), client_ip)

    def dedicated_identity(self, digest, client_ip):
        user = self.policy.tokens.get(digest)
        if user and user["until"] is not None and user["until"] <= now_ts():
            user = None
        return Identity("token", digest, user, client_ip)


    def identify_ip(self, client_ip) -> Identity:
        if self.tier == "free":
            return self.identify_free(client_ip)
        ip = dnscommon.normalize_ip(client_ip) if client_ip else None
        if ip is None:
            return Identity("none", None, None, None)
        return Identity("ip", ip, self.policy.ips.get(ip), ip)

    def _sticky_client_key(self, ident: Identity, service_name: str = "") -> str:
        if self.tier == "free":
            return str(
                ident.key
                or poolrouting.client_subnet_key(
                    ident.client_ip or "127.0.0.1", ipv4_prefix=32, ipv6_prefix=64
                )
            )
        uid = (ident.user.get("user_id") if ident.user else "") or ""
        if uid:
            return str(uid)
        if ident.key:
            return str(ident.key)
        if ident.client_ip:
            return poolrouting.client_subnet_key(ident.client_ip)
        return service_name or poolrouting.DEFAULT_POOL

    def _rate_limit_key(self, ident: Identity) -> str:
        """Ключ rate-limit: для Free — конкретный IP (/32), чтобы CGNAT в одной /24 не мешали друг другу;
        для Pro — ключ личности (токен или привязанный IP)."""
        if self.tier == "free" and ident.client_ip:
            return str(ident.client_ip)
        return str(ident.key)

    # ------------------------------------------------------------- решения

    def route_healthy(self, ip):
        if self.policy_map.mirrors:
            state = self.health.states.get(ip)
            if not state or not state.get("verified"):
                return False
        return self.health.is_healthy(ip)

    def entry_ip(self, ip):
        return self.policy_map.mirrors[ip] if self.policy_map.mirrors else ip

    def pick_worker(self, key, pool, region=None, now=None, preview=False, renew=False):
        preferred, skip = None, False
        if self.switches:
            preferred, skip = self.switches.preference(key, pool, self.shared_pools.get(pool, ()))
            # Несовместимая с регионом привязка сохраняется до сброса пользователем.
            if preferred and region and self.worker_regions.get(preferred) != region:
                preferred = None
        ip = poolrouting.pick_for_client(
            key, pool, self.policy_map.pools, self.healthy_by_pool,
            preferred_ip=preferred, skip_sticky=skip,
            last_resort=self.last_resort_ips, weights=self.weights,
            enforce_max_clients=self.policy_map.enforce_max_clients,
            node_limits=self.node_limits, quota_tracker=self.quota_tracker, now=now,
            preferred_region=region, worker_regions=self.worker_regions, preview=preview,
        )
        if renew and not preview and self.switches and preferred and ip == preferred:
            self.switches.renew(key, pool, ip)
        return self.entry_ip(ip) if ip else None

    def decide(self, q: dnscommon.Question, ident: Identity, now: float = None):
        """Чистая функция решения: (действие, детали). Действия: refused | ratelimited |
        forward | synth_a | nodata | servfail. Для synth_a детали = IP входного узла."""
        action, detail, _info = self._decide(q, ident, now)
        return action, detail

    def _decide(self, q: dnscommon.Question, ident: Identity, now: float = None):
        if self.tier == "dedicated":
            # Revalidate every query on persistent connections after a revoke or rotation.
            ident = (self.dedicated_identity(ident.key, ident.client_ip) if ident.kind == "token"
                     else self.identify_ip(ident.client_ip))
        if not ident.known:
            return D_REFUSED, "unknown", None
        mode = ident.mode
        if mode == "deny":
            return D_REFUSED, "deny", None
        if not self.limiter.allow(self._rate_limit_key(ident), ident.user["qps_limit"], now):
            return D_RATELIMIT, None, None
        if mode == "plain":
            return D_FORWARD, "plain", None
        return self._route_proxy(q, ident, now)

    def _route_proxy(self, q: dnscommon.Question, ident: Identity, now: float):
        """Выбор маршрута без повторного списания QPS и учёта активности."""
        # Без каталога нельзя отличить обычный домен от проксируемого.
        if self.tier != "dedicated" and not self.policy_map.domains:
            return D_SERVFAIL, "no_catalog", None
        if q.qclass not in (dnscommon.QCLASS_IN, dnscommon.QCLASS_ANY):
            return D_FORWARD, "class", None
        qname_norm = (q.qname or "").strip().rstrip(".").lower()
        if self.check_domain and qname_norm == self.check_domain and self.check_ip:
            if q.qtype == dnscommon.QTYPE_A:
                return D_SYNTH_A, self.check_ip, None
            if q.qtype in NODATA_QTYPES:
                return D_NODATA, self.check_domain, None
            return D_FORWARD, "qtype", None
        if (self.switches and qname_norm.startswith("check-s")
                and qname_norm.partition(".")[2] == self.check_domain.removeprefix("check.")
                and re.fullmatch(r"check-s[a-f0-9]{24}-proxy", qname_norm.split(".", 1)[0])):
            if q.qtype == dnscommon.QTYPE_A:
                ip = self.switches.resolve_probe(qname_norm, self._sticky_client_key(ident))
                if ip and ip in self.all_worker_ips and self.route_healthy(ip):
                    return D_SYNTH_A, self.entry_ip(ip), None
            return D_NODATA, qname_norm, None
        pool = self.policy_map.proxy_checks.get(qname_norm)
        if pool and self.tier != "dedicated":
            # Проба проходит через настоящий SNI-релей, но не занимает место в пуле.
            if q.qtype in NODATA_QTYPES:
                return D_NODATA, qname_norm, None
            if q.qtype == dnscommon.QTYPE_A:
                region = ident.user.get("preferred_region") if self.tier == "pro" else None
                ip = self.pick_worker(self._sticky_client_key(ident), pool, region, now, preview=True)
                if ip:
                    return D_SYNTH_A, ip, None
            return D_NODATA, qname_norm, None
        if self.policy_map.is_passthrough(q.qname):
            return D_FORWARD, "passthrough", None
        dom, info = self.policy_map.match(q.qname)
        if info is None:
            return D_FORWARD, "nomatch", None
        if info.get("admin_only") and (self.tier != "pro" or not ident.user.get("is_admin")):
            return D_FORWARD, "admin_only", info
        if info["category_id"] and info["category_id"] in ident.user["disabled_categories"]:
            return D_FORWARD, "disabled", info
        if q.qtype == dnscommon.QTYPE_A or q.qtype in NODATA_QTYPES:
            if self.tier == "dedicated":
                if q.qtype == dnscommon.QTYPE_A:
                    return D_SYNTH_A, self.policy_map.dns_ip, info
                return D_NODATA, dom, info
            sticky_key = self._sticky_client_key(ident, info["service"])
            preferred_region = ident.user.get("preferred_region") if self.tier == "pro" else None
            # Продлевает выбор Free только выдача адреса выбранного узла для сервиса.
            ip = self.pick_worker(sticky_key, info["pool"], preferred_region, now,
                                  renew=self.tier == "free" and q.qtype == dnscommon.QTYPE_A)
            if ip is None:
                if self.policy_map.mirrors:
                    return D_SERVFAIL, "no_mirror", info
                if self.policy_map.enforce_max_clients and self.last_resort_ips:
                    self.counters["over_quota"] += 1
                    return D_SERVFAIL, "over_quota", info
                return D_SERVFAIL, "noworker", info
            if q.qtype == dnscommon.QTYPE_A:
                return D_SYNTH_A, ip, info
            return D_NODATA, dom, info
        return D_FORWARD, "qtype", info

    async def forward(self, wire: bytes, tcp_fallback: bool, q: dnscommon.Question = None) -> bytes:
        try:
            return await self.upstream.query(wire, tcp_fallback=tcp_fallback)
        except Exception:
            self.counters["upstream_errors"] += 1
            return dnscommon.build_servfail(wire, q=q)

    async def resolve(self, wire: bytes, ident: Identity, transport: str, tcp_fallback: bool = True,
                      q: dnscommon.Question = None):
        """Полный путь запроса: учёт, решение, ответ. None — молча отбросить."""
        now = now_ts()
        mono = time.monotonic()
        self.counters["queries"] += 1
        self.counters[transport] += 1
        self.qps.hit(now)
        if ident.known:
            self.recent_idents[ident.key] = now
            self.recent_idents.move_to_end(ident.key)
            if len(self.recent_idents) > self._max_recent_idents:
                self.recent_idents.popitem(last=False)
            self.counters[ident.mode + "_mode"] += 1
        else:
            self.counters["unknown_identity"] += 1

        if q is None:
            try:
                q = dnscommon.parse_question(wire)
            except ValueError:
                try:
                    resp = dnscommon.build_header_only(wire, dnscommon.RCODE_FORMERR)
                except ValueError:
                    self.counters[D_DROP] += 1
                    return None
                self.counters[D_FORMERR] += 1
                return resp

        action, detail, matched_info = self._decide(q, ident, mono)
        if action in (D_REFUSED, D_RATELIMIT):
            self.counters[action] += 1
            return dnscommon.build_refused(wire, q=q)
        if self.tier == "dedicated" and ident.kind == "token" and self.args.applied_file:
            user = self.policy.tokens.get(ident.key)
            access = (ident.key, ident.client_ip)
            if user and ident.client_ip and now - self.dedicated_clients.get(access, 0) >= 30:
                self.dedicated_clients[access] = int(now)
                self.dedicated_clients.move_to_end(access)
                while len(self.dedicated_clients) > 128:
                    self.dedicated_clients.popitem(last=False)
                self.dedicated_seen[user["user_id"]] = int(now)
                self.ack_dedicated()
            if action == D_SYNTH_A and ident.client_ip not in self.policy.ips:
                for _ in range(20):
                    try:
                        clients = json.loads(Path(self.args.applied_file).with_name("clients.json").read_text())
                        if clients.get("version") == self.dedicated_version and ident.client_ip in clients["ips"]:
                            break
                    except (OSError, KeyError, ValueError):
                        pass
                    await asyncio.sleep(.05)
                else:
                    self.counters[D_SERVFAIL] += 1
                    return dnscommon.build_servfail(wire, q=q)
        # дальше запрос легитимен — учитываем активность (в Pro; admin_only-сервисы не пишем в статистику запросов)
        acl_wait_ev = None
        if self.tier == "pro" and action != D_SERVFAIL:
            is_admin_svc = bool(matched_info and matched_info.get("admin_only"))
            acl_wait_ev = self.tracker.record(ident, now, count_activity=not is_admin_svc)
        if action == D_SYNTH_A:
            is_check_beacon = bool(
                self.check_domain and (q.qname or "").strip().rstrip(".").lower() == self.check_domain
            )
            if (
                not is_check_beacon
                and acl_wait_ev is not None
                and self.cp is not None
                and self.args.acl_sync_timeout > 0
            ):
                routing = self.healthy_by_pool
                self.counters["acl_sync_waits"] += 1
                try:
                    await asyncio.wait_for(acl_wait_ev.wait(), timeout=self.args.acl_sync_timeout)
                    if self.args.acl_sync_grace > 0:
                        await asyncio.sleep(self.args.acl_sync_grace)
                except asyncio.TimeoutError:
                    self.counters["acl_sync_timeouts"] += 1
                # Пока ждали ACL, health_cycle или SIGHUP могли заменить таблицу
                # маршрутов. Не выдаём старое зеркало ещё на один TTL.
                if self.policy_map.mirrors and routing is not self.healthy_by_pool:
                    action, detail, _ = self._route_proxy(q, ident, time.monotonic())
        self.counters[action] += 1
        if action == D_SERVFAIL:
            return dnscommon.build_servfail(wire, q=q)
        if action == D_SYNTH_A:
            return dnscommon.build_response(
                wire, [dnscommon.a_record(q.qname, detail, self.args.answer_ttl)], q=q
            )
        if action == D_NODATA:
            return dnscommon.build_nodata(wire, q=q)
        return await self.forward(wire, tcp_fallback, q=q)

    # ----------------------------------------------------------- UDP :53

    async def handle_udp(self, data: bytes, addr, transport):
        ident = self.identify_ip(addr[0])
        q = None
        try:
            q = dnscommon.parse_question(data)
        except ValueError:
            pass
        resp = await self.resolve(data, ident, "udp", tcp_fallback=False, q=q)
        if resp is None:
            return
        limit = dnscommon.MIN_UDP_PAYLOAD
        if q is not None and q.has_edns:
            limit = min(max(dnscommon.MIN_UDP_PAYLOAD, q.edns_payload), 4096)
        if len(resp) > limit:
            self.counters["truncated_udp"] += 1
            try:
                resp = dnscommon.build_truncated(data, q=q)
            except ValueError:
                return
        try:
            transport.sendto(resp, addr)
        except Exception:
            pass

    # ----------------------------------------------------------- TCP :53 / DoT :853

    async def _serve_stream(self, reader, writer, ident: Identity, transport: str):
        """Общий обработчик DNS-over-TCP (RFC 7766) и DoT: конвейер запросов, ответы
        не по порядку, лимит in-flight на соединение, таймаут простоя. Неопознанному
        клиенту отвечаем REFUSED на первый запрос и закрываем соединение."""
        args = self.args
        lock = asyncio.Lock()
        inflight = asyncio.Semaphore(args.tcp_max_inflight)
        pending = set()
        close_after_first = not ident.known

        async def one(msg: bytes):
            try:
                resp = await self.resolve(msg, ident, transport, tcp_fallback=True)
                if resp is None:
                    return
                async with lock:
                    writer.write(dnscommon.frame_tcp(resp))
                    await asyncio.wait_for(writer.drain(), timeout=min(10.0, args.tcp_idle_timeout))
            except Exception:
                pass
            finally:
                inflight.release()

        self._active_writers.add(writer)
        try:
            while not (self.stop_event and self.stop_event.is_set()):
                self._idle_writers.add(writer)
                try:
                    msg = await dnscommon.read_tcp_message(reader, args.tcp_idle_timeout)
                except (asyncio.TimeoutError, ValueError, ConnectionError, asyncio.CancelledError):
                    break
                finally:
                    self._idle_writers.discard(writer)
                if msg is None or (self.stop_event and self.stop_event.is_set()):
                    break
                await inflight.acquire()
                task = asyncio.ensure_future(one(msg))
                pending.add(task)
                task.add_done_callback(pending.discard)
                if close_after_first:
                    await task
                    break
        except Exception:
            pass
        finally:
            self._idle_writers.discard(writer)
            self._active_writers.discard(writer)
            if pending:
                wait_limit = min(1.0, args.upstream_timeout) if (self.stop_event and self.stop_event.is_set()) else (args.upstream_timeout + 1)
                try:
                    await asyncio.wait_for(asyncio.gather(*pending, return_exceptions=True), timeout=wait_limit)
                except Exception:
                    pass
            try:
                writer.close()
                await asyncio.wait_for(writer.wait_closed(), timeout=0.5)
            except Exception:
                pass

    def _peer_ip(self, writer):
        peer = writer.get_extra_info("peername")
        if not peer:
            return None
        return dnscommon.normalize_ip(peer[0])

    async def handle_tcp(self, reader, writer):
        if not self._acquire_conn(writer):
            return
        try:
            ident = self.identify_ip(self._peer_ip(writer))
            await self._serve_stream(reader, writer, ident, "tcp")
        finally:
            self._tcp_conns = max(0, self._tcp_conns - 1)

    async def handle_dot(self, reader, writer):
        if not self._acquire_conn(writer):
            return
        try:
            client_ip = self._peer_ip(writer)
            if self.tier == "free":
                ident = self.identify_free(client_ip)
            else:
                sslobj = writer.get_extra_info("ssl_object")
                sni = getattr(sslobj, "pereval_sni", None) if sslobj is not None else None
                token = token_from_sni(sni, self.pro_domain)
                if token is None:
                    self.counters["dot_no_token"] += 1
                    ident = Identity("none", None, None, client_ip)
                else:
                    ident = self.identify_token(token, client_ip)
            await self._serve_stream(reader, writer, ident, "dot")
        finally:
            self._tcp_conns = max(0, self._tcp_conns - 1)

    def _acquire_conn(self, writer) -> bool:
        if self._tcp_conns >= self._max_tcp_conns:
            try:
                writer.close()
            except Exception:
                pass
            return False
        self._tcp_conns += 1
        return True

    # ----------------------------------------------------------- TLS

    def _sni_callback(self, sslobj, server_name, _ctx):
        """Запоминает SNI на объекте соединения и переключает на актуальный контекст
        (после SIGHUP с новым сертификатом)."""
        try:
            sslobj.pereval_sni = server_name
            cur = self.tls_ctx
            if cur is not None and sslobj.context is not cur:
                sslobj.context = cur
        except Exception:
            pass
        return None

    def build_tls_context(self) -> ssl.SSLContext:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        if hasattr(ssl, "TLSVersion"):
            try:
                ctx.minimum_version = ssl.TLSVersion.TLSv1_2
            except (ValueError, AttributeError):
                pass
        ctx.options |= getattr(ssl, "OP_NO_COMPRESSION", 0)
        ctx.load_cert_chain(self.args.cert, self.args.key)
        ctx.sni_callback = self._sni_callback
        return ctx

    def reload_tls(self):
        if not self.args.cert or not self.args.key:
            return
        try:
            new_ctx = self.build_tls_context()
        except Exception as exc:
            log("warning: TLS reload failed, keeping previous certificate: %s" % exc)
            return
        self.tls_ctx = new_ctx
        log("TLS certificate reloaded from %s" % self.args.cert)

    # ----------------------------------------------------------- DoH

    def doh_server(self):
        return ProDohServer(self)

    # ----------------------------------------------------------- метрики / здоровье

    def health_snapshot(self) -> dict:
        workers = []
        for w in self.workers():
            ip = str(w.get("ip"))
            st = self.health.states.get(ip) or {}
            entry = OrderedDict([
                ("ip", self.entry_ip(ip)),
                ("name", str(w.get("name") or ip)),
                ("pools", [str(p) for p in (w.get("pools") or [poolrouting.DEFAULT_POOL])]),
                ("healthy", self.route_healthy(ip)),
                ("status", "up" if self.route_healthy(ip) else "down"),
                ("latency_ms", st.get("latency_ms", 0.0)),
                ("consecutive_failures", st.get("fails", 0)),
                ("consecutive_successes", st.get("rises", 0)),
                ("last_transition_ts", st.get("last_transition_ts", int(self.started_at))),
                ("last_error", st.get("last_error")),
            ])
            if self.policy_map.mirrors:
                entry["name"] = "mir-" + entry["name"]
                entry["exit_ip"] = ip
            if w.get("region"):
                entry["region"] = str(w["region"]).strip().lower()
            workers.append(entry)
        return OrderedDict([
            ("updated_at", int(now_ts())),
            ("domain", self.pro_domain),
            ("policy_version", self.policy.version),
            ("policy_source", self.policy.source),
            ("qps", self.qps.qps()),
            ("fail_open", self.fail_open),
            ("pools", OrderedDict((p, [self.entry_ip(i) for i in ips]) for p, ips in self.healthy_by_pool.items())),
            ("workers", workers),
        ])

    def cp_health(self) -> dict:
        """Короткий блок health для POST /dns/activity."""
        return {
            "policy_version": self.policy.version,
            "qps": self.qps.qps(),
            "workers": [{"ip": self.entry_ip(ip), "healthy": self.route_healthy(ip)} for ip in self.all_worker_ips],
        }

    def metrics(self) -> dict:
        now = now_ts()
        active = sum(1 for ts in self.recent_idents.values() if now - ts <= RECENT_WINDOW)
        return OrderedDict([
            ("tier", self.tier),
            ("uptime_s", int(now - self.started_at)),
            ("qps_1m", self.qps.qps(now)),
            ("queries_total", self.counters["queries"]),
            ("by_transport", OrderedDict((k, self.counters[k]) for k in ("udp", "tcp", "dot", "doh"))),
            ("by_mode", OrderedDict((k, self.counters[k + "_mode"]) for k in MODES)),
            ("by_decision", OrderedDict((k, self.counters[k]) for k in (
                D_SYNTH_A, D_NODATA, D_FORWARD, D_SERVFAIL, D_REFUSED, D_RATELIMIT, D_FORMERR, D_DROP))),
            ("unknown_identity", self.counters["unknown_identity"]),
            ("dot_no_token", self.counters["dot_no_token"]),
            ("doh_forbidden", self.counters["doh_forbidden"]),
            ("truncated_udp", self.counters["truncated_udp"]),
            ("enforce_max_clients", self.policy_map.enforce_max_clients),
            ("over_quota", self.counters["over_quota"]),
            ("upstream_errors", self.counters["upstream_errors"]),
            ("active_tokens_5m", active),
            ("cache", self.cache.stats() if self.cache is not None else None),
            ("quota_active_by_node", self.quota_tracker.active_by_node()),
            ("policy", OrderedDict([
                ("version", self.policy.version),
                ("source", self.policy.source),
                ("generated_at", self.policy.generated_at),
                ("tokens", len(self.policy.tokens)),
                ("ips", len(self.policy.ips)),
                ("updates", self.counters["policy_updates"]),
                ("errors", self.counters["policy_errors"]),
            ])),
            ("activity", OrderedDict([
                ("posts", self.counters["activity_posts"]),
                ("post_errors", self.counters["activity_post_errors"]),
                ("pending_acl", len(self.tracker.pending_acl)),
                ("pending_activity", len(self.tracker.activity)),
                ("dropped", self.tracker.dropped),
            ])),
            ("workers", OrderedDict([
                ("total", len(self.all_worker_ips)),
                ("healthy", [self.entry_ip(ip) for ip in self.all_worker_ips if self.route_healthy(ip)]),
                ("down", [self.entry_ip(ip) for ip in self.all_worker_ips if not self.route_healthy(ip)]),
                ("fail_open", self.fail_open),
                ("pools", OrderedDict((p, [self.entry_ip(i) for i in ips]) for p, ips in self.healthy_by_pool.items())),
            ])),
            ("catalog_domains", len(self.policy_map.domains)),
        ])

    # ----------------------------------------------------------- фоновые циклы

    async def health_loop(self):
        args = self.args
        while not self.stop_event.is_set():
            try:
                if self.switches:
                    await self.switches.flush(periodic=True)
                await self.health_cycle()
            except Exception as exc:
                log("health cycle error: %s" % exc)
            try:
                await asyncio.wait_for(self.stop_event.wait(), timeout=args.health_interval)
            except asyncio.TimeoutError:
                pass

    def _worker_probe_params(self, worker: dict):
        """Возвращает (probe_timeout, fail_threshold, rise_threshold) с учётом настроек региона."""
        args = self.args
        timeout = float(args.probe_timeout)
        fail_thr = int(args.fail_threshold)
        rise_thr = int(args.rise_threshold)
        region = str(worker.get("region") or "").strip().lower()
        rcfg = self.policy_map.regions.get(region) if region else None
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

    async def health_cycle(self):
        args = self.args
        workers = self.workers()
        now = now_ts()
        policy_map = self.policy_map
        params_by_ip = {str(w["ip"]): self._worker_probe_params(w) for w in workers}

        async def probe(w):
            ip = str(w["ip"])
            timeout, _f, _r = params_by_ip[ip]
            ip = self.entry_ip(ip)
            (tls_ok, tls_ms, tls_err), (http_ok, http_ms, http_err) = await asyncio.gather(
                healthcheck.probe_tls_sni(ip, args.worker_tls_port, self.probe_sni, timeout, fallback_sni=None),
                healthcheck.probe_http_healthz(ip, args.worker_http_port, self.pro_domain, timeout),
            )
            return ip, (tls_ok and http_ok), max(tls_ms, http_ms), (tls_err or http_err)

        if workers:
            results = await asyncio.gather(*(probe(w) for w in workers), return_exceptions=True)
            if policy_map is not self.policy_map:
                return
            for w, res in zip(workers, results):
                ip = str(w["ip"])
                name = str(w.get("name") or ip)
                _t, fail_thr, rise_thr = params_by_ip[ip]
                if isinstance(res, Exception):
                    self.health.update(ip, name, False, 0.0, "probe_error: %s" % res, now,
                                       fail_threshold=fail_thr, rise_threshold=rise_thr)
                else:
                    _ip, ok, ms, err = res
                    self.health.update(ip, name, ok, ms, err, now,
                                       fail_threshold=fail_thr, rise_threshold=rise_thr)
                    if ok and policy_map.mirrors:
                        self.health.states[ip]["verified"] = True
        self.recompute_routing()
        self.limiter.prune()
        keep_nodes = set(self.all_worker_ips)
        if self.policy_map.primary:
            keep_nodes.add(self.policy_map.primary)
        self.quota_tracker.prune(keep_nodes=keep_nodes)
        self.tracker.prune_known_ips(now)
        if self.cache is not None and now - self._last_cache_prune >= 60.0:
            self.cache.prune()
            self._last_cache_prune = now
        for k in [k for k, ts in self.recent_idents.items() if now - ts > RECENT_WINDOW]:
            del self.recent_idents[k]
        if args.health_out:
            try:
                await asyncio.to_thread(atomic_write_json, args.health_out, self.health_snapshot())
            except Exception as exc:
                log("warning: cannot write %s: %s" % (args.health_out, exc))
        await self.sync_nginx_workers()

    def _render_nginx_worker_configs(self):
        """Рендерит содержимое nginx-workers-stream.conf и nginx-workers-http.conf по живым воркерам."""
        pools = self.policy_map.pools
        domain_pools = {
            d: info.get("pool") or poolrouting.DEFAULT_POOL
            for d, info in self.policy_map.domains.items()
        }
        domain_pools.update(self.policy_map.proxy_checks)
        workers = self.workers()
        if self.fail_open or not workers:
            healthy_workers = []
        else:
            healthy_workers = [w for w in workers if self.health.is_healthy(str(w.get("ip")))]
        healthy_by_pool = poolrouting.workers_by_pool(healthy_workers, pools)
        weights = {str(w.get("ip")): max(1, int(w.get("weight") or 1)) for w in healthy_workers}
        stream_content = poolrouting.render_stream_workers(
            pools,
            healthy_by_pool,
            domain_pools,
            weights=weights,
            tls_port=int(self.args.worker_tls_port),
            header=NGINX_WORKERS_HEADER,
        )
        http_content = poolrouting.render_http_workers(
            pools,
            healthy_by_pool,
            domain_pools,
            weights=weights,
            http_port=int(self.args.worker_http_port),
            header=NGINX_WORKERS_HEADER,
        )
        return stream_content, http_content

    def _reload_nginx(self) -> bool:
        """Проверяет конфиг nginx (`nginx -t`) и выполняет `systemctl reload nginx`.
        Возвращает False, если проверка конфига провалилась (нужен откат файлов)."""
        if not shutil.which("nginx"):
            log("warning: nginx binary not found, skipping reload")
            return True
        try:
            test_res = subprocess.run(
                ["nginx", "-t"],
                capture_output=True,
                text=True,
                timeout=NGINX_RELOAD_TIMEOUT,
            )
        except Exception as exc:
            log("warning: nginx -t failed with exception: %s" % exc)
            return False
        if test_res.returncode != 0:
            log("warning: nginx -t failed, rolling back worker configs: %s" % (test_res.stderr or test_res.stdout).strip())
            return False
        if shutil.which("systemctl"):
            try:
                rel_res = subprocess.run(
                    ["systemctl", "reload", "nginx"],
                    capture_output=True,
                    text=True,
                    timeout=NGINX_RELOAD_TIMEOUT,
                )
                if rel_res.returncode != 0:
                    log("warning: systemctl reload nginx failed: %s" % (rel_res.stderr or rel_res.stdout).strip())
            except Exception as exc:
                log("warning: systemctl reload nginx exception: %s" % exc)
        return True

    def sync_nginx_workers_sync(self, reload_nginx: bool = True) -> bool:
        """Атомарно обновляет nginx-workers-stream.conf / nginx-workers-http.conf при отличии
        и при необходимости перезагружает nginx. Возвращает True, если конфиги были обновлены."""
        stream_path = Path(self.args.nginx_stream_out) if getattr(self.args, "nginx_stream_out", "") else None
        http_path = Path(self.args.nginx_http_out) if getattr(self.args, "nginx_http_out", "") else None
        if stream_path is None and http_path is None:
            return False

        stream_content, http_content = self._render_nginx_worker_configs()
        prev_stream = stream_path.read_text(encoding="utf-8") if (stream_path and stream_path.is_file()) else None
        prev_http = http_path.read_text(encoding="utf-8") if (http_path and http_path.is_file()) else None

        stream_changed = stream_path is not None and prev_stream != stream_content
        http_changed = http_path is not None and prev_http != http_content
        if not stream_changed and not http_changed:
            return False

        if stream_changed:
            healthcheck.atomic_write_text(stream_path, stream_content)
        if http_changed:
            healthcheck.atomic_write_text(http_path, http_content)

        if reload_nginx and not getattr(self.args, "no_nginx_reload", False):
            if not self._reload_nginx():
                if stream_changed:
                    if prev_stream is not None:
                        healthcheck.atomic_write_text(stream_path, prev_stream)
                    else:
                        stream_path.unlink(missing_ok=True)
                if http_changed:
                    if prev_http is not None:
                        healthcheck.atomic_write_text(http_path, prev_http)
                    else:
                        http_path.unlink(missing_ok=True)
                return False
        log("nginx worker configs updated (fail_open=%s)" % self.fail_open)
        return True

    async def sync_nginx_workers(self, reload_nginx: bool = True) -> bool:
        """Неблокирующая синхронизация nginx-workers-*.conf (в отдельном потоке)."""
        if not (getattr(self.args, "nginx_stream_out", "") or getattr(self.args, "nginx_http_out", "")):
            return False
        try:
            return await asyncio.to_thread(self.sync_nginx_workers_sync, reload_nginx)
        except Exception as exc:
            log("warning: cannot sync nginx worker configs: %s" % exc)
            return False

    def _schedule_nginx_sync(self):
        if not (getattr(self.args, "nginx_stream_out", "") or getattr(self.args, "nginx_http_out", "")):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop is not None:
            loop.create_task(self.sync_nginx_workers())
        else:
            try:
                self.sync_nginx_workers_sync()
            except Exception as exc:
                log("warning: cannot sync nginx worker configs: %s" % exc)

    async def policy_loop(self):
        """Long-poll политики: 200 -> применить и закешировать, 304 -> снова,
        ошибка -> backoff 1..30 с, продолжая обслуживать из памяти."""
        args = self.args
        backoff = 1.0
        last_err = None
        while not self.stop_event.is_set():
            path = "%s?version=%d&wait=%d" % (POLICY_API, self.policy.version, args.cp_wait)
            try:
                status, data = await self.cp.get_json(path, timeout=args.cp_wait + args.cp_timeout)
            except Exception as exc:
                status, data = None, None
                err = "%s: %s" % (type(exc).__name__, exc)
                if err != last_err:
                    log("policy poll error: %s (backoff %.0fs)" % (err, backoff))
                    last_err = err
            if status == 200 and isinstance(data, dict):
                backoff = 1.0
                last_err = None
                applied = False
                try:
                    pol = Policy.from_dict(data, source="cp", default_qps=args.default_qps)
                    if pol.version != self.policy.version or self.policy.source != "cp":
                        self.apply_policy(pol)
                        applied = True
                except Exception as exc:
                    self.counters["policy_errors"] += 1
                    log("policy parse error: %s" % exc)
                # защита от «горячего» цикла, если CP отвечает 200 вместо 304 на ту же версию
                await asyncio.sleep(0.2 if applied else 1.0)
                continue
            if status == 304:
                backoff = 1.0
                last_err = None
                continue
            if status is not None:
                self.counters["policy_errors"] += 1
                err = "HTTP %s" % status
                if err != last_err:
                    log("policy poll: unexpected %s (backoff %.0fs)" % (err, backoff))
                    last_err = err
            else:
                self.counters["policy_errors"] += 1
            try:
                await asyncio.wait_for(self.stop_event.wait(), timeout=backoff)
            except asyncio.TimeoutError:
                pass
            backoff = min(30.0, backoff * 2)

    async def activity_loop(self):
        """Раз в 5 с (или сразу при новом IP) отправляет ACL/активность/алерты."""
        args = self.args
        backoff = 1.0
        while not self.stop_event.is_set():
            waiter = asyncio.ensure_future(self.tracker.acl_event.wait())
            stopper = asyncio.ensure_future(self.stop_event.wait())
            try:
                await asyncio.wait({waiter, stopper}, timeout=ACTIVITY_FLUSH_INTERVAL,
                                   return_when=asyncio.FIRST_COMPLETED)
            finally:
                for f in (waiter, stopper):
                    if not f.done():
                        f.cancel()
            if self.stop_event.is_set():
                break
            ok = await self.flush_activity()
            if ok:
                backoff = 1.0
            else:
                try:
                    await asyncio.wait_for(self.stop_event.wait(), timeout=backoff)
                except asyncio.TimeoutError:
                    pass
                backoff = min(30.0, backoff * 2)
        # финальная попытка при остановке
        if self.cp is not None and self.tracker.has_pending():
            try:
                await asyncio.wait_for(self.flush_activity(), timeout=args.cp_timeout)
            except Exception:
                pass

    async def flush_activity(self) -> bool:
        if not self.tracker.has_pending():
            return True
        payload = self.tracker.build_payload(self.args.node_name, self.cp_health())
        if self.cp is None:
            return True  # dev-режим: ничего не отправляем
        try:
            status, _data = await self.cp.post_json(ACTIVITY_API, payload)
        except Exception as exc:
            status = None
            log("activity post error: %s: %s" % (type(exc).__name__, exc))
        if status == 200:
            self.counters["activity_posts"] += 1
            self.tracker.mark_acl_flushed(payload)
            return True
        self.counters["activity_post_errors"] += 1
        if status is not None:
            log("activity post: HTTP %s" % status)
        self.tracker.requeue(payload)
        return False

    # ----------------------------------------------------------- запуск

    async def start(self):
        args = self.args
        loop = asyncio.get_running_loop()
        self.stop_event = asyncio.Event()
        self._tcp_conns = 0
        self.tracker.attach_loop()
        await self.upstream.start()

        if args.listen_ip:
            udp_transport, udp_proto = await loop.create_datagram_endpoint(
                lambda: _UdpListener(self), local_addr=(args.listen_ip, args.port),
            )
            sock = udp_transport.get_extra_info("socket")
            if sock is not None:
                try:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
                except OSError:
                    pass
            self.udp_transports.append(udp_transport)
            self.udp_listeners.append(udp_proto)
            tcp_srv = await asyncio.start_server(
                self.handle_tcp, host=args.listen_ip, port=args.port,
                reuse_address=True, backlog=1024, limit=dnscommon.MAX_DNS_PACKET_LEN + 2,
            )
            self.servers.append(tcp_srv)
            log("listening DNS udp+tcp on %s:%d" % (args.listen_ip, args.port))

            have_cert = bool(args.cert and args.key and Path(args.cert).is_file() and Path(args.key).is_file())
            if args.dot_port and have_cert:
                self.tls_ctx = self.build_tls_context()
                self.listen_ctx = self.tls_ctx
                dot_srv = await asyncio.start_server(
                    self.handle_dot, host=args.listen_ip, port=args.dot_port, ssl=self.listen_ctx,
                    reuse_address=True, backlog=1024, limit=dnscommon.MAX_DNS_PACKET_LEN + 2,
                    ssl_handshake_timeout=args.tls_handshake_timeout,
                )
                self.servers.append(dot_srv)
                log("listening DoT on %s:%d (token = <token>.%s)" % (args.listen_ip, args.dot_port, self.pro_domain))
            elif args.dot_port:
                log("warning: DoT disabled: certificate %s / key %s not found" % (args.cert, args.key))

        if args.doh_listen:
            doh_host, doh_port = _split_hostport(args.doh_listen, 8057)
            doh = self.doh_server()
            self._doh_server = doh
            doh_srv = await asyncio.start_server(
                doh.handle_client, host=doh_host, port=doh_port,
                reuse_address=True, backlog=1024, limit=dnscommon.MAX_HTTP_HEADER_BYTES * 2,
            )
            self.servers.append(doh_srv)
            log("listening DoH (plain HTTP behind nginx) on %s:%d" % (doh_host, doh_port))

        # Обработчики сигналов доступны только в главном потоке (в тестах цикл фоновый)
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, self.stop_event.set)
            except (NotImplementedError, RuntimeError, ValueError):
                pass
        try:
            loop.add_signal_handler(signal.SIGHUP, self.reload)
        except (NotImplementedError, RuntimeError, ValueError, AttributeError):
            pass

        await self.sync_nginx_workers()
        if self.tier == "dedicated":
            self.ack_dedicated()
            return
        self.tasks.append(asyncio.ensure_future(self.health_loop()))
        if self.cp is not None:
            self.tasks.append(asyncio.ensure_future(self.policy_loop()))
        self.tasks.append(asyncio.ensure_future(self.activity_loop()))

    def ack_dedicated(self):
        if self.args.applied_file:
            atomic_write_json(Path(self.args.applied_file), {
                "clients": [[key, ip, seen] for (key, ip), seen in self.dedicated_clients.items()
                            if key in self.policy.tokens and seen > now_ts() - 7200],
                "version": self.dedicated_version, "seen": self.dedicated_seen, "cert_sha": self.policy_map.cert_sha,
            })

    def reload(self):
        if self.tier == "dedicated":
            try:
                pm, policy, version = load_dedicated(self.args)
                if pm.cert_sha:
                    self.tls_ctx = self.build_tls_context()
                self.policy_map, self.policy, self.dedicated_version = pm, policy, version
                self.pro_domain = pm.domain
                self.dedicated_seen = {p["user_id"]: self.dedicated_seen[p["user_id"]]
                                       for p in policy.tokens.values() if p["user_id"] in self.dedicated_seen}
                if self.cache is not None:
                    self.cache.clear()
                self.ack_dedicated()
            except Exception as exc:
                log("dedicated reload failed: %s" % exc)
            return
        log("SIGHUP: reloading TLS certificate and policy map")
        self.reload_tls()
        self.reload_policy_map()
        if self.args.no_cp and self.args.policy_file:
            try:
                data = json.loads(Path(self.args.policy_file).read_text(encoding="utf-8"))
                self.apply_policy(Policy.from_dict(data, source="file", default_qps=self.args.default_qps), persist=False)
            except Exception as exc:
                log("warning: policy file reload failed: %s" % exc)

    async def serve_forever(self):
        await self.start()
        try:
            await self.stop_event.wait()
        finally:
            await self.shutdown()

    async def shutdown(self):
        if self.stop_event is not None:
            self.stop_event.set()
        if self._doh_server is not None:
            self._doh_server.begin_shutdown()
        for w in list(self._idle_writers):
            try:
                w.close()
            except Exception:
                pass
        for srv in self.servers:
            srv.close()
        for tr in self.udp_transports:
            tr.close()
        for listener in self.udp_listeners:
            listener.cancel_pending()
        for t in self.tasks:
            t.cancel()

        # В Python 3.12+ Server.wait_closed() ждёт закрытия всех клиентских
        # соединений (keep-alive DoH от nginx, DoT-сессии). Даём короткое окно
        # на завершение in-flight запросов и принудительно закрываем остаток,
        # чтобы systemd не вешал рестарт на 90 секунд до SIGKILL.
        deadline = time.monotonic() + 1.5
        for srv in self.servers:
            rem = max(0.05, deadline - time.monotonic())
            try:
                await asyncio.wait_for(srv.wait_closed(), timeout=rem)
            except Exception:
                pass

        if self._doh_server is not None:
            self._doh_server.abort_connections()
        for w in list(self._active_writers):
            try:
                w.close()
            except Exception:
                pass
        for srv in self.servers:
            abort = getattr(srv, "abort_clients", None)
            if callable(abort):
                try:
                    abort()
                except Exception:
                    pass

        if self.tasks:
            try:
                await asyncio.wait_for(asyncio.gather(*self.tasks, return_exceptions=True), timeout=1.0)
            except Exception:
                pass
        if self.switches:
            self.switches.dirty = True
            await self.switches.flush()
        self.upstream.close()
        log("stopped")


class _UdpListener(asyncio.DatagramProtocol):
    """UDP :53 — каждый датаграм в отдельной задаче (ограничено счётчиком без TOCTOU)."""

    def __init__(self, server: ProDnsServer):
        self.server = server
        self.transport = None
        self._inflight = 0
        self._max_inflight = max(1, int(server.args.udp_max_inflight))
        self._tasks = set()

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        if len(data) < dnscommon.MIN_DNS_PACKET_LEN or len(data) > dnscommon.MAX_DNS_PACKET_LEN:
            return
        if self._inflight >= self._max_inflight:
            self.server.counters[D_DROP] += 1
            return
        self._inflight += 1
        task = asyncio.ensure_future(self._handle(bytes(data), addr))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _handle(self, data, addr):
        try:
            await self.server.handle_udp(data, addr, self.transport)
        except Exception:
            pass
        finally:
            self._inflight = max(0, self._inflight - 1)

    def cancel_pending(self):
        for t in list(self._tasks):
            t.cancel()

    def error_received(self, exc):
        pass


class ProDohServer(dnscommon.DohHttpServer):
    """DoH за nginx: токен из X-Pereval-Token (Pro) или открытый доступ (Free), IP клиента из X-Real-IP, /metrics.json."""

    def __init__(self, server: ProDnsServer):
        super().__init__(dns_pool=None, endpoint_path="/dns-query", max_inflight=server.args.udp_max_inflight)
        self.server = server

    def _token(self, req) -> str:
        return (req.headers.get("x-pereval-token") or "").strip().lower()

    async def authorize(self, req):
        if self.server.tier == "free":
            return None
        tok = self._token(req)
        if not self.server.identify_token(tok, None).known:
            self.server.counters["doh_forbidden"] += 1
            return 403, b"Forbidden\n"
        return None

    async def resolve(self, wire_query, req):
        client_ip = dnscommon.normalize_ip(req.headers.get("x-real-ip") or "")
        if client_ip is None and req.peer:
            client_ip = dnscommon.normalize_ip(req.peer[0])
        if self.server.tier == "free":
            ident = self.server.identify_free(client_ip)
        else:
            ident = self.server.identify_token(self._token(req), client_ip)
        resp = await self.server.resolve(wire_query, ident, "doh", tcp_fallback=True)
        if resp is None:
            raise ValueError("malformed DNS query")
        return resp

    async def handle_other(self, writer, req):
        # Доступ через nginx только с адреса CP. Не вызываем resolve(): чтение
        # маршрутов не должно менять квоты, ACL и время последнего DNS-запроса.
        if req.path == "/check-switch" and req.method == "POST" and self.server.switches:
            try:
                data = json.loads(req.body)
            except ValueError:
                data = None
            status, result = (await self.server.switches.handle_request(self.server, data)
                              if isinstance(data, dict) else (400, {"error": "invalid"}))
            await self.send_json(writer, status, result, keep_alive=req.keep_alive)
            return req.keep_alive
        if req.path == "/check-routes" and req.method == "GET" and self.server.tier != "dedicated":
            srv = self.server
            region = None
            if srv.tier == "free":
                ip = dnscommon.normalize_ip(req.headers.get("x-check-ip"))
                key = srv.identify_free(ip).key if ip else None
            else:
                key = req.headers.get("x-check-user")
                region = req.headers.get("x-check-region")
            routes = {p: srv.pick_worker(key, p, region, preview=True)
                      for p in srv.policy_map.pools} if key else {}
            if key and srv.switches and (srv.tier == "free" or key in srv.proxy_users):
                routes["_switch"] = srv.switches.status(key, srv.policy_map.pools)
            await self.send_json(writer, 200, routes, keep_alive=req.keep_alive)
            return req.keep_alive
        if req.path == "/metrics.json" and req.method in ("GET", "HEAD"):
            await self.send_json(writer, 200, self.server.metrics(), keep_alive=req.keep_alive)
            return req.keep_alive
        return await super().handle_other(writer, req)


# =============================================================================
# CLI
# =============================================================================


def _split_hostport(value: str, default_port: int):
    value = (value or "").strip()
    if value.startswith("["):
        host, _sep, rest = value[1:].partition("]")
        port = int(rest[1:]) if rest.startswith(":") and rest[1:] else default_port
        return host, port
    if value.count(":") == 1:
        host, port = value.split(":", 1)
        return host, int(port) if port else default_port
    return value, default_port


def _env(name: str, default=None):
    v = os.environ.get(name)
    return v if v not in (None, "") else default


def parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="Единый DNS-сервер «Перевал» (Pro и Free): UDP/TCP 53, DoT 853 и DoH за nginx "
                    "с привязкой пользователей к воркерам пула, квотированием и встроенным TTL-кешем.",
    )
    g = p.add_argument_group("режим и слушатели")
    g.add_argument("--tier", choices=("pro", "free", "dedicated"), default=_env("PEREVAL_TIER", "pro"),
                   help="режим работы: pro, free или dedicated (изолированный снимок)")
    g.add_argument("--listen-ip", default=_env("PRO_DNS_IP"),
                   help="публичный IP для UDP/TCP 53 и DoT (env PRO_DNS_IP; пусто — не слушать 53/853)")
    g.add_argument("--port", type=int, default=53, help="порт классического DNS (по умолчанию 53)")
    g.add_argument("--dot-port", type=int, default=853, help="порт DNS-over-TLS (по умолчанию 853; 0 — выключить)")
    g.add_argument("--cert", default=_env("PRO_DNS_CERT", "/etc/pereval/ssl/fullchain.pem"),
                   help="цепочка сертификатов для DoT (по умолчанию /etc/pereval/ssl/fullchain.pem)")
    g.add_argument("--key", default=_env("PRO_DNS_KEY", "/etc/pereval/ssl/privkey.pem"),
                   help="закрытый ключ для DoT (по умолчанию /etc/pereval/ssl/privkey.pem)")
    g.add_argument("--doh-listen", default="127.0.0.1:8057",
                   help="адрес:порт DoH по обычному HTTP за nginx (по умолчанию 127.0.0.1:8057; пусто — выключить)")
    g.add_argument("--pro-domain", default=_env("PRO_DOMAIN"),
                   help="домен для токена в SNI <token>.<domain> и проб /healthz (env PRO_DOMAIN; иначе из policy map)")
    g.add_argument("--check-ip", default=_env("CHECK_IP"),
                   help="IP-адрес для синтеза A-записи маячка check_domain (по умолчанию из policy map или --listen-ip)")

    g = p.add_argument_group("политика и control plane")
    g.add_argument("--applied-file", default="", help="Dedicated: подтверждение версии снимка")
    g.add_argument("--policy-map", default="/etc/pereval/pro-policy-map.json",
                   help="pro-policy-map.json или free-policy-map.json из generate.py (перечитывается по SIGHUP)")
    g.add_argument("--policy-cache", default="/var/lib/pereval-pro-dns/policy-cache.json",
                   help="кеш последней политики от control plane (пусто — не кешировать)")
    g.add_argument("--cp-origin", default=_env("CP_ORIGIN"), help="origin control plane (env CP_ORIGIN)")
    g.add_argument("--node-secret", default=_env("NODE_SECRET"), help="Bearer-секрет узла (env NODE_SECRET)")
    g.add_argument("--cp-wait", type=int, default=25, help="wait для long-poll политики в секундах (по умолчанию 25)")
    g.add_argument("--cp-timeout", type=float, default=15.0, help="таймаут HTTP к control plane сверх wait (по умолчанию 15)")
    g.add_argument("--cp-ca-file", default=_env("CP_CA_FILE"), help="свой CA для HTTPS к control plane (необязательно)")
    g.add_argument("--node-name", default=_env("NODE_NAME", "pro-dns"), help="имя узла в отчётах (по умолчанию pro-dns)")
    g.add_argument("--no-cp", action="store_true",
                   help="без control plane: политика из --policy-file или кеша (всегда включено для --tier free)")
    g.add_argument("--policy-file", default=None,
                   help="локальный JSON политики в формате ответа /api/internal/v1/policy (с --no-cp)")

    g = p.add_argument_group("разрешение имён и квоты")
    g.add_argument("--upstream", default="1.1.1.1:53,8.8.8.8:53",
                   help="внешние upstream DNS через запятую (по умолчанию 1.1.1.1:53,8.8.8.8:53)")
    g.add_argument("--upstream-timeout", type=float, default=2.5, help="таймаут ответа upstream в секундах (по умолчанию 2.5)")
    g.add_argument("--udp-pool", type=int, default=16, help="размер пула UDP-сокетов к upstream (по умолчанию 16)")
    g.add_argument("--cache-size", type=int, default=50000, help="размер in-memory TTL-кеша DNS-ответов (по умолчанию 50000)")
    g.add_argument("--route-cache", "--free-routes", default="", help="Приватный снимок выбранных маршрутов")
    g.add_argument("--answer-ttl", type=int, default=60, help="TTL синтезированных A-записей (по умолчанию 60)")
    g.add_argument("--acl-sync-timeout", type=float, default=ACL_SYNC_TIMEOUT,
                   help="макс. ожидание (с) подтверждения нового Pro IP в CP до выдачи A-записи (0 — выкл)")
    g.add_argument("--acl-sync-grace", type=float, default=ACL_SYNC_GRACE,
                   help="пауза (с) после подтверждения CP на доставку ACL до воркеров (0 — выкл)")
    g.add_argument("--default-qps", type=int, default=DEFAULT_QPS_LIMIT,
                   help="лимит запросов в секунду на токен (Pro) или IP (Free) (по умолчанию 50)")
    g.add_argument("--max-clients", type=int, default=None,
                   help="дефолтный порог активных клиентов на ноду (переопределяется из policy-map)")
    g.add_argument("--quota-ttl", type=float, default=300.0,
                   help="окно жизни привязки клиента к слоту ноды в секундах (по умолчанию 300)")
    g.add_argument("--max-ips-per-day", type=int, default=100,
                   help="порог разных IP у токена за сутки UTC для алерта too_many_ips (по умолчанию 100)")

    g = p.add_argument_group("лимиты соединений")
    g.add_argument("--tcp-idle-timeout", type=float, default=20.0, help="таймаут простоя TCP/DoT соединения (по умолчанию 20 с)")
    g.add_argument("--tcp-max-inflight", type=int, default=64, help="максимум запросов в обработке на одно TCP/DoT соединение (по умолчанию 64)")
    g.add_argument("--max-tcp-conns", type=int, default=4000, help="максимум одновременных TCP/DoT соединений (по умолчанию 4000)")
    g.add_argument("--udp-max-inflight", type=int, default=4096, help="максимум одновременных UDP/DoH запросов (по умолчанию 4096)")
    g.add_argument("--tls-handshake-timeout", type=float, default=10.0, help="таймаут TLS-рукопожатия DoT (по умолчанию 10 с)")

    g = p.add_argument_group("здоровье воркеров")
    g.add_argument("--health-interval", type=float, default=5.0, help="интервал проверки воркеров (по умолчанию 5 с)")
    g.add_argument("--probe-timeout", type=float, default=3.0, help="таймаут одной пробы (по умолчанию 3 с)")
    g.add_argument("--fail-threshold", type=int, default=2, help="ошибок подряд до DOWN (по умолчанию 2)")
    g.add_argument("--rise-threshold", type=int, default=2, help="успехов подряд до UP (по умолчанию 2)")
    g.add_argument("--worker-tls-port", type=int, default=443, help="порт TLS-прокси воркеров (по умолчанию 443)")
    g.add_argument("--worker-http-port", type=int, default=80, help="порт HTTP-прокси воркеров (по умолчанию 80)")
    g.add_argument("--health-out", default="/var/www/pereval-pro/pro-health.json",
                   help="куда писать JSON состояния здоровья воркеров (пусто — не писать)")
    g.add_argument("--nginx-stream-out", default="",
                   help="путь к nginx-workers-stream.conf для обновления при смене воркеров (пусто — не обновлять)")
    g.add_argument("--nginx-http-out", default="",
                   help="путь к nginx-workers-http.conf для обновления при смене воркеров (пусто — не обновлять)")
    g.add_argument("--no-nginx-reload", action="store_true",
                   help="не вызывать nginx -t / systemctl reload nginx после обновления конфигов воркеров")
    return p.parse_args(argv)


def load_initial_policy(args) -> Policy:
    """Политика на старте: --tier free -> открытая; иначе --policy-file (dev) -> кеш -> пустая."""
    if getattr(args, "tier", "pro") == "free":
        return Policy(source="free")
    if args.policy_file:
        try:
            data = json.loads(Path(args.policy_file).read_text(encoding="utf-8"))
            pol = Policy.from_dict(data, source="file", default_qps=args.default_qps)
            log("policy loaded from file %s (v%d, %d tokens, %d ips)" % (args.policy_file, pol.version, len(pol.tokens), len(pol.ips)))
            return pol
        except Exception as exc:
            log("warning: cannot load policy file %s: %s" % (args.policy_file, exc))
    if args.policy_cache and Path(args.policy_cache).is_file():
        try:
            data = json.loads(Path(args.policy_cache).read_text(encoding="utf-8"))
            pol = Policy.from_dict(data, source="cache", default_qps=args.default_qps)
            log("policy loaded from cache %s (v%d, %d tokens, %d ips)" % (args.policy_cache, pol.version, len(pol.tokens), len(pol.ips)))
            return pol
        except Exception as exc:
            log("warning: cannot load policy cache %s: %s" % (args.policy_cache, exc))
    log("starting with empty policy (everything REFUSED until control plane answers)")
    return Policy(source="none")


def load_dedicated(args):
    from dedicated_config import validate_snapshot
    data = json.loads(Path(args.policy_map).read_text(encoding="utf-8"))
    validate_snapshot(data, os.environ.get("DEDICATED_INSTANCE"), args.listen_ip)
    pm = PolicyMap({"tier": "dedicated", "dns_ip": data["ip"], "domain": data.get("domain"),
                    "domains": {name: {} for name in data["allowed"]}, "passthrough": data["excluded"]})
    pm.cert_sha = data.get("cert_sha")
    if pm.cert_sha and hashlib.sha256(Path(args.cert).read_bytes()).hexdigest() != pm.cert_sha:
        raise ValueError("certificate mismatch")
    user = {"mode": data["mode"], "qps_limit": data["limits"]["qps_limit"]}
    policy = Policy.from_dict({"ips": {ip: user for ip in data["ips"]}}, source="dedicated")
    for profile in data.get("profiles", []):
        entry = Policy._norm_user(dict(user, user_id=profile["id"]), user["qps_limit"])
        policy.tokens[profile["token_hash"]] = dict(entry, until=None)
        if profile.get("previous_hash") and profile.get("previous_until"):
            policy.tokens[profile["previous_hash"]] = dict(entry, until=float(profile["previous_until"]))
    return pm, policy, data["version"]


def build_server(args) -> ProDnsServer:
    if args.tier == "dedicated":
        pm, policy, version = load_dedicated(args)
        server = ProDnsServer(args, pm, policy)
        server.dedicated_version = version
        server.dedicated_seen = {}
        server.dedicated_clients = OrderedDict()
        return server
    try:
        policy_map = PolicyMap.load(args.policy_map)
        log("policy map %s: %d domains, %d pools, %d workers" % (
            args.policy_map, len(policy_map.domains), len(policy_map.pools), len(policy_map.workers)))
    except Exception as exc:
        log("warning: cannot load policy map %s: %s — proxy queries will return SERVFAIL" % (args.policy_map, exc))
        policy_map = PolicyMap({})
    policy = load_initial_policy(args)
    return ProDnsServer(args, policy_map, policy)


def main(argv=None) -> int:
    args = parse_args(argv)
    if not args.listen_ip and not args.doh_listen:
        print("%s nothing to listen on: give --listen-ip (PRO_DNS_IP) and/or --doh-listen" % LOG_PREFIX, file=sys.stderr)
        return 2
    server = build_server(args)
    try:
        asyncio.run(server.serve_forever())
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
