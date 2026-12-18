"""Dedicated: validate a bound snapshot and publish DNS/nginx as one generation."""
import asyncio
import http.client
import ipaddress
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from pro_node_agent import DOMAIN_RE

API = "/api/internal/v1/node/config"
SOFTWARE = "dedicated-6"
ROOT = Path("/var/lib/pereval-dedicated")
ACK = Path("/run/pereval-dedicated/dns.json")


def validate_snapshot(data, instance, ip):
    if not instance or data.get("instance") != instance or data.get("kind") != "dedicated":
        raise ValueError("wrong instance")
    if not ip or data["ip"] != ip or str(ipaddress.IPv4Address(ip)) != ip:
        raise ValueError("wrong IP")
    if not re.fullmatch("[0-9a-f]{64}", data["version"]) or data["mode"] not in ("proxy", "plain"):
        raise ValueError("invalid revision or mode")
    for key in ("allowed", "excluded", "ips"):
        if not isinstance(data[key], list):
            raise ValueError("invalid list")
    for name in data["allowed"] + data["excluded"] + ([data["domain"]] if data.get("domain") else []):
        if len(name) > 253 or not DOMAIN_RE.fullmatch(name):
            raise ValueError("invalid domain")
    for address in data["ips"]:
        if str(ipaddress.ip_address(address)) != address:
            raise ValueError("invalid binding")
    for profile in data.get("profiles", []):
        if not re.fullmatch("[a-zA-Z0-9_-]{1,64}", profile["id"]):
            raise ValueError("invalid profile")
        for digest in (profile["token_hash"], profile.get("previous_hash") or profile["token_hash"]):
            if not re.fullmatch("[a-f0-9]{64}", digest):
                raise ValueError("invalid profile digest")
        if profile.get("previous_hash") and not str(profile.get("previous_until")).isdigit():
            raise ValueError("invalid token expiry")
    qps = data["limits"]["qps_limit"]
    if type(qps) is not int or qps < 1:
        raise ValueError("invalid qps")


DOH = """
    server {
        listen 127.0.0.1:18443 ssl proxy_protocol;
        set_real_ip_from 127.0.0.1;
        real_ip_header proxy_protocol;
        server_name {{host}};
        ssl_certificate {{dir}}/fullchain.pem;
        ssl_certificate_key {{dir}}/privkey.pem;
        location ~ "^/dns/(?<tok>[a-z2-7]{20})$" {
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Pereval-Token $tok;
            rewrite ^ /dns-query break;
            proxy_pass http://127.0.0.1:8057;
        }
        location / { return 404; }
    }
"""


def render(data, template, directory=None):
    host = data.get("domain") if data.get("cert_sha") else None
    doh = DOH.replace("{{host}}", host).replace("{{dir}}", str(directory)) if host else ""
    target = host + " 127.0.0.1:18443;" if host else ""
    # A probe never chooses an upstream or joins the subscriber ACL. Pin the
    # single diagnostic SNI to the configured control plane, even on retries.
    probe = ""
    if data.get("proxy_probe") is True and data["mode"] == "proxy":
        cp = urlsplit(os.environ["CP_ORIGIN"]).hostname
        if not cp or not DOMAIN_RE.fullmatch(cp):
            raise ValueError("invalid probe origin")
        probe = "check-dedicated-proxy.%s %s:443;" % (cp, cp)
    template = template.replace("{{probe_target}}", probe)
    games = """
    map $client_allowed $game_target { default 127.0.0.1:9; 1 127.0.0.1:19339; }
    server { listen {{ip}}:9339; proxy_pass $game_target; }
    """ if data["limits"].get("supercell") else ""
    template = template.replace("{{games}}", games)
    template = template.replace("{{doh}}", doh).replace("{{dns_target}}", target)
    deny = set(data["excluded"])
    domains = {name: 0 for name in deny}
    for name in data["allowed"]:
        labels = name.split(".")
        if not any(".".join(labels[i:]) in deny for i in range(len(labels) - 1)):
            domains[name] = 1
    clients = data["ips"] if data["mode"] == "proxy" else []
    return (template.replace("{{clients}}", "\n".join("%s 1;" % ip for ip in sorted(set(clients))))
            .replace("{{domains}}", "\n".join(".%s %d;" % item for item in sorted(domains.items())))
            .replace("{{ip}}", data["ip"]).replace("{{version}}", data["version"]))


