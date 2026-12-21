"""Prepare per-node Bearer tokens on the deploy runner, emit only CP registration hashes."""
import argparse
import hashlib
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import sys


def targets(build, pro):
    free = json.loads((build / "cluster-nodes.json").read_text(encoding="utf-8"))
    yield "primary", "free_primary", "primary", free["primary"], "FREE_PRIMARY_SECRET"
    if pro:
        cluster = json.loads((build / "pro-nodes.json").read_text(encoding="utf-8"))
        yield "pro-dns", "pro_dns", "pro-dns", cluster["dns_ip"], "PRO_DNS_SECRET"
        for worker in cluster["workers"]:
            yield "pro-worker", "pro_worker", worker["name"], worker["ip"], "WORKER_" + worker["secret_env"]

        backup = cluster.get("backup")
        if backup:
            yield "pro-dns", "pro_dns", "pro-dns-ru", backup["dns_ip"], "PRO_DNS_RU_SECRET"
            for name, ip in backup["mirrors"].items():
                yield "pro-worker", "pro_worker", "mir-" + name, ip, "WORKER_MIR_" + name.upper().replace("-", "_") + "_SECRET"


def prepare(build, directory, pro, env):
    directory.mkdir(mode=0o700)
    enroll = []
    names = set()
    tokens = set()
    for role, kind, name, ip, variable in targets(build, pro):
        ipaddress.IPv4Address(ip)
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", name) or name in names:
            raise ValueError(f"Недопустимое или повторное имя ноды: {name}")
        names.add(name)
        # Secret references from the catalog cannot read arbitrary runner credentials.
        token = env.get("LEGACY_" + variable)
        if not token:
            master = env.get("NODE_DEPLOY_SECRET", "")
            if len(master) < 32:
                raise ValueError("Для автоматической регистрации нужен NODE_DEPLOY_SECRET")
            identity = f"pereval/node/v1/{kind}/{name}/{ip}".encode()
            token = hmac.new(master.encode(), identity, hashlib.sha256).hexdigest()
            digest = hashlib.sha256(("pereval-secret:" + token).encode()).hexdigest()
            enroll.append(dict(kind=kind, name=name, ip=ip, secretHash=digest))
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", token):
            raise ValueError(f"Некорректный секрет ноды {name}")
        if token in tokens:
            raise ValueError(f"Секрет ноды {name} совпадает с другой нодой")
        tokens.add(token)
        path = directory / f"{role}-{ip}"
        with path.open("x", encoding="ascii") as output:
            path.chmod(0o600)
            output.write(token)
    return enroll


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--pro", action="store_true")
    args = parser.parse_args()
    manifest = prepare(Path("build"), args.directory, args.pro, os.environ)
    if manifest:
        json.dump(manifest, sys.stdout)
