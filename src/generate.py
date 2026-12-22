#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Собирает конфигурационные файлы в build/ из services.yaml и шаблонов,
а также экспортирует каталог сервисов для веб-приложения (web/).

    python3 src/generate.py services.yaml 153.80.200.170

Ни строчки конфигов здесь нет — всё лежит в templates/. Скрипт читает данные,
собирает фрагменты и подставляет их в шаблоны на месте {{имя}}. Двойные скобки
не конфликтуют ни с $переменными nginx, ни с {} в JSON.

Структура YAML после объединения services.yaml и файлов из include (сокращённо):

    meta:
      name: Перевал
      origin: https://pereval.top          # сайт и личный кабинет
    free:
      domain: free.pereval.top             # DoH/DoT бесплатной версии
      legacy_domains: [pereval.portbuddy.tech]
    nodes:                                  # кластер Free
      primary: 153.80.200.170
      pools: {default: {}, ai: {fallback: default}}
      workers: [{ip: 1.2.3.4, name: w1, pools: [ai, default]}]
    categories:                             # Free-каталог
      - id: ai
        name: ИИ и языковые модели
        pool: ai                            # пул по умолчанию для категории
        services:
          - name: Anthropic / Claude
            pool: ai                        # необязательно, переопределяет категорию
            domains: [claude.ai, anthropic.com]
    disabled: [...]
    passthrough: {note: ..., domains: [...]}
    pro:                                    # инфраструктура и каталог Pro
      domain: pro.pereval.top
      dns_ip: 203.0.113.10
      pools: {...}
      workers: [...]
      categories: [...]                     # как categories (+ id, pool)
      admin_services: [...]                 # сервисы только для админа (Pro, без сайта и статистики)