def command(*args):
    subprocess.run(args, check=True, timeout=15)


def activate(version, restart_dns=False):
    ACK.unlink(missing_ok=True)
    for unit in ("pereval-dedicated-nginx", "pereval-dedicated-dns"):
        action = "restart" if restart_dns and unit == "pereval-dedicated-dns" else "reload-or-restart"
        command("systemctl", action, unit)
    for _ in range(50):
        conn = http.client.HTTPConnection("127.0.0.1", 18058, timeout=1)
        try:
            if json.loads(ACK.read_text())["version"] == version:
                conn.request("GET", "/version")
                if conn.getresponse().read(128).decode() == version:
                    return
        except (OSError, ValueError, http.client.HTTPException):
            pass
        finally:
            conn.close()
        time.sleep(.1)
    raise RuntimeError("generation not acknowledged")


def switch(root, generation, name="current"):
    pending = root / "pending"
    pending.unlink(missing_ok=True)
    pending.symlink_to(generation.name)
    pending.replace(root / name)


def stage_certificate(stage, previous, data):
    import cert_sync
    digest = data["cert_sha"]
    host = data["domain"]
    if not host or not re.fullmatch("[0-9a-f]{64}", digest):
        raise ValueError("invalid certificate binding")
    if previous and cert_sync.current_sha(previous) == digest:
        chain = (previous / "fullchain.pem").read_bytes()
        key = (previous / "privkey.pem").read_bytes()
    else:
        status, payload = cert_sync.fetch(os.environ["CP_ORIGIN"], os.environ["NODE_SECRET"], None, 15)
        if status != 200:
            raise ValueError("certificate unavailable")
        chain, key = payload["fullchain"].encode(), payload["privkey"].encode()
    if cert_sync.sha256_hex(chain) != digest:
        raise ValueError("certificate changed")
    cert_sync.validate_pair(chain, key, expect=[host, "profile." + host])
    cert_sync.install_pair(stage, chain, key, "pereval-dns", 0o640)


def install(root, data, template, apply=activate):
    root = root.resolve()
    current = root / "current"
    committed = root / "committed"
    previous = committed.resolve() if committed.is_symlink() else None
    if previous and previous.parent != root:
        raise ValueError("invalid saved configuration")
    if previous:
        try:
            old = json.loads((previous / "snapshot.json").read_text())
            validate_snapshot(old, data["instance"], data["ip"])
        except (ValueError, TypeError, OSError, KeyError):
            committed.unlink()
            previous = None
    stage = Path(tempfile.mkdtemp(dir=root))
    try:
        stage.chmod(0o750)
        os.chown(stage, -1, root.stat().st_gid)
        if apply is activate and data["limits"].get("supercell"):
            command("systemctl", "start", "pereval-dedicated-games")
        config = stage / "nginx.conf"
        if data.get("cert_sha"):
            stage_certificate(stage, previous, data)
        config.write_text(render(data, template, stage))
        snapshot = stage / "snapshot.json"
        snapshot.write_text(json.dumps(data))
        # The sync process runs as root with UMask=0027; DNS runs as pereval-dns.
        os.chown(snapshot, -1, root.stat().st_gid)
        snapshot.chmod(0o640)
        command("nginx", "-t", "-c", str(config))
        switch(root, stage)
        try:
            if apply is activate and data.get("cert_sha") and not (previous and (previous / "privkey.pem").exists()):
                # SIGHUP before the DNS event loop starts can terminate the process.
                activate(data["version"], restart_dns=True)
            else:
                apply(data["version"])
            switch(root, stage, "committed")
        except Exception:
            if previous:
                switch(root, previous)
                apply(json.loads((previous / "snapshot.json").read_text())["version"])
            else:
                current.unlink()
                command("systemctl", "stop", "pereval-dedicated-nginx", "pereval-dedicated-dns")
            raise
    finally:
        if current.resolve() != stage:
            shutil.rmtree(stage)
    if previous and previous.parent == root:
        shutil.rmtree(previous)


def active_ips(data, ack, now):
    if data["mode"] != "proxy" or ack.get("version") != data["version"]:
        return []
    hashes = {p["token_hash"] for p in data.get("profiles", [])}
    hashes.update(p["previous_hash"] for p in data.get("profiles", [])
                  if p.get("previous_hash") and int(p["previous_until"]) > now)
    return sorted({str(ipaddress.ip_address(ip)) for digest, ip, seen in ack.get("clients", [])[:128]
                   if digest in hashes and now - 7200 < seen <= now and ip not in data["ips"]})


