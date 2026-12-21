#!/usr/bin/env python3
"""Issue a private CA per mirror pair. Only CSRs and public certificates cross SSH."""
import argparse
import ipaddress
import json
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import tempfile


def issue_pair(directory, requests):
    """Sign exactly two CSRs. Caller destroys the ephemeral signing key."""
    def openssl(*args, data=None):
        return subprocess.run(["openssl", *args], input=data, cwd=directory,
                              stdout=subprocess.PIPE, check=True).stdout

    openssl("req", "-new", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
            "-days", "91", "-subj", f"/CN=Pereval pair {secrets.token_hex(8)}", "-keyout", "ca.key", "-out", "ca.pem",
            "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    certs = {}
    for name, purpose, csr in requests:
        (directory / "extensions").write_text(
            "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n"
            f"extendedKeyUsage={purpose}\nsubjectAltName=DNS:{name}.internal\n", encoding="ascii")
        certs[name] = openssl("x509", "-req", "-CA", "ca.pem", "-CAkey", "ca.key",
                              "-CAcreateserial", "-days", "90", "-extfile", "extensions", data=csr)
    return (directory / "ca.pem").read_bytes(), certs


def provision(name, exit_ip, mirror_ip, user, key, port, renew=False):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,35}", name):
        raise ValueError("invalid worker name")

    def remote(ip, command, data=b""):
        return subprocess.run([
            "ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "IdentitiesOnly=yes",
            "-i", key, "-p", str(port), f"{user}@{ipaddress.IPv4Address(ip)}",
            ("" if user == "root" else "sudo -n ") + "sh -ec " + shlex.quote(
                "umask 077; mkdir -p /etc/pereval/mtls; cd /etc/pereval/mtls; " + command),
        ], input=data, stdout=subprocess.PIPE, check=True).stdout

    nodes = [(name, exit_ip, "serverAuth"), ("mir-" + name, mirror_ip, "clientAuth")]
    if renew:
        # Обновляем обе стороны пары одновременно. Не заменяем отсутствующую установку молча.
        checks = [remote(ip, "test -s ca.pem && test -s node.pem && test -s node.key || exit 1; "
                         "openssl x509 -in node.pem -checkend 1814400 -noout >/dev/null || echo due")
                  for _, ip, _ in nodes]
        if not any(checks):
            return
    requests = []
    for identity, ip, purpose in nodes:
        csr = remote(ip, "openssl req -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 "
                         f"-keyout node.next -subj /CN={identity}.internal")
        requests.append((identity, purpose, csr))
    with tempfile.TemporaryDirectory() as tmp:
        ca, certs = issue_pair(Path(tmp), requests)
    for identity, ip, _ in nodes:
        remote(ip, "cat > ca.new", ca)
        remote(ip, "cat > node.new; openssl verify -CAfile ca.new node.new; "
                   "test \"$(openssl pkey -in node.next -pubout)\" = \"$(openssl x509 -in node.new -pubkey -noout)\"",
               certs[identity])
    reload_nginx = "nginx -t && systemctl reload nginx"
    if renew:
        # На время перехода доверяем обоим CA, иначе смена первой стороны оборвёт новые подключения.
        for _, ip, _ in nodes:
            remote(ip, "cat ca.pem ca.new > ca.both; mv ca.both ca.pem; " + reload_nginx)
    for _, ip, _ in nodes:
        remote(ip, "mv node.next node.key; mv node.new node.pem" + ("; " + reload_nginx if renew else ""))
    for _, ip, _ in nodes:
        remote(ip, "mv ca.new ca.pem" + ("; " + reload_nginx if renew else ""))
    print(f"{name}: renewed" if renew else f"{name}: certificates installed, deploy both nodes to activate")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("key", type=Path)
    parser.add_argument("--user", default="root")
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument("--renew", action="store_true", help="rotate deployed pairs with at most 21 days left")
    parser.add_argument("--worker", help="limit to one exit name")
    args = parser.parse_args()
    cluster = json.loads(Path("build/pro-nodes.json").read_text())
    if not cluster.get("backup"):
        parser.error("configure pro.backup and regenerate the cluster first")
    mirrors = cluster["backup"]["mirrors"]
    if args.worker and args.worker not in mirrors:
        parser.error("unknown exit")
    for worker in cluster["workers"]:
        if not args.worker or args.worker == worker["name"]:
            provision(worker["name"], worker["ip"], mirrors[worker["name"]], args.user, args.key, args.port, args.renew)