Требуется PyYAML:  pip3 install pyyaml   (в Debian/Ubuntu: apt install python3-yaml)
Совместимо с Python 3.9+.
"""

import argparse
import ipaddress
import json
import re
import sys
from collections import OrderedDict
from datetime import date
from pathlib import Path
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import poolrouting  # noqa: E402

try:
    import yaml
except ImportError:
    sys.exit("нужен PyYAML: pip3 install pyyaml   "
             "(Debian/Ubuntu: sudo apt install python3-yaml)")

DOMAIN_RE = re.compile(r'^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$')
IPISH_RE = re.compile(r'^\d{1,3}(\.\d{1,3}){3}$')
ENV_VAR_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
SERVICE_SLUG_RE = re.compile(r'^[a-z0-9]+(-[a-z0-9]+)*$')
SLUG_RE = re.compile(r'^[a-z0-9_]{2,24}$')
PLACEHOLDER_RE = re.compile(r'\{\{\s*(\w+)\s*\}\}')
PLACEHOLDER_NET = ipaddress.ip_network("203.0.113.0/24")  # TEST-NET-3: адреса-заглушки

# (шаблон, имя файла в build/, вариант значений: None = Free, "pro" = каталог Free+Pro)
TEMPLATES = [
    ("dnsmasq/cache-dnsmasq.conf", "cache-dnsmasq.conf", None),
    ("nginx/nginx.conf", "nginx.conf", None),
    ("nginx/nginx-sni-allow.map", "nginx-sni-allow.map", None),
    ("nginx/nginx-host-allow.map", "nginx-host-allow.map", None),
    ("nginx/nginx-workers-stream.conf", "nginx-workers-stream.conf", None),
    ("nginx/nginx-workers-http.conf", "nginx-workers-http.conf", None),
]
PRO_TEMPLATES = [
    ("nginx/pro-dns-nginx.conf", "pro-dns-nginx.conf", "pro"),
    ("nginx/pro-worker-nginx.conf", "pro-worker-nginx.conf", "pro"),
    ("nginx/nginx-sni-allow.map", "pro-nginx-sni-allow.map", "pro"),
    ("nginx/nginx-host-allow.map", "pro-nginx-host-allow.map", "pro"),
]
SERVICES_JSON_DEFAULT = Path("web") / "src" / "generated" / "services.json"


# --------------------------------------------------------------------- модель


class Pool:
    def __init__(self, name, note="", fallback=None, strict_allowlist=False, max_clients=None):
        self.name = name
        self.note = note
        self.fallback = fallback
        self.strict_allowlist = strict_allowlist
        self.max_clients = max_clients

    def as_dict(self):
        d = OrderedDict([
            ("note", self.note),
            ("fallback", self.fallback),
            ("strict_allowlist", bool(self.strict_allowlist)),
        ])
        if self.max_clients is not None:
            d["max_clients"] = self.max_clients
        return d


class Region:
    def __init__(self, code, name, note="", probe_timeout=None, fail_threshold=None, rise_threshold=None):
        self.code = code
        self.name = name
        self.note = note
        self.probe_timeout = probe_timeout
        self.fail_threshold = fail_threshold
        self.rise_threshold = rise_threshold

    def as_dict(self):
        d = OrderedDict([
            ("name", self.name),
        ])
        if self.note:
            d["note"] = self.note
        if self.probe_timeout is not None:
            d["probe_timeout"] = self.probe_timeout
        if self.fail_threshold is not None:
            d["fail_threshold"] = self.fail_threshold
        if self.rise_threshold is not None:
            d["rise_threshold"] = self.rise_threshold
        return d


class WorkerNode:
    def __init__(self, ip, name="", weight=1, pools=None, ssh_user=None, ssh_user_env=None,
                 ssh_key=None, ssh_key_env=None, ssh_port=None, secret_env=None, max_clients=None,
                 region=None):
        self.ip = ip
        self.name = name
        self.weight = weight
        self.pools = list(pools or [poolrouting.DEFAULT_POOL])
        self.ssh_user = ssh_user
        self.ssh_user_env = ssh_user_env
        self.ssh_key = ssh_key
        self.ssh_key_env = ssh_key_env
        self.ssh_port = ssh_port
        # Имя env-переменной с Bearer-секретом ноды для control plane (только Pro-воркеры).
        # По умолчанию deploy.sh берёт <NAME>_SECRET (имя в верхнем регистре, «-» → «_»),
        # а если её нет — общий PRO_WORKER_SECRET.
        self.secret_env = secret_env
        self.max_clients = max_clients
        self.region = region

    def default_secret_env(self, idx=1):
        """Имя env-переменной секрета по умолчанию: pro-worker-ai-1 -> PRO_WORKER_AI_1_SECRET."""
        base = re.sub(r'[^A-Za-z0-9]+', '_', self.name or "worker-%d" % idx).strip('_').upper()
        if not base or base[0].isdigit():
            base = "WORKER_" + base
        return base + "_SECRET"

    def as_dict(self, idx=1, with_ssh=True):
        d = OrderedDict([
            ("ip", self.ip),
            ("name", self.name or "worker-%d" % idx),
            ("weight", self.weight),
            ("pools", list(self.pools)),
        ])
        if self.max_clients is not None:
            d["max_clients"] = self.max_clients
        if self.region is not None:
            d["region"] = self.region
        if with_ssh:
            d["ssh_user"] = self.ssh_user
            d["ssh_user_env"] = self.ssh_user_env
            d["ssh_key"] = self.ssh_key
            d["ssh_key_env"] = self.ssh_key_env
            d["ssh_port"] = self.ssh_port
            d["secret_env"] = self.secret_env or self.default_secret_env(idx)
        return d


class Cluster:
    """Набор воркеров с пулами — общий для Free (nodes) и Pro (pro)."""

    def __init__(self):
        self.pools = OrderedDict([(poolrouting.DEFAULT_POOL, Pool(poolrouting.DEFAULT_POOL))])
        self.regions = OrderedDict()
        self.workers = []
        self.max_clients = None
        self.enforce_max_clients = True
        self.node_admin_alerts = False

    def pools_dict(self):
        return poolrouting.normalize_pools(OrderedDict((n, p.as_dict()) for n, p in self.pools.items()))

    def workers_by_pool(self, extra_ips=None):
        return poolrouting.workers_by_pool([w.as_dict(with_ssh=False) for w in self.workers],
                                           self.pools_dict(), extra_ips=extra_ips)

    def weights(self):
        return {w.ip: w.weight for w in self.workers}


class NodesConfig(Cluster):
    def __init__(self):
        super().__init__()
        self.primary = None
        self.primary_max_clients = None
        self.include_primary_in_dns = False
        self.probe_sni = "claude.ai"


class ProConfig(Cluster):
    def __init__(self):
        super().__init__()
        self.enabled = False
        self.domain = None
        self.dns_ip = None
        self.cp_ip = None
        self.backup = None
        self.categories = []
        self.admin_services = []


class FreeConfig:
    def __init__(self):
        self.domain = None
        self.legacy_domains = []


class Service:
    def __init__(self, name, pool=None, slug=None, note=None, admin_only=False):
        self.name = name
        self.pool = pool
        self.slug = slug
        self.note = note
        self.admin_only = bool(admin_only)
        self.domains = []
        self.exclude_domains = []


class Category:
    def __init__(self, cid, name, pool=None, tier="free"):
        self.id = cid
        self.name = name
        self.pool = pool
        self.tier = tier
        self.services = []

    @property
    def count(self):
        return sum(len(s.domains) for s in self.services)


class Group:
    def __init__(self, name):
        self.name = name
        self.note = ""
        self.domains = []


class Doc:
    def __init__(self):
        self.meta = OrderedDict()
        self.free = FreeConfig()
        self.nodes = NodesConfig()
        self.pro = ProConfig()
        self.dedicated = None
        self.categories = []
        self.disabled = []
        self.passthrough = Group("passthrough")

    @property
    def total(self):
        return sum(c.count for c in self.categories)

    def active(self, categories=None):
        """(домен, категория, сервис) для каждого активного домена."""
        for c in (categories if categories is not None else self.categories):
            for s in c.services:
                for d in s.domains:
                    yield d, c, s

    def excluded_domains(self, categories=None):
        """Отсортированный список уникальных exclude_domains для выбранных категорий."""
        cats = categories if categories is not None else self.categories
        return sorted({d for c in cats for s in c.services for d in s.exclude_domains})

    def all_categories(self):
        return list(self.categories) + list(self.pro.categories)

    def pro_admin_category(self):
        """Служебная категория для pro.admin_services (маршрутизация воркеров и фильтрация метрик)."""
        if not self.pro.admin_services:
            return None
        cat = Category("admin", "Тестирование (админ)", pool=poolrouting.DEFAULT_POOL, tier="pro")
        cat.services = list(self.pro.admin_services)
        return cat

    def all_pro_routing_categories(self):
        """Все категории для Pro-воркеров и Pro DNS (Free + Pro + admin_services)."""
        cats = self.all_categories()
        adm = self.pro_admin_category()
        if adm is not None:
            cats.append(adm)
        return cats

    @staticmethod
    def public_categories(categories):
        """Копии категорий без admin_only-сервисов (пустые после фильтрации категории опускаются)."""
        out = []
        for c in categories:
            svcs = [s for s in c.services if not s.admin_only]
            if not svcs:
                continue
            cc = Category(c.id, c.name, pool=c.pool, tier=c.tier)
            cc.services = svcs
            out.append(cc)
        return out

    def admin_only_services(self):
        """Все admin-only сервисы Pro (из pro.categories с admin_only: true и из pro.admin_services)."""
        out = [s for c in self.pro.categories for s in c.services if s.admin_only]
        out.extend(self.pro.admin_services)
        return out

    def active_workers(self, primary_ip=None):
        """Воркеры Free, исключая совпадающие с primary_ip."""
        eff_primary = primary_ip or self.nodes.primary
        return [w for w in self.nodes.workers if w.ip != eff_primary]

    def free_healthy_by_pool(self, primary_ip):
        """{pool: [ip]} для Free при условии, что все воркеры живы (для сборки)."""
        workers = self.active_workers(primary_ip)
        if not workers:
            pools = self.nodes.pools_dict()
            return OrderedDict((p, [primary_ip]) for p in pools)
        extra = [primary_ip] if (self.nodes.include_primary_in_dns and primary_ip) else None
        return poolrouting.workers_by_pool([w.as_dict(with_ssh=False) for w in workers],
                                           self.nodes.pools_dict(), extra_ips=extra)


def effective_pool(category, service):
    return poolrouting.effective_pool(service.pool, category.pool)


# -------------------------------------------------------------------- парсер


class ParseError(Exception):
    pass


def _need(obj, key, where, kind):
    """Достаёт obj[key] с проверкой типа. Ошибка указывает, где именно сломалось."""
    if not isinstance(obj, dict):
        raise ParseError("%s: ожидался словарь, а не %s" % (where, type(obj).__name__))
    if key not in obj:
        raise ParseError("%s: не хватает поля «%s»" % (where, key))
    val = obj[key]
    if not isinstance(val, kind):
        want = "строка" if kind is str else ("словарь" if kind is dict else "список")
        raise ParseError("%s: поле «%s» должно быть %s, а не %s"
                         % (where, key, want, type(val).__name__))
    return val


def _domains(raw, where):
    out = []
    for i, d in enumerate(raw):
        if not isinstance(d, str):
            raise ParseError("%s: домен #%d — не строка, а %s (%r). "
                             "Домены вида 1.1.1.1 нужно брать в кавычки"
                             % (where, i + 1, type(d).__name__, d))
        out.append(d.strip().lower())
    return out


def _opt_str(obj, key, where):
    if key not in obj or obj[key] is None:
        return None
    val = obj[key]
    if not isinstance(val, str):
        raise ParseError("%s: поле «%s» должно быть строкой, а не %s" % (where, key, type(val).__name__))
    s = val.strip()
    return s if s else None


def _opt_int(obj, key, where, default=None):
    if key not in obj or obj[key] is None:
        return default
    val = obj[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise ParseError("%s: поле «%s» должно быть целым числом, а не %s" % (where, key, type(val).__name__))
    return val


def _opt_float(obj, key, where, default=None):
    if key not in obj or obj[key] is None:
        return default
    val = obj[key]
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        raise ParseError("%s: поле «%s» должно быть числом, а не %s" % (where, key, type(val).__name__))
    return float(val)


def _opt_bool(obj, key, where, default=False):
    if key not in obj or obj[key] is None:
        return default
    val = obj[key]
    if not isinstance(val, bool):
        raise ParseError("%s: поле «%s» должно быть булевым значением" % (where, key))
    return val


def _slugify(text):
    s = re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_")
    return s[:24] or "cat"


def service_slug(name):
    """Человекочитаемый URL-слаг сервиса по умолчанию (латиница, цифры, дефисы)."""
    base = name.split("(", 1)[0].strip() or name
    s = re.sub(r"[^a-z0-9]+", "-", base.lower()).strip("-")
    s = s[:48].rstrip("-")
    return s or "service"


def parse_workers_arg(raw_workers, pools):
    """Разбирает CLI-аргумент --workers ip1,ip2 (или name=ip:weight); воркеры попадают во все пулы."""
    workers = []
    for idx, item in enumerate(raw_workers.split(","), 1):
        token = item.strip()
        if not token:
            continue
        name = "worker-%d" % idx
        weight = 1
        if "=" in token:
            name_part, token = token.split("=", 1)
            name = name_part.strip() or name
        if ":" in token:
            ip_part, weight_part = token.rsplit(":", 1)
            ip_str = ip_part.strip()
            try:
                weight = int(weight_part.strip())
            except ValueError:
                raise ParseError("--workers: некорректный вес «%s» для «%s»" % (weight_part, ip_str))
        else:
            ip_str = token.strip()
        workers.append(WorkerNode(ip=ip_str, name=name, weight=weight, pools=list(pools)))
    return workers


def _parse_pools(raw, where, cluster):
    if raw is None:
        return
    if not isinstance(raw, dict):
        raise ParseError("%s: pools должен быть словарём {имя: {...}}" % where)
    for name, praw in raw.items():
        pname = str(name).strip()
        praw = praw or {}
        if not isinstance(praw, dict):
            raise ParseError("%s: pools.%s должен быть словарём" % (where, pname))
        cluster.pools[pname] = Pool(
            pname,
            note=str(praw.get("note") or "").strip(),
            fallback=_opt_str(praw, "fallback", "%s: pools.%s" % (where, pname)),
            strict_allowlist=_opt_bool(praw, "strict_allowlist", "%s: pools.%s" % (where, pname)),
            max_clients=_opt_int(praw, "max_clients", "%s: pools.%s" % (where, pname), default=None),
        )
    if poolrouting.DEFAULT_POOL not in cluster.pools:
        cluster.pools[poolrouting.DEFAULT_POOL] = Pool(poolrouting.DEFAULT_POOL)


def _parse_regions(raw, where, cluster):
    if raw is None:
        return
    if not isinstance(raw, dict):
        raise ParseError("%s: regions должен быть словарём {код: {name: ...}}" % where)
    for code, rraw in raw.items():
        rcode = str(code).strip().lower()
        rwhere = "%s: regions.%s" % (where, rcode)
        if not isinstance(rraw, dict):
            raise ParseError("%s должен быть словарём" % rwhere)
        rname = _need(rraw, "name", rwhere, str).strip()
        rnote = str(rraw.get("note") or "").strip()
        cluster.regions[rcode] = Region(
            rcode,
            rname,
            note=rnote,
            probe_timeout=_opt_float(rraw, "probe_timeout", rwhere, default=None),
            fail_threshold=_opt_int(rraw, "fail_threshold", rwhere, default=None),
            rise_threshold=_opt_int(rraw, "rise_threshold", rwhere, default=None),
        )


def _parse_workers(raw, where, cluster):
    if raw is None:
        return
    if not isinstance(raw, list):
        raise ParseError("%s: workers должен быть списком" % where)
    for wi, wraw in enumerate(raw, 1):
        wwhere = "%s: workers[%d]" % (where, wi)
        if isinstance(wraw, str):
            cluster.workers.append(WorkerNode(ip=wraw.strip(), name="worker-%d" % wi))
        elif isinstance(wraw, dict):
            wip = _need(wraw, "ip", wwhere, str).strip()
            wname = _opt_str(wraw, "name", wwhere) or "worker-%d" % wi
            wweight = _opt_int(wraw, "weight", wwhere, default=1)
            wpools = wraw.get("pools")
            if wpools is None:
                wpools = [poolrouting.DEFAULT_POOL]
            elif isinstance(wpools, str):
                wpools = [wpools]
            elif not isinstance(wpools, list):
                raise ParseError("%s: pools должен быть списком имён пулов" % wwhere)
            wregion = _opt_str(wraw, "region", wwhere)
            cluster.workers.append(WorkerNode(
                ip=wip, name=wname, weight=wweight,
                pools=[str(p).strip() for p in wpools if str(p).strip()],
                ssh_user=_opt_str(wraw, "ssh_user", wwhere),
                ssh_user_env=_opt_str(wraw, "ssh_user_env", wwhere),
                ssh_key=_opt_str(wraw, "ssh_key", wwhere),
                ssh_key_env=_opt_str(wraw, "ssh_key_env", wwhere),
                ssh_port=_opt_int(wraw, "ssh_port", wwhere, default=None),
                secret_env=_opt_str(wraw, "secret_env", wwhere),
                max_clients=_opt_int(wraw, "max_clients", wwhere, default=None),
                region=wregion.lower() if wregion else None,
            ))
        else:
            raise ParseError("%s: ожидался словарь или строка с IP" % wwhere)


def _parse_service(sraw, swhere, default_admin_only=False):
    if not isinstance(sraw, dict):
        raise ParseError("%s: ожидался словарь описания сервиса, а не %s" % (swhere, type(sraw).__name__))
    sname = _need(sraw, "name", swhere, str).strip()
    sslug = _opt_str(sraw, "slug", swhere)
    admin_only = _opt_bool(sraw, "admin_only", swhere, default=default_admin_only)
    if default_admin_only and not admin_only:
        raise ParseError("%s: в списке admin_services нельзя указывать admin_only: false" % swhere)
    svc = Service(
        sname,
        pool=_opt_str(sraw, "pool", swhere),
        slug=sslug.lower() if sslug else None,
        note=_opt_str(sraw, "note", swhere),
        admin_only=admin_only,
    )
    svc.domains = _domains(_need(sraw, "domains", "сервис «%s»" % sname, list),
                           "сервис «%s»" % sname)
    excl_raw = sraw.get("exclude_domains")
    if excl_raw is not None:
        if not isinstance(excl_raw, list):
            raise ParseError("сервис «%s»: поле «exclude_domains» должно быть списком, а не %s"
                             % (sname, type(excl_raw).__name__))
        svc.exclude_domains = _domains(excl_raw, "сервис «%s» / exclude_domains" % sname)
    return svc


def _parse_categories(raw, where, tier):
    if not isinstance(raw, list) or not raw:
        raise ParseError("%s: categories должен быть непустым списком" % where)
    out = []
    for ci, craw in enumerate(raw, 1):
        cwhere = "%s: categories[%d]" % (where, ci)
        cname = _need(craw, "name", cwhere, str).strip()
        cid = _opt_str(craw, "id", cwhere) or _slugify(cname)
        cat = Category(cid, cname, pool=_opt_str(craw, "pool", cwhere), tier=tier)
        for si, sraw in enumerate(_need(craw, "services", "categories «%s»" % cname, list), 1):
            swhere = "categories «%s» / services[%d]" % (cname, si)
            cat.services.append(_parse_service(sraw, swhere, default_admin_only=False))
        out.append(cat)
    return out


def _read_yaml(path):
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError) as exc:
        raise ParseError("%s: не удалось прочитать YAML — %s" % (path, exc)) from exc
    except yaml.YAMLError as exc:
        raise ParseError("%s: не разобрался YAML — %s" % (path, exc))
    if not isinstance(data, dict):
        raise ParseError("%s: на верхнем уровне ожидался словарь" % path)
    return data


def _load_config(path):
    data = _read_yaml(path)
    includes = data.pop("include", [])
    if not isinstance(includes, list):
        raise ParseError("%s: include должен быть списком путей" % path)
    for name in includes:
        if not isinstance(name, str) or not name.strip() or Path(name).is_absolute() or ".." in Path(name).parts:
            raise ParseError("%s: неверный относительный путь в include: %r" % (path, name))
        source = path.parent / name
        part = _read_yaml(source)
        if "include" in part:
            raise ParseError("%s: вложенные include не поддерживаются" % source)
        for key, value in part.items():
            if key not in data:
                data[key] = value
                continue
            # Только pro разделён между каталогом и инфраструктурой.
            if key != "pro" or not isinstance(data[key], dict) or not isinstance(value, dict):
                raise ParseError("%s: раздел «%s» уже задан" % (source, key))
            for field, item in value.items():
                if field in data[key]:
                    raise ParseError("%s: поле pro.%s уже задано" % (source, field))
                data[key][field] = item
    return data


def parse(path):
    data = _load_config(Path(path))

    doc = Doc()

    doc.dedicated = data.get("dedicated")
    meta = data.get("meta") or {}
    if not isinstance(meta, dict):
        raise ParseError("%s: meta должен быть словарём" % path)
    for k, v in meta.items():
        doc.meta[str(k)] = "" if v is None else str(v)

    free_raw = data.get("free")
    if free_raw is not None:
        if not isinstance(free_raw, dict):
            raise ParseError("%s: free должен быть словарём" % path)
        doc.free.domain = (_opt_str(free_raw, "domain", "%s: free" % path) or "").lower() or None
        legacy = free_raw.get("legacy_domains") or []
        if isinstance(legacy, str):
            legacy = [legacy]
        if not isinstance(legacy, list):
            raise ParseError("%s: free.legacy_domains должен быть списком" % path)
        doc.free.legacy_domains = [str(d).strip().lower() for d in legacy if str(d).strip()]

    nodes_raw = data.get("nodes")
    if nodes_raw is not None:
        where = "%s: nodes" % path
        if not isinstance(nodes_raw, dict):
            raise ParseError("%s должен быть словарём" % where)
        if nodes_raw.get("primary") is not None:
            doc.nodes.primary = str(nodes_raw["primary"]).strip()
        doc.nodes.primary_max_clients = _opt_int(nodes_raw, "primary_max_clients", where)
        doc.nodes.include_primary_in_dns = _opt_bool(nodes_raw, "include_primary_in_dns", where)
        probe_sni = _opt_str(nodes_raw, "probe_sni", where)
        if probe_sni:
            doc.nodes.probe_sni = probe_sni.lower()
        doc.nodes.max_clients = _opt_int(nodes_raw, "max_clients", where, default=None)
        doc.nodes.node_admin_alerts = _opt_bool(nodes_raw, "node_admin_alerts", where)
        doc.nodes.enforce_max_clients = _opt_bool(nodes_raw, "enforce_max_clients", where, default=True)
        _parse_pools(nodes_raw.get("pools"), where, doc.nodes)
        _parse_regions(nodes_raw.get("regions"), where, doc.nodes)
        _parse_workers(nodes_raw.get("workers"), where, doc.nodes)

    doc.categories = _parse_categories(data.get("categories"), path, "free")

    for gi, graw in enumerate(data.get("disabled") or [], 1):
        where = "%s: disabled[%d]" % (path, gi)
        g = Group(_need(graw, "name", where, str).strip())
        g.note = str(graw.get("note") or "").strip()
        g.domains = _domains(_need(graw, "domains", where, list), where)
        doc.disabled.append(g)

    pt = data.get("passthrough") or {}
    if pt:
        if not isinstance(pt, dict):
            raise ParseError("%s: passthrough должен быть словарём с note и domains" % path)
        doc.passthrough.note = str(pt.get("note") or "").strip()
        doc.passthrough.domains = _domains(pt.get("domains") or [], "%s: passthrough" % path)

    if "admin_services" in data:
        raise ParseError("%s: admin_services задаётся внутри секции pro: "
                         "(сервисы только для админа доступны только в Pro)" % path)

    pro_raw = data.get("pro")
    if pro_raw is not None:
        where = "%s: pro" % path
        if not isinstance(pro_raw, dict):
            raise ParseError("%s должен быть словарём" % where)
        doc.pro.enabled = True
        doc.pro.domain = (_need(pro_raw, "domain", where, str).strip().lower())
        doc.pro.dns_ip = _need(pro_raw, "dns_ip", where, str).strip()
        doc.pro.cp_ip = _opt_str(pro_raw, "cp_ip", where)
        doc.pro.max_clients = _opt_int(pro_raw, "max_clients", where, default=None)
        doc.pro.node_admin_alerts = _opt_bool(pro_raw, "node_admin_alerts", where)
        doc.pro.enforce_max_clients = _opt_bool(pro_raw, "enforce_max_clients", where, default=True)
        _parse_pools(pro_raw.get("pools"), where, doc.pro)
        _parse_regions(pro_raw.get("regions"), where, doc.pro)
        _parse_workers(_need(pro_raw, "workers", where, list), where, doc.pro)
        if "backup" in pro_raw:
            backup = _need(pro_raw, "backup", where, dict)
            doc.pro.backup = {
                "domain": _need(backup, "domain", "pro.backup", str).strip().lower(),
                "dns_ip": _need(backup, "dns_ip", "pro.backup", str).strip(),
                "mirrors": _need(backup, "mirrors", "pro.backup", dict),
                "publish": backup.get("publish", False),
            }
        doc.pro.categories = _parse_categories(pro_raw.get("categories"), where, "pro")
        admin_svcs_raw = pro_raw.get("admin_services")
        if admin_svcs_raw is not None:
            if not isinstance(admin_svcs_raw, list):
                raise ParseError("%s: admin_services должен быть списком сервисов" % where)
            for si, sraw in enumerate(admin_svcs_raw, 1):
                doc.pro.admin_services.append(
                    _parse_service(sraw, "%s: admin_services[%d]" % (where, si), default_admin_only=True)
                )

    return doc


# ---------------------------------------------------------------- валидация


def _validate_env_ref(val, field_name, worker_name, errors):
    var_name = val[2:-1] if (val.startswith("${") and val.endswith("}")) else val[1:]
    if not ENV_VAR_RE.match(var_name):
        errors.append("некорректное имя переменной окружения в %s=«%s» у воркера «%s»"
                      % (field_name, val, worker_name))


def _is_placeholder_ip(ip):
    try:
        return ipaddress.IPv4Address(ip) in PLACEHOLDER_NET
    except ipaddress.AddressValueError:
        return False


def _validate_cluster(cluster, label, forbidden_ips, errors, warnings):
    """Проверяет воркеры и пулы одного кластера (Free или Pro)."""
    if cluster.max_clients is not None and cluster.max_clients < 1:
        errors.append("%s: max_clients должен быть >= 1" % label)
    pools = cluster.pools
    regions = getattr(cluster, "regions", None) or {}
    for rcode, reg in regions.items():
        if not SLUG_RE.match(rcode):
            errors.append("%s: код региона «%s» должен соответствовать %s" % (label, rcode, SLUG_RE.pattern))
        if not reg.name:
            errors.append("%s: у региона «%s» не указано название (name)" % (label, rcode))
        if reg.probe_timeout is not None and not (0.1 <= reg.probe_timeout <= 60.0):
            errors.append("%s: у региона «%s» probe_timeout должен быть в диапазоне 0.1..60 секунд" % (label, rcode))
        if reg.fail_threshold is not None and reg.fail_threshold < 1:
            errors.append("%s: у региона «%s» fail_threshold должен быть >= 1" % (label, rcode))
        if reg.rise_threshold is not None and reg.rise_threshold < 1:
            errors.append("%s: у региона «%s» rise_threshold должен быть >= 1" % (label, rcode))
    seen_worker_ips = set()
    for w in cluster.workers:
        try:
            ipaddress.IPv4Address(w.ip)
        except ipaddress.AddressValueError:
            errors.append("%s: некорректный IPv4-адрес воркера «%s»: «%s»" % (label, w.name, w.ip))
        if w.ip in forbidden_ips:
            errors.append("%s: IP воркера «%s» (%s) совпадает с другим узлом кластера" % (label, w.name, w.ip))
        if w.ip in seen_worker_ips:
            errors.append("%s: дублирующийся IP воркера: %s" % (label, w.ip))
        seen_worker_ips.add(w.ip)
        if _is_placeholder_ip(w.ip):
            warnings.append("%s: IP воркера «%s» (%s) — адрес-заглушка из 203.0.113.0/24, замените на настоящий"
                            % (label, w.name, w.ip))
        if w.weight < 1:
            errors.append("%s: вес (weight) воркера «%s» (%s) должен быть >= 1" % (label, w.name, w.ip))
        if w.max_clients is not None and w.max_clients < 1:
            errors.append("%s: max_clients воркера «%s» (%s) должен быть >= 1" % (label, w.name, w.ip))
        if not w.pools:
            errors.append("%s: у воркера «%s» пустой список pools" % (label, w.name))
        for pname in w.pools:
            if pname not in pools:
                errors.append("%s: воркер «%s» ссылается на неизвестный пул «%s»" % (label, w.name, pname))
        if w.region is not None:
            if not regions:
                errors.append("%s: воркер «%s» указывает region=«%s», но секция regions не объявлена"
                              % (label, w.name, w.region))
            elif w.region not in regions:
                errors.append("%s: воркер «%s» ссылается на неизвестный регион «%s»"
                              % (label, w.name, w.region))
        if w.ssh_port is not None and not (1 <= w.ssh_port <= 65535):
            errors.append("%s: некорректный ssh_port у воркера «%s»: %s" % (label, w.name, w.ssh_port))
        for fname, fval in (("ssh_user_env", w.ssh_user_env), ("ssh_key_env", w.ssh_key_env),
                            ("secret_env", w.secret_env)):
            if fval is not None and not ENV_VAR_RE.match(fval):
                errors.append("%s: некорректное имя переменной окружения %s=«%s» у воркера «%s»"
                              % (label, fname, fval, w.name))
        if w.ssh_user is not None and w.ssh_user.startswith("$"):
            _validate_env_ref(w.ssh_user, "ssh_user", w.name, errors)
        if w.ssh_key is not None:
            if "-----BEGIN" in w.ssh_key or "\n" in w.ssh_key:
                errors.append("%s: воркер «%s»: нельзя хранить приватный SSH-ключ в конфигурации кластера; "
                              "используйте ssh_key_env или путь к файлу" % (label, w.name))
            elif w.ssh_key.startswith("$"):
                _validate_env_ref(w.ssh_key, "ssh_key", w.name, errors)

    for pname, pool in pools.items():
        if not SLUG_RE.match(pname):
            errors.append("%s: имя пула «%s» должно соответствовать %s" % (label, pname, SLUG_RE.pattern))
        if pool.max_clients is not None and pool.max_clients < 1:
            errors.append("%s: max_clients пула «%s» должен быть >= 1" % (label, pname))
        if pool.fallback and pool.fallback not in pools:
            errors.append("%s: пул «%s» ссылается на неизвестный fallback «%s»" % (label, pname, pool.fallback))
        # цикл fallback
        seen, cur = set(), pname
        while cur:
            if cur in seen:
                errors.append("%s: цикл fallback среди пулов начиная с «%s»" % (label, pname))
                break
            seen.add(cur)
            nxt = pools.get(cur)
            cur = nxt.fallback if nxt else None
    if cluster.workers:
        by_pool = cluster.workers_by_pool()
        for pname in pools:
            if not by_pool.get(pname):
                errors.append("%s: в пуле «%s» нет ни одного воркера" % (label, pname))


def _validate_service_list(services, cat_name, pools, label, errors, warnings, seen, seen_slugs,
                           allow_admin_only=False):
    names = [s.name for s in services]
    for n in sorted(set(n for n in names if names.count(n) > 1)):
        warnings.append("%s: в «%s» два сервиса с именем «%s»" % (label, cat_name, n))
    for s in services:
        svc_loc = "%s / %s" % (cat_name, s.name)
        if s.admin_only and not allow_admin_only:
            errors.append("%s: сервис «%s» помечен admin_only — сервисы только для админа доступны только в pro "
                          "(pro.admin_services или pro.categories)" % (label, svc_loc))
        eff_slug = s.slug or service_slug(s.name)
        if len(eff_slug) < 2 or len(eff_slug) > 48 or not SERVICE_SLUG_RE.match(eff_slug):
            errors.append("%s: некорректный slug «%s» у сервиса «%s» (ожидается %s, 2..48 симв.)"
                          % (label, eff_slug, svc_loc, SERVICE_SLUG_RE.pattern))
        elif eff_slug in seen_slugs:
            errors.append("slug сервиса «%s» совпадает у «%s» и «%s» — укажите уникальный slug"
                          % (eff_slug, seen_slugs[eff_slug], svc_loc))
        else:
            seen_slugs[eff_slug] = svc_loc
        if s.pool and s.pool not in pools:
            errors.append("%s: сервис «%s» ссылается на неизвестный пул «%s»"
                          % (label, svc_loc, s.pool))
        if not s.domains:
            warnings.append("%s: сервис «%s» без доменов" % (label, svc_loc))
        for d in s.domains:
            if not DOMAIN_RE.match(d):
                errors.append("некорректный домен «%s» (%s)" % (d, svc_loc))
            elif IPISH_RE.match(d):
                warnings.append("«%s» похож на IP-адрес, а не на домен (%s)" % (d, svc_loc))
            if d in seen:
                errors.append("домен %s указан дважды: «%s» и «%s»" % (d, seen[d], svc_loc))
            else:
                seen[d] = svc_loc
        seen_excl = set()
        for ex in s.exclude_domains:
            if not DOMAIN_RE.match(ex):
                errors.append("некорректный домен в exclude_domains «%s» (%s)" % (ex, svc_loc))
            elif IPISH_RE.match(ex):
                warnings.append("«%s» в exclude_domains похож на IP-адрес, а не на домен (%s)" % (ex, svc_loc))
            if ex in seen_excl:
                errors.append("домен %s указан дважды в exclude_domains (%s)" % (ex, svc_loc))
            seen_excl.add(ex)
            if not any(ex.endswith("." + d) for d in s.domains):
                errors.append("exclude_domains «%s» (%s) должен быть поддоменом одного из доменов сервиса"
                              % (ex, svc_loc))


def _validate_categories(categories, pools, label, errors, warnings, seen, seen_slugs=None,
                         allow_admin_only=False):
    """Проверяет домены/пулы/слаги категорий; seen — общий словарь домен -> «кат / сервис»."""
    ids = set()
    if seen_slugs is None:
        seen_slugs = {}
    for c in categories:
        if not SLUG_RE.match(c.id):
            errors.append("%s: id категории «%s» («%s») должен соответствовать %s"
                          % (label, c.id, c.name, SLUG_RE.pattern))
        if c.id in ids:
            errors.append("%s: id категории «%s» встречается дважды" % (label, c.id))
        ids.add(c.id)
        if c.pool and c.pool not in pools:
            errors.append("%s: категория «%s» ссылается на неизвестный пул «%s»" % (label, c.name, c.pool))
        if not c.services:
            warnings.append("%s: категория «%s» пуста" % (label, c.name))
        _validate_service_list(c.services, c.name, pools, label, errors, warnings, seen, seen_slugs,
                               allow_admin_only=allow_admin_only)
    return ids


DEDICATED_LIMITS = ("max_profiles", "max_bound_ips", "max_custom_services",
                    "max_custom_domains", "max_exclusions", "qps_limit")


def validate_dedicated(cfg):
    if cfg is None:
        return []
    if not isinstance(cfg, dict) or type(cfg.get("enabled")) is not bool:
        return ["dedicated.enabled: требуется true или false"]
    errors = []
    domain = cfg.get("domain", "")
    if not isinstance(domain, str) or ((domain or cfg["enabled"]) and
            (len(domain) > 220 or not DOMAIN_RE.fullmatch(domain) or domain.split(".")[-1].isdigit())):
        errors.append("dedicated.domain: требуется домен")
    plans = cfg.get("plans")
    family = plans.get("family") if isinstance(plans, dict) else None
    if not isinstance(family, dict):
        return errors + ["dedicated.plans.family: требуется тариф"]
    if family.get("provider") != "netgrid" or family.get("provider_plan") != "starter":
        errors.append("dedicated: поддерживается NetGrid Starter")
    for key in DEDICATED_LIMITS:
        if type(family.get(key)) is not int or family[key] <= 0:
            errors.append("dedicated.%s: требуется положительное целое" % key)
    if type(family.get("supercell")) is not bool:
        errors.append("dedicated.supercell: требуется true или false")
    locations = cfg.get("locations", [])
    if not isinstance(locations, list):
        return errors + ["dedicated.locations: требуется список"]
    seen = set()
    active = recommended = 0
    for loc in locations:
        if not isinstance(loc, dict) or not all(isinstance(loc.get(k), str) for k in ("id", "country", "name")):
            errors.append("dedicated.locations: нужны id, country и name")
            continue
        if (not re.fullmatch("[a-z][a-z0-9-]*", loc["id"]) or loc["id"] in seen
                or not re.fullmatch("[A-Z]{2}", loc["country"]) or not loc["name"].strip()
                or type(loc.get("dc_id")) is not int or loc["dc_id"] < 1
                or type(loc.get("enabled")) is not bool or type(loc.get("recommended", False)) is not bool):
            errors.append("dedicated.locations: ошибка или дубль %s" % loc["id"])
            continue
        seen.add(loc["id"])
        if loc["enabled"]:
            active += 1
            recommended += loc.get("recommended", False)
    if (cfg["enabled"] and not active) or recommended > 1:
        errors.append("dedicated.locations: проверьте доступные и рекомендованные страны")
    return errors


def public_dedicated(cfg):
    if not cfg:
        return {"enabled": False, "locations": []}
    family = cfg["plans"]["family"]
    return {"enabled": cfg["enabled"], "plan": "dedicated_family", "domain": cfg.get("domain", ""),
            "limits": {k: family[k] for k in DEDICATED_LIMITS + ("supercell",)},
            "locations": [{k: loc.get(k, False) for k in ("id", "country", "name", "recommended")}
                          for loc in cfg.get("locations", []) if cfg["enabled"] and loc["enabled"]]}


def validate_backup(doc, forbidden, errors):
    backup = doc.pro.backup
    if not backup:
        return
    domain = backup["domain"]
    if not DOMAIN_RE.fullmatch(domain) or domain in {doc.pro.domain, *free_domains(doc), site_domain(doc), check_domain(doc)}:
        errors.append("pro.backup.domain: нужен отдельный домен резервного DNS")
    if not isinstance(backup["publish"], bool):
        errors.append("pro.backup.publish: ожидается true или false")
    names = {w.name for w in doc.pro.workers}
    if set(backup["mirrors"]) != names or len(names) != len(doc.pro.workers):
        errors.append("pro.backup.mirrors: нужно ровно одно зеркало для каждого Pro-воркера")
    if (any(not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,35}", n) for n in names)
            or names & ({"pro-dns-ru", "primary", "pro-dns"} | {"mir-" + n for n in names})):
        errors.append("pro.backup: конфликт или недопустимое имя узла")
    used = forbidden | {doc.pro.cp_ip} | {w.ip for w in doc.pro.workers}
    for ip in [backup["dns_ip"], *backup["mirrors"].values()]:
        try:
            if not isinstance(ip, str) or str(ipaddress.IPv4Address(ip)) != ip or ip in used:
                raise ValueError
            used.add(ip)
        except ValueError:
            errors.append("pro.backup: нужен уникальный IPv4 для каждой ноды: %r" % ip)


def validate(doc, primary_ip=None):
    errors, warnings = [], []

    if doc.nodes.primary:
        try:
            ipaddress.IPv4Address(doc.nodes.primary)
        except ipaddress.AddressValueError:
            errors.append("некорректный IPv4-адрес nodes.primary: «%s»" % doc.nodes.primary)

    if doc.nodes.primary_max_clients is not None and doc.nodes.primary_max_clients < 1:
        errors.append("nodes.primary_max_clients должен быть >= 1")

    if doc.nodes.probe_sni and not DOMAIN_RE.match(doc.nodes.probe_sni):
        errors.append("некорректный домен nodes.probe_sni: «%s»" % doc.nodes.probe_sni)

    try:
        extract_domain(doc)
    except ParseError as exc:
        errors.append(str(exc))
    for d in doc.free.legacy_domains:
        if not DOMAIN_RE.match(d):
            errors.append("некорректный домен в free.legacy_domains: «%s»" % d)

    primary_ips = set(p for p in (doc.nodes.primary, primary_ip) if p)
    _validate_cluster(doc.nodes, "nodes", primary_ips, errors, warnings)

    seen = {}
    seen_slugs = {}
    free_ids = _validate_categories(doc.categories, doc.nodes.pools, "categories", errors, warnings, seen, seen_slugs)

    if doc.pro.enabled:
        if not DOMAIN_RE.match(doc.pro.domain or ""):
            errors.append("некорректный домен pro.domain: «%s»" % doc.pro.domain)
        for ip_label, ip_val in (("pro.dns_ip", doc.pro.dns_ip), ("pro.cp_ip", doc.pro.cp_ip)):
            if ip_val is None:
                continue
            try:
                ipaddress.IPv4Address(ip_val)
            except ipaddress.AddressValueError:
                errors.append("некорректный IPv4-адрес %s: «%s»" % (ip_label, ip_val))
            else:
                if _is_placeholder_ip(ip_val):
                    warnings.append("%s = %s — адрес-заглушка из 203.0.113.0/24, замените на настоящий"
                                    % (ip_label, ip_val))
        if not doc.pro.workers:
            errors.append("pro.workers должен содержать хотя бы один воркер")
        forbidden = set(primary_ips)
        forbidden.update(w.ip for w in doc.nodes.workers)
        if doc.pro.dns_ip:
            forbidden.add(doc.pro.dns_ip)
        _validate_cluster(doc.pro, "pro", forbidden, errors, warnings)
        validate_backup(doc, forbidden, errors)
        pro_ids = _validate_categories(doc.pro.categories, doc.pro.pools, "pro.categories", errors, warnings,
                                       seen, seen_slugs, allow_admin_only=True)
        if doc.pro.admin_services:
            _validate_service_list(doc.pro.admin_services, "admin_services", doc.pro.pools,
                                   "pro.admin_services", errors, warnings, seen, seen_slugs,
                                   allow_admin_only=True)
        for cid in sorted(free_ids & pro_ids):
            errors.append("id категории «%s» используется и в categories, и в pro.categories" % cid)

    pt = set(doc.passthrough.domains)
    for d in sorted(set(seen) & pt):
        errors.append("домен %s есть и в каталоге, и в passthrough — уберите его из одного из списков" % d)

    all_excl = set(doc.excluded_domains(doc.all_pro_routing_categories()))
    for d in sorted(set(seen) & all_excl):
        errors.append("домен %s одновременно указан в domains («%s») и в exclude_domains" % (d, seen[d]))

    dis = {d: g.name for g in doc.disabled for d in g.domains}
    for d in sorted(set(seen) & set(dis)):
        warnings.append("домен %s активен, но также перечислен в disabled «%s» — эта строка ни на что не влияет"
                        % (d, dis[d]))

    errors.extend(validate_dedicated(doc.dedicated))
    return errors, warnings


# ---------------------------------------------------- фрагменты для nginx


def map_entries(categories, value, exclude_value=None):
    """Ключи для map в nginx: активные домены (и опциональные исключения поддоменов), по одному на строку."""
    all_lens = [
        len(d)
        for c in categories
        for s in c.services
        for d in (list(s.domains) + (list(s.exclude_domains) if exclude_value is not None else []))
    ]
    width = max(all_lens, default=0) + 2
    out = []
    for i, c in enumerate(categories, 1):
        out.append("# %d. %s" % (i, c.name))
        for svc in c.services:
            out.append("#   %s [pool: %s]" % (svc.name, effective_pool(c, svc)))
            for d in svc.domains:
                out.append("%-*s %s;" % (width, "." + d, value))
            if exclude_value is not None:
                for ex in svc.exclude_domains:
                    out.append("%-*s %s;" % (width, "." + ex, exclude_value))
        out.append("")
    return "\n".join(out)


def map_entries_for_pool(categories, value, pool_name, exclude_value=None):
    """То же, но только домены, чей сервис маршрутизируется в указанный пул."""
    subset = []
    for c in categories:
        services = [s for s in c.services if effective_pool(c, s) == pool_name]
        if services:
            cc = Category(c.id, c.name, pool=c.pool, tier=c.tier)
            cc.services = services
            subset.append(cc)
    return map_entries(subset, value, exclude_value=exclude_value)


def domain_pools(categories):
    """{домен: пул} для всех активных доменов."""
    out = OrderedDict()
    for c in categories:
        for s in c.services:
            pool = effective_pool(c, s)
            for d in s.domains:
                out[d] = pool
    return out


def service_map_json(doc, categories=None):
    """{домен: {service, category, category_id, tier, pool[, admin_only]}} для статистики и healthcheck."""
    mapping = OrderedDict()
    for d, c, s in doc.active(categories):
        entry = OrderedDict([
            ("service", s.name),
            ("category", c.name),
            ("category_id", c.id),
            ("tier", c.tier),
            ("pool", effective_pool(c, s)),
        ])
        if s.admin_only:
            entry["admin_only"] = True
        mapping[d] = entry
    return json.dumps(mapping, ensure_ascii=False, indent=2) + "\n"


def cluster_nodes_json(doc, primary_ip):
    """JSON-описание кластера Free для healthcheck.py и deploy.sh."""
    domain = extract_domain(doc)
    payload = OrderedDict([
        ("primary", primary_ip),
        ("domain", domain),
        ("free_domains", free_domains(doc)),
        ("check_domain", check_domain(doc)),
        ("site_origin", doc.meta.get("origin", "").rstrip("/")),
        ("cert_domains", cert_domains(doc)),
        ("include_primary_in_dns", bool(doc.nodes.include_primary_in_dns)),
        ("probe_sni", doc.nodes.probe_sni or "claude.ai"),
        ("max_clients", doc.nodes.max_clients),
        ("primary_max_clients", doc.nodes.primary_max_clients),
        ("pools", OrderedDict((n, p.as_dict()) for n, p in doc.nodes.pools.items())),
        ("workers", [w.as_dict(idx) for idx, w in enumerate(doc.active_workers(primary_ip), 1)]),
    ])
    if doc.nodes.regions:
        payload["regions"] = OrderedDict((c, r.as_dict()) for c, r in doc.nodes.regions.items())
    # control plane опрашивает /node-stats.json воркеров (nodewatch) — stats_collector не считает его клиентом
    cp_ip = getattr(getattr(doc, "pro", None), "cp_ip", None)
    if cp_ip:
        payload["ignore_ips"] = [cp_ip]
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


def pro_nodes_json(doc):
    payload = OrderedDict([
        ("domain", doc.pro.domain),
        ("dns_ip", doc.pro.dns_ip),
        ("cp_ip", doc.pro.cp_ip),
        ("backup", doc.pro.backup),
        ("check_domain", check_domain(doc)),
        ("site_origin", doc.meta.get("origin", "").rstrip("/")),
        ("cert_domains", cert_domains(doc)),
        ("probe_sni", doc.nodes.probe_sni or "claude.ai"),
        ("max_clients", doc.pro.max_clients),
        ("pools", OrderedDict((n, p.as_dict()) for n, p in doc.pro.pools.items())),
        ("regions", OrderedDict((c, r.as_dict()) for c, r in doc.pro.regions.items())),
        ("workers", [w.as_dict(idx) for idx, w in enumerate(doc.pro.workers, 1)]),
    ])
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


def free_policy_map_json(doc, primary_ip):
    """Карта доменов и пулов для pro_dns.py --tier free (каталог Free + passthrough)."""
    cats = list(doc.categories)
    domains = OrderedDict()
    for d, c, s in doc.active(cats):
        domains[d] = OrderedDict([
            ("service", s.name),
            ("category_id", c.id),
            ("tier", c.tier),
            ("pool", effective_pool(c, s)),
        ])
    domain = extract_domain(doc)
    payload = OrderedDict([
        ("tier", "free"),
        ("domain", domain),
        ("free_domains", free_domains(doc)),
        ("check_domain", check_domain(doc)),
        ("check_ip", primary_ip),
        ("proxy_checks", proxy_checks(doc, doc.nodes)),
        ("dns_ip", primary_ip),
        ("primary", primary_ip),
        ("include_primary_in_dns", bool(doc.nodes.include_primary_in_dns)),
        ("probe_sni", doc.nodes.probe_sni or "claude.ai"),
        ("enforce_max_clients", doc.nodes.enforce_max_clients),
        ("max_clients", doc.nodes.max_clients),
        ("primary_max_clients", doc.nodes.primary_max_clients),
        ("pools", OrderedDict((n, p.as_dict()) for n, p in doc.nodes.pools.items())),
        ("workers", [w.as_dict(idx, with_ssh=False) for idx, w in enumerate(doc.active_workers(primary_ip), 1)]),
        ("categories", [
            OrderedDict([
                ("id", c.id), ("name", c.name), ("tier", c.tier),
                ("pool", c.pool or poolrouting.DEFAULT_POOL),
                ("service_count", len(c.services)), ("domain_count", c.count),
            ]) for c in cats
        ]),
        ("passthrough", sorted(set(doc.passthrough.domains) | set(doc.excluded_domains(cats)))),
        ("domains", domains),
    ])
    if doc.nodes.regions:
        payload["regions"] = OrderedDict((c, r.as_dict()) for c, r in doc.nodes.regions.items())
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


def pro_policy_map_json(doc, backup=None):
    """Карта доменов и пулов для pro_dns.py (каталог Free + Pro + admin_services)."""
    cats = doc.all_categories()
    pub_cats = doc.public_categories(cats)
    domains = OrderedDict()
    for d, c, s in doc.active(cats):
        entry = OrderedDict([
            ("service", s.name),
            ("category_id", c.id),
            ("tier", c.tier),
            ("pool", effective_pool(c, s)),
        ])
        if s.admin_only:
            entry["admin_only"] = True
        domains[d] = entry
    adm_cat = doc.pro_admin_category()
    if adm_cat is not None:
        for d, c, s in doc.active([adm_cat]):
            domains[d] = OrderedDict([
                ("service", s.name),
                ("category_id", ""),
                ("tier", "pro"),
                ("pool", effective_pool(c, s)),
                ("admin_only", True),
            ])
    payload = OrderedDict([
        ("tier", "pro"),
        ("domain", doc.pro.domain),
        ("check_domain", check_domain(doc)),
        ("check_ip", doc.pro.dns_ip),
        ("proxy_checks", proxy_checks(doc, doc.pro)),
        ("dns_ip", doc.pro.dns_ip),
        ("probe_sni", doc.nodes.probe_sni or "claude.ai"),
        ("enforce_max_clients", doc.pro.enforce_max_clients),
        ("max_clients", doc.pro.max_clients),
        ("pools", OrderedDict((n, p.as_dict()) for n, p in doc.pro.pools.items())),
        ("regions", OrderedDict((c, r.as_dict()) for c, r in doc.pro.regions.items())),
        ("workers", [w.as_dict(idx, with_ssh=False) for idx, w in enumerate(doc.pro.workers, 1)]),
        ("categories", [
            OrderedDict([
                ("id", c.id), ("name", c.name), ("tier", c.tier),
                ("pool", c.pool or poolrouting.DEFAULT_POOL),
                ("service_count", len(c.services)), ("domain_count", c.count),
            ]) for c in pub_cats
        ]),
        ("passthrough", sorted(
            set(doc.passthrough.domains) | set(doc.excluded_domains(doc.all_pro_routing_categories()))
        )),
        ("domains", domains),
    ])
    if backup:
        payload.update(domain=backup["domain"], dns_ip=backup["dns_ip"], check_ip=backup["dns_ip"],
                       mirrors={w.ip: backup["mirrors"][w.name] for w in doc.pro.workers})
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


def services_json(doc, primary_ip):
    """Каталог для веб-приложения (web/src/generated/services.json) — без admin-only сервисов."""
    free_domain = extract_domain(doc)
    pub_free = doc.public_categories(doc.categories)
    pub_pro = doc.public_categories(doc.pro.categories)
    pub_all = pub_free + pub_pro

    def svc_dict(c, s):
        d = OrderedDict([
            ("name", s.name),
            ("slug", s.slug or service_slug(s.name)),
            ("pool", effective_pool(c, s)),
        ])
        if s.note:
            d["note"] = s.note
        d["domains"] = list(s.domains)
        if s.exclude_domains:
            d["exclude_domains"] = list(s.exclude_domains)
        return d

    def cat_dict(c):
        return OrderedDict([
            ("id", c.id), ("name", c.name), ("tier", c.tier),
            ("pool", c.pool or poolrouting.DEFAULT_POOL),
            ("services", [svc_dict(c, s) for s in c.services]),
        ])

    def pools_dict(cluster):
        return OrderedDict((n, p.as_dict()) for n, p in cluster.pools.items())

    pro = None
    if doc.pro.enabled:
        pro = OrderedDict([
            ("domain", doc.pro.domain),
            ("dns_ip", doc.pro.dns_ip),
            ("doh_url_template", "https://%s/dns/{token}" % doc.pro.domain),
            ("dot_host_template", "{token}.%s" % doc.pro.domain),
            ("node_admin_alerts", doc.pro.node_admin_alerts),
            ("max_clients", doc.pro.max_clients),
            ("pools", pools_dict(doc.pro)),
            ("regions", OrderedDict((c, r.as_dict()) for c, r in doc.pro.regions.items())),
            ("workers", [w.as_dict(idx, with_ssh=False) for idx, w in enumerate(doc.pro.workers, 1)]),
        ])
        if doc.pro.backup and doc.pro.backup["publish"]:
            pro["backup"] = {k: doc.pro.backup[k] for k in ("domain", "dns_ip", "mirrors")}
    payload = OrderedDict([
        ("meta", OrderedDict([
            ("name", doc.meta.get("name", "")),
            ("origin", doc.meta.get("origin", "").rstrip("/")),
            ("check_domain", check_domain(doc)),
            ("proxy_checks", {**proxy_checks(doc, doc.nodes), **proxy_checks(doc, doc.pro)}),
            ("cert_domains", cert_domains(doc)),
        ])),
        ("free", OrderedDict([
            ("domain", free_domain),
            ("legacy_domains", list(doc.free.legacy_domains)),
            ("dns_ip", primary_ip),
            ("doh_url", "https://%s/dns-query" % free_domain),
            ("dot_host", free_domain),
            ("node_admin_alerts", doc.nodes.node_admin_alerts),
            ("max_clients", doc.nodes.max_clients),
            ("primary_max_clients", doc.nodes.primary_max_clients),
            ("pools", pools_dict(doc.nodes)),
            ("workers", [w.as_dict(idx, with_ssh=False) for idx, w in enumerate(doc.active_workers(primary_ip), 1)]),
        ])),
        ("dedicated", public_dedicated(doc.dedicated)),
        ("pro", pro),
        ("categories", [cat_dict(c) for c in pub_all]),
        ("disabled", [OrderedDict([("name", g.name), ("note", g.note), ("domains", list(g.domains))])
                      for g in doc.disabled]),
        ("passthrough", OrderedDict([("note", doc.passthrough.note),
                                     ("domains", sorted(set(doc.passthrough.domains)))])),
        ("counts", OrderedDict([
            ("free_categories", len(pub_free)),
            ("free_services", sum(len(c.services) for c in pub_free)),
            ("free_domains", sum(c.count for c in pub_free)),
            ("pro_categories", len(pub_pro)),
            ("pro_services", sum(len(c.services) for c in pub_pro)),
            ("pro_domains", sum(c.count for c in pub_pro)),
        ])),
    ])
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


# ----------------------------------------------------------------- рендеринг


def substitute(text, values, where):
    """Подставляет {{имя}}. Про опечатку в имени сообщает с номером строки."""
    missing = []

    def repl(m):
        key = m.group(1)
        if key not in values:
            line = text.count("\n", 0, m.start()) + 1
            missing.append((line, key))
            return m.group(0)
        return values[key]

    out = PLACEHOLDER_RE.sub(repl, text)
    if missing:
        first = ", ".join("строка %d: {{%s}}" % (ln, k) for ln, k in missing[:5])
        raise ParseError("%s: в шаблоне есть подстановки, которых скрипт не готовит — %s. "
                         "Доступны: %s" % (where, first, ", ".join(sorted(values))))
    return out


def extract_domain(doc):
    """Домен DNS бесплатной версии: free.domain, иначе meta.domain, иначе хост meta.origin."""
    raw = (doc.free.domain or doc.meta.get("domain") or "").strip().lower()
    if not raw:
        origin = (doc.meta.get("origin") or "").strip()
        if "://" in origin:
            raw = (urlparse(origin).hostname or "").strip().lower()
        else:
            raw = origin.split("/")[0].split(":")[0].strip().lower()
    if not raw or not DOMAIN_RE.match(raw):
        raise ParseError("не удалось определить корректный DNS-домен из free.domain / meta.origin "
                         "(получено: %r); укажите free.domain в YAML или --domain" % raw)
    return raw


def site_domain(doc):
    origin = (doc.meta.get("origin") or "").strip()
    host = (urlparse(origin).hostname or "").strip().lower() if "://" in origin else origin.split("/")[0]
    return host


def check_domain(doc):
    """Служебный домен-маячок диагностики DNS: check.<site_domain>."""
    site = site_domain(doc)
    return "check.%s" % site if site else "check.%s" % extract_domain(doc)


def proxy_checks(doc, cluster):
    """Имена в зоне wildcard-сертификата. Пулы допускают подчёркивания, DNS-имена — нет."""
    return {pool: "check-%s-proxy.%s" % (pool.replace("_", "-"), site_domain(doc))
            for pool in cluster.pools}


def proxy_check_targets(doc, cluster):
    return "\n".join("        %-32s %s:443;" % (host, site_domain(doc))
                     for host in proxy_checks(doc, cluster).values())


def free_domains(doc):
    """Все имена, по которым доступен Free DNS: основное, затем legacy."""
    main = extract_domain(doc)
    out = [main]
    for d in doc.free.legacy_domains:
        if d not in out:
            out.append(d)
    return out


def cert_domains(doc):
    """Имена единого wildcard-сертификата (один lineage на всю инфраструктуру):
    сайт/кабинет, *.site (free., pro., www.), *.pro (DoT-токены <token>.pro.…)
    и устаревшие Free-домены вне зоны сайта (pereval.portbuddy.tech)."""
    site = site_domain(doc)
    pro_domain = doc.pro.domain or ("pro.%s" % site if site else "")
    out = []

    def add(name):
        if name and name not in out:
            out.append(name)

    add(site)
    if site:
        add("*.%s" % site)
    if pro_domain:
        add("*.%s" % pro_domain)
    for d in free_domains(doc):
        if site and (d == site or d.endswith("." + site)):
            continue  # покрыто *.site
        if pro_domain and d.endswith("." + pro_domain):
            continue
        add(d)
    return out


def resolve_template_path(templates_dir, tpl_name):
    """Находит шаблон по относительному пути в templates/ (с фолбэком на плоский каталог)."""
    candidate = templates_dir / tpl_name
    if candidate.is_file():
        return candidate
    flat = templates_dir / Path(tpl_name).name
    if flat.is_file():
        return flat
    matches = list(templates_dir.rglob(Path(tpl_name).name))
    if matches:
        return matches[0]
    return candidate


def build_values(doc, ip, source):
    """Все подстановки: скаляры из данных плюс собранные фрагменты (вариант Free)."""
    domain = extract_domain(doc)
    fdomains = free_domains(doc)
    dt = doc.meta.get("date") or date.today().isoformat()
    pools = doc.nodes.pools_dict()
    by_pool = doc.free_healthy_by_pool(ip)
    dpools = domain_pools(doc.categories)
    dpools.update({host: pool for pool, host in proxy_checks(doc, doc.nodes).items()})
    pro_domain = doc.pro.domain or "pro.%s" % site_domain(doc)
    values = {
        "name": doc.meta.get("name", ""),
        "ip": ip,
        "origin": doc.meta.get("origin", "").rstrip("/"),
        "site_domain": site_domain(doc),
        "check_domain": check_domain(doc),
        "proxy_check_targets": proxy_check_targets(doc, doc.nodes),
        "route_preview_allow": "allow %s;" % doc.pro.cp_ip if doc.pro.cp_ip else "",
        "domain": domain,
        "free_domain": domain,
        "free_domains": " ".join(fdomains),
        "free_server_names": " ".join(fdomains),
        "free_sni_targets": "\n".join("        %-32s 127.0.0.1:8443;" % d for d in fdomains),
        "certbot_domains": " ".join("-d '%s'" % d for d in cert_domains(doc)),
        "cert_domains": " ".join(cert_domains(doc)),
        "pro_domain": pro_domain,
        "pro_dns_ip": doc.pro.dns_ip or "",
        "cp_ip": doc.pro.cp_ip or "",
        "date": dt,
        "source": source,
        "total": str(doc.total),
        "category_count": str(len(doc.categories)),
        "service_count": str(sum(len(c.services) for c in doc.categories)),
        "sni_entries": map_entries(doc.categories, "$ssl_preread_server_name:443", exclude_value="127.0.0.1:9"),
        "host_entries": map_entries(doc.categories, "$host", exclude_value='""'),
        "workers_stream_body": poolrouting.render_stream_workers(
            pools, by_pool if doc.active_workers(ip) else {}, dpools, weights=doc.nodes.weights()),
        "workers_http_body": poolrouting.render_http_workers(
            pools, by_pool if doc.active_workers(ip) else {}, dpools, weights=doc.nodes.weights()),
        "service_map_json": service_map_json(doc),
        "cluster_nodes_json": cluster_nodes_json(doc, ip),
    }
    return values


def pro_values(doc, base):
    """Переопределения для шаблонов Pro: каталог Free + Pro + admin_services, узлы Pro."""
    cats = doc.all_pro_routing_categories()
    pro_workers_ips = [w.ip for w in doc.pro.workers]
    v = dict(base)
    v.update({
        "total": str(sum(c.count for c in cats)),
        "category_count": str(len(cats)),
        "service_count": str(sum(len(c.services) for c in cats)),
        "sni_entries": map_entries(cats, "$ssl_preread_server_name:443", exclude_value="127.0.0.1:9"),
        "host_entries": map_entries(cats, "$host", exclude_value='""'),
        "proxy_check_targets": proxy_check_targets(doc, doc.pro),
        "mirror_transport": "", "mirror_tls": "", "mirror_http": "",
        "pro_dns_route": "primary",
        "pro_worker_ips": " ".join(pro_workers_ips),
        "pro_worker_ips_nft": ", ".join(pro_workers_ips),
        "trusted_probe_ips_nft": ", ".join(ipx for ipx in [doc.pro.dns_ip, doc.pro.cp_ip, doc.nodes.primary] if ipx),
    })
    return v


def backup_files(doc, tpl_dir, values):
    backup = doc.pro.backup
    if not backup:
        return
    dns = dict(values, pro_domain=backup["domain"], pro_dns_ip=backup["dns_ip"], pro_dns_route="backup")
    yield "backup/pro-dns-nginx.conf", render(tpl_dir, "nginx/pro-dns-nginx.conf", dns)
    yield "backup/pro-policy-map.json", pro_policy_map_json(doc, backup)
    for worker in doc.pro.workers:
        mirror = backup["mirrors"][worker.name]
        pair = dict(values, mirror_ip=mirror, exit_ip=worker.ip, exit_name=worker.name)
        yield "backup/%s.conf" % mirror, render(tpl_dir, "nginx/pro-mirror.conf", pair)
        pair.update(
            mirror_transport=render(tpl_dir, "nginx/pro-mtls.conf", pair),
            mirror_http="        listen 127.0.0.1:11080 proxy_protocol; set_real_ip_from 127.0.0.1; real_ip_header proxy_protocol;",
            mirror_tls="        listen 127.0.0.1:11443 proxy_protocol; set_real_ip_from 127.0.0.1;",
        )
        yield "backup/%s.conf" % worker.ip, render(tpl_dir, "nginx/pro-worker-nginx.conf", pair)


def render(templates_dir, tpl_name, values):
    path = resolve_template_path(templates_dir, tpl_name)
    if not path.is_file():
        raise ParseError("шаблон не найден: %s" % path)
    return substitute(path.read_text(encoding="utf-8"), values, str(path))


def strict_pool_maps(doc, cluster, categories, prefix):
    """Карты allowlist для пулов со strict_allowlist: только домены их сервисов."""
    out = []
    for pname, pool in cluster.pools.items():
        if not pool.strict_allowlist:
            continue
        out.append(("%snginx-sni-allow.%s.map" % (prefix, pname),
                    "# allowlist только для пула «%s»\n\n" % pname
                    + map_entries_for_pool(categories, "$ssl_preread_server_name:443", pname,
                                           exclude_value="127.0.0.1:9")))
        out.append(("%snginx-host-allow.%s.map" % (prefix, pname),
                    "# allowlist только для пула «%s»\n\n" % pname
                    + map_entries_for_pool(categories, "$host", pname, exclude_value='""')))
    return out


# --------------------------------------------------------------------- CLI


def plural_errors(n):
    if n % 10 == 1 and n % 100 != 11:
        return "ошибка"
    if n % 10 in (2, 3, 4) and n % 100 not in (12, 13, 14):
        return "ошибки"
    return "ошибок"


def main(argv=None):
    p = argparse.ArgumentParser(
        description="Собирает конфиги dnsmasq/nginx и каталог сервисов из YAML и шаблонов.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="Примеры:\n"
               "  python3 src/generate.py services.yaml 153.80.200.170\n"
               "  python3 src/generate.py services.yaml 153.80.200.170 --check\n")
    p.add_argument("services", help="путь к YAML с категориями, сервисами и доменами")
    p.add_argument("ip", nargs="?", default=None,
                   help="IPv4-адрес основного узла Free (по умолчанию берётся из nodes.primary)")
    p.add_argument("-t", "--templates", default=None,
                   help="каталог с шаблонами (по умолчанию templates/ в корне проекта)")
    p.add_argument("-o", "--out-dir", default=None,
                   help="каталог для сгенерированных файлов (по умолчанию build/ в корне проекта)")
    p.add_argument("--services-json", default=None,
                   help="куда писать каталог для веб-приложения (по умолчанию web/src/generated/services.json)")
    p.add_argument("--no-services-json", action="store_true",
                   help="не записывать services.json")
    p.add_argument("--name", help="название сервиса (переопределяет meta.name)")
    p.add_argument("--origin", help="адрес сайта (переопределяет meta.origin)")
    p.add_argument("--domain", help="домен Free DNS (переопределяет free.domain)")
    p.add_argument("--date", help="дата обновления YYYY-MM-DD (переопределяет meta.date)")
    p.add_argument("--workers", default=None,
                   help="список IP воркеров Free через запятую (переопределяет nodes.workers; попадают во все пулы)")
    p.add_argument("--include-primary-in-dns", action="store_true",
                   help="включать основной IP в ответы Free DNS наравне с воркерами")
    p.add_argument("--check", action="store_true",
                   help="только проверить данные и шаблоны, ничего не записывать")
    p.add_argument("-q", "--quiet", action="store_true", help="не печатать предупреждения")
    a = p.parse_args(argv)

    src = Path(a.services)
    if not src.is_file():
        p.error("файл не найден: %s" % src)

    script_dir = Path(__file__).resolve().parent
    project_root = script_dir.parent if (script_dir.parent / "templates").is_dir() else script_dir
    tpl_dir = Path(a.templates) if a.templates else project_root / "templates"
    if not tpl_dir.is_dir():
        p.error("каталог шаблонов не найден: %s" % tpl_dir)

    try:
        doc = parse(src)
        if a.workers is not None:
            doc.nodes.workers = parse_workers_arg(a.workers, list(doc.nodes.pools))
    except ParseError as exc:
        print("ошибка разбора: %s" % exc, file=sys.stderr)
        return 2

    if a.include_primary_in_dns:
        doc.nodes.include_primary_in_dns = True

    raw_ip = a.ip or doc.nodes.primary
    if not raw_ip:
        p.error("не указан IP-адрес сервера (передайте позиционным аргументом ip или укажите nodes.primary в YAML)")
    try:
        ip = str(ipaddress.IPv4Address(raw_ip))
    except ipaddress.AddressValueError as exc:
        p.error("«%s» не похож на IPv4-адрес: %s" % (raw_ip, exc))

    for key, val in (("name", a.name), ("origin", a.origin), ("date", a.date)):
        if val:
            doc.meta[key] = val
    if a.domain:
        doc.free.domain = a.domain.strip().lower()

    errors, warnings = validate(doc, primary_ip=ip)
    if warnings and not a.quiet:
        for m in warnings:
            print("предупреждение: %s" % m, file=sys.stderr)
    if errors:
        for m in errors:
            print("ошибка: %s" % m, file=sys.stderr)
        n = len(errors)
        print("\n%d %s — файлы не записаны" % (n, plural_errors(n)), file=sys.stderr)
        return 1

    try:
        values = build_values(doc, ip, src.name)
        rendered = [(out_name, render(tpl_dir, tpl_name, values)) for tpl_name, out_name, _ in TEMPLATES]
        rendered.append(("service-map.json", values["service_map_json"]))
        rendered.append(("cluster-nodes.json", values["cluster_nodes_json"]))
        rendered.append(("free-policy-map.json", free_policy_map_json(doc, ip)))
        rendered.extend(strict_pool_maps(doc, doc.nodes, doc.categories, ""))
        if doc.pro.enabled:
            pv = pro_values(doc, values)
            pro_routing_cats = doc.all_pro_routing_categories()
            rendered.extend((out_name, render(tpl_dir, tpl_name, pv)) for tpl_name, out_name, _ in PRO_TEMPLATES)
            rendered.append(("pro-policy-map.json", pro_policy_map_json(doc)))
            rendered.append(("pro-nodes.json", pro_nodes_json(doc)))
            rendered.extend(backup_files(doc, tpl_dir, pv))
            rendered.append(("pro-service-map.json", service_map_json(doc, pro_routing_cats)))
            rendered.extend(strict_pool_maps(doc, doc.pro, pro_routing_cats, "pro-"))
        catalog = services_json(doc, ip)
    except ParseError as exc:
        print("ошибка шаблона: %s" % exc, file=sys.stderr)
        return 2

    pro_note = ""
    if doc.pro.enabled:
        pub_pro = doc.public_categories(doc.pro.categories)
        pro_note = "; Pro: %d категорий, %d сервисов, %d доменов" % (
            len(pub_pro), sum(len(c.services) for c in pub_pro),
            sum(c.count for c in pub_pro))
        adm_svcs = doc.admin_only_services()
        if adm_svcs:
            pro_note += " (+ %d admin-only сервисов, %d доменов)" % (
                len(adm_svcs), sum(len(s.domains) for s in adm_svcs))
    print("%s: Free: %d категорий, %s сервисов, %d доменов, %d отключено, %d passthrough%s" % (
        src, len(doc.categories), values["service_count"], doc.total,
        sum(len(g.domains) for g in doc.disabled), len(set(doc.passthrough.domains)), pro_note))
    print("шаблоны: %s" % tpl_dir)

    services_path = None
    if not a.no_services_json:
        services_path = Path(a.services_json) if a.services_json else project_root / SERVICES_JSON_DEFAULT

    if a.check:
        print("проверка пройдена")
        return 0

    out = Path(a.out_dir) if a.out_dir else project_root / "build"
    out.mkdir(parents=True, exist_ok=True)
    for fname, body in rendered:
        target = out / fname
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body, encoding="utf-8")
        print(("  записан %s (%s байт)" % (target, "{:,}".format(len(body)).replace(",", " "))))
    if services_path is not None:
        services_path.parent.mkdir(parents=True, exist_ok=True)
        if not a.services_json:
            services_path.with_name("disable-ssh-password.sh").write_bytes(Path(__file__).with_name("disable-ssh-password.sh").read_bytes())
            # Server-side inventory includes staged mirrors, unlike the public catalog.
            services_path.with_name("pro-backup.json").write_text(
                json.dumps({"backup": doc.pro.backup if doc.pro else None}), encoding="utf-8")
            internal = {loc["id"]: loc["dc_id"] for loc in (doc.dedicated or {}).get("locations", []) if loc["enabled"]}
            services_path.with_name("dedicated-locations.json").write_text(json.dumps(internal), encoding="utf-8")
        if not services_path.is_file() or services_path.read_text(encoding="utf-8") != catalog:
            services_path.write_text(catalog, encoding="utf-8")
            print("  записан %s" % services_path)
        else:
            print("  без изменений %s" % services_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