async def update_clients(lock, template):
    previous = None
    while True:
        await asyncio.sleep(.2)
        if not (ROOT / "committed").is_dir():
            continue
        try:
            async with lock:
                path = ROOT / "current"
                data = json.loads((path / "snapshot.json").read_text())
                ack = json.loads(ACK.read_text())
                ips = active_ips(data, ack, time.time())
                state = {"version": data["version"], "ips": ips}
                if state == previous and ACK.with_name("clients.json").exists():
                    continue
                config = path / "nginx.conf"
                rendered = render(dict(data, ips=data["ips"] + ips), template, path.resolve())
                if config.read_text() != rendered:
                    candidate = path / "clients.conf"
                    candidate.write_text(rendered)
                    await asyncio.to_thread(command, "nginx", "-t", "-c", str(candidate))
                    candidate.replace(config)
                    await asyncio.to_thread(command, "systemctl", "reload", "pereval-dedicated-nginx")
                    await asyncio.sleep(.1)
                # The DNS service owns its runtime directory. Never follow a link on write.
                with tempfile.NamedTemporaryFile(dir=ACK.parent, mode="w", delete=False) as tmp:
                    json.dump(state, tmp)
                    os.fchmod(tmp.fileno(), 0o644)
                os.replace(tmp.name, ACK.with_name("clients.json"))
                previous = state
        except Exception as exc:
            print("Dedicated ACL:", type(exc).__name__, flush=True)
            await asyncio.sleep(1)


async def run():
    from pro_dns import ControlPlane
    instance, ip = os.environ["DEDICATED_INSTANCE"], os.environ["PRO_DNS_IP"]
    origin = os.environ["CP_ORIGIN"]
    if not origin.startswith("https://"):
        raise ValueError("HTTPS required")
    cp = ControlPlane(origin, os.environ["NODE_SECRET"])
    template = Path(__file__).with_name("dedicated-nginx.conf").read_text()
    known = ""
    saved = ROOT / "committed"
    if saved.is_dir() and saved.resolve().parent == ROOT.resolve():
        try:
            cached = json.loads((saved / "snapshot.json").read_text())
            validate_snapshot(cached, instance, ip)
            switch(ROOT, saved.resolve())
            await asyncio.to_thread(activate, cached["version"])
            # Still request a fresh snapshot after startup to pick up software changes.
        except Exception as exc:
            print("Dedicated cache unavailable:", type(exc).__name__, flush=True)
    lock = asyncio.Lock()
    acl_task = asyncio.create_task(update_clients(lock, template))
    last_report = 0
    while True:
        try:
            if acl_task.done():
                await acl_task
            status, data = await cp.get_json(API + "?wait=25&version=" + known, timeout=40)
            if status == 304 and known:
                if time.monotonic() - last_report < 60:
                    continue
                for unit in ("pereval-dedicated-nginx", "pereval-dedicated-dns"):
                    command("systemctl", "is-active", "--quiet", unit)
            elif status == 200:
                validate_snapshot(data, instance, ip)
                try:
                    async with lock:
                        await asyncio.to_thread(install, ROOT, data, template)
                except Exception:
                    await cp.post_json(API, dict(instance=instance, version=data["version"],
                                                 software=SOFTWARE, state="failed"))
                    raise
                known = data["version"]
            else:
                if status in (401, 403):
                    (ROOT / "committed").unlink(missing_ok=True)
                    command("systemctl", "stop", "pereval-dedicated-nginx", "pereval-dedicated-dns")
                raise RuntimeError("configuration unavailable")
            ack = json.loads(ACK.read_text())
            if ack.get("version") != known:
                raise RuntimeError("DNS configuration changed")
            report = dict(instance=instance, version=known, seen=ack.get("seen", {}),
                          software=SOFTWARE, state="applied")
            if ack.get("cert_sha"):
                report["cert_sha"] = ack["cert_sha"]
            status, _ = await cp.post_json(API, report)
            if status != 200:
                raise RuntimeError("report rejected")
            last_report = time.monotonic()
        except Exception as exc:
            print("Dedicated sync failed:", type(exc).__name__, flush=True)
            known = ""
            await asyncio.sleep(5)


if __name__ == "__main__":
    asyncio.run(run())
