"""Build the Dedicated node bundle after generate.py."""
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def build(root=ROOT):
    out = root / "build"
    cache = out / "dedicated-dnsmasq.conf"
    cache.write_text((out / "cache-dnsmasq.conf").read_text() + "\nstop-dns-rebind\n")
    files = [root / "src" / (name + ".py") for name in (
        "supercell_proxy", "cert_sync", "pro_dns", "dnscommon", "poolrouting", "healthcheck", "pro_node_agent", "dedicated_config")]
    files += [root / "templates/nginx/dedicated-nginx.conf"]
    files += sorted((root / "templates/dedicated").glob("*.service"))
    files += [root / "templates/dedicated/install.sh", root / "templates/dedicated/upgrade.sh",
              root / "templates/dedicated/README.md"]
    target = out / "dedicated.tar.gz"
    with tarfile.open(target, "w:gz") as archive:
        for file in files:
            archive.add(file, arcname=file.name)
        archive.add(cache, arcname="cache-dnsmasq.conf")
    return target


if __name__ == "__main__":
    print(build())
