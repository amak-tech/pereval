#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Manage Pereval domains in /etc/hosts for macOS (Scenario B: root access with corporate WARP VPN).

Usage:
    sudo python3 src/update_hosts.py               # Install or update Pereval entries in /etc/hosts
    sudo python3 src/update_hosts.py --remove      # Remove Pereval entries from /etc/hosts
    python3 src/update_hosts.py --dry-run          # Print generated /etc/hosts block without writing
"""

import argparse
import os
import platform
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Optional

DEFAULT_IP = "153.80.200.170"
START_MARKER = "# >>> PEREVAL START"
END_MARKER = "# <<< PEREVAL END"

COMMON_SUBDOMAINS = (
    "www",
    "api",
    "auth",
    "cdn",
    "platform",
    "chat",
    "ab",
    "accounts",
    "app",
    "static",
    "assets",
)


def _is_excluded(host: str, excluded: set[str]) -> bool:
    h = host.strip().rstrip(".").lower()
    if not h or not excluded:
        return False
    labels = h.split(".")
    return any(".".join(labels[i:]) in excluded for i in range(len(labels) - 1))


def load_domains(services_path: Path, dnsmasq_path: Path) -> tuple[list[str], set[str]]:
    """Load domain list and excluded subdomains from services.yaml (with fallback if PyYAML is unavailable)."""
    if services_path.is_file():
        try:
            import yaml  # type: ignore

            data = yaml.safe_load(services_path.read_text(encoding="utf-8"))
            domains = [
                str(d).strip().lower()
                for cat in data.get("categories", [])
                for svc in cat.get("services", [])
                for d in svc.get("domains", [])
                if d
            ]
            excluded = {
                str(d).strip().lower()
                for cat in data.get("categories", [])
                for svc in cat.get("services", [])
                for d in (svc.get("exclude_domains") or [])
                if d
            }
            if domains:
                return domains, excluded
        except ImportError:
            pass

    if dnsmasq_path.is_file():
        domains = []
        excluded: set[str] = set()
        for line in dnsmasq_path.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            m = re.match(r"^address=/([^/]+)/", s)
            if m:
                domains.append(m.group(1).lower())
                continue
            mx = re.match(r"^server=/([^/]+)/#$", s)
            if mx:
                excluded.add(mx.group(1).lower())
        if domains:
            return domains, excluded

    if services_path.is_file():
        # Minimal YAML fallback parser for services.yaml categories -> services -> domains / exclude_domains
        domains = []
        excluded = set()
        in_categories = False
        list_mode = ""
        for raw_line in services_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.split("#", 1)[0].rstrip()
            if not line.strip():
                continue
            if not line.startswith(" "):
                in_categories = line.startswith("categories:")
                list_mode = ""
                continue
            if not in_categories:
                continue
            stripped = line.lstrip()
            if stripped.startswith("domains:"):
                rest = stripped[len("domains:"):].strip()
                if rest.startswith("[") and rest.endswith("]"):
                    for item in rest[1:-1].split(","):
                        val = item.strip().strip('"').strip("'").strip()
                        if val and ":" not in val:
                            domains.append(val.lower())
                    list_mode = ""
                else:
                    list_mode = "domains"
                continue
            if stripped.startswith("exclude_domains:"):
                rest = stripped[len("exclude_domains:"):].strip()
                if rest.startswith("[") and rest.endswith("]"):
                    for item in rest[1:-1].split(","):
                        val = item.strip().strip('"').strip("'").strip()
                        if val and ":" not in val:
                            excluded.add(val.lower())
                    list_mode = ""
                else:
                    list_mode = "exclude"
                continue
            if stripped.startswith("- ") and list_mode:
                val = stripped[2:].strip().strip('"').strip("'").strip()
                if val and ":" not in val:
                    if list_mode == "domains":
                        domains.append(val.lower())
                    else:
                        excluded.add(val.lower())
            elif not stripped.startswith("- "):
                list_mode = ""
        if domains:
            return domains, excluded

    sys.exit(f"Error: Could not load domains from {services_path} or {dnsmasq_path}")


def build_hosts_block(domains: list[str], ip: str, excluded: Optional[set[str]] = None) -> str:
    excl = excluded or set()
    seen: set[str] = set()
    ordered_hosts: list[str] = []

    def add_host(h: str) -> None:
        if h not in seen and not _is_excluded(h, excl):
            seen.add(h)
            ordered_hosts.append(h)

    for d in domains:
        add_host(d)
        # Expand common subdomains for apex domains (e.g. claude.ai -> www.claude.ai, api.claude.ai, ...)
        if d.count(".") == 1:
            for sub in COMMON_SUBDOMAINS:
                add_host(f"{sub}.{d}")

    lines = [START_MARKER]
    # Group up to 9 hostnames per line to keep /etc/hosts fast and compact
    chunk_size = 9
    for i in range(0, len(ordered_hosts), chunk_size):
        chunk = ordered_hosts[i : i + chunk_size]
        lines.append(f"{ip}\t" + " ".join(chunk))
    lines.append(END_MARKER)
    return "\n".join(lines)


def remove_existing_block(content: str) -> str:
    pattern = re.compile(
        r"\n?" + re.escape(START_MARKER) + r".*?" + re.escape(END_MARKER) + r"\n?",
        re.DOTALL,
    )
    cleaned = pattern.sub("\n", content)
    return cleaned.rstrip("\n") + "\n"


def _atomic_write_text(path: Path, content: str) -> None:
    mode = None
    try:
        mode = path.stat().st_mode & 0o777
    except OSError:
        pass
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, str(path))
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def flush_dns_cache() -> None:
    if platform.system() != "Darwin":
        return
    subprocess.run(["dscacheutil", "-flushcache"], check=False, timeout=10)
    subprocess.run(["killall", "-HUP", "mDNSResponder"], check=False, timeout=10)


def main() -> None:
    script_dir = Path(__file__).resolve().parent
    project_root = (
        script_dir.parent
        if (script_dir.parent / "services.yaml").is_file() or (script_dir.parent / "build").is_dir()
        else script_dir
    )
    default_dnsmasq = (
        project_root / "build" / "dnsmasq-geoblock.conf"
        if (project_root / "build" / "dnsmasq-geoblock.conf").is_file()
        else project_root / "dnsmasq-geoblock.conf"
    )
    parser = argparse.ArgumentParser(
        description="Install or remove Pereval domain mappings in /etc/hosts."
    )
    parser.add_argument(
        "--ip",
        default=DEFAULT_IP,
        help=f"Pereval server IP address (default: {DEFAULT_IP})",
    )
    parser.add_argument(
        "--services",
        type=Path,
        default=project_root / "services.yaml",
        help="Path to services.yaml",
    )
    parser.add_argument(
        "--hosts-file",
        type=Path,
        default=Path("/etc/hosts"),
        help="Path to hosts file (default: /etc/hosts)",
    )
    parser.add_argument(
        "--remove",
        action="store_true",
        help="Remove Pereval block from /etc/hosts",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the generated /etc/hosts block without modifying files",
    )
    args = parser.parse_args()

    if args.dry_run:
        domains, excluded = load_domains(args.services, default_dnsmasq)
        print(build_hosts_block(domains, args.ip, excluded))
        return

    if os.geteuid() != 0 and args.hosts_file == Path("/etc/hosts"):
        sys.exit("Error: Root privileges required. Run with: sudo python3 src/update_hosts.py")

    if not args.hosts_file.exists():
        sys.exit(f"Error: Hosts file not found: {args.hosts_file}")

    original = args.hosts_file.read_text(encoding="utf-8")
    cleaned = remove_existing_block(original)

    if args.remove:
        if cleaned == original:
            print(f"No Pereval entries found in {args.hosts_file}.")
            return
        _atomic_write_text(args.hosts_file, cleaned)
        flush_dns_cache()
        print(f"Removed Pereval entries from {args.hosts_file} and flushed macOS DNS cache.")
        return

    domains, excluded = load_domains(args.services, default_dnsmasq)
    block = build_hosts_block(domains, args.ip, excluded)
    updated = cleaned + "\n" + block + "\n"
    _atomic_write_text(args.hosts_file, updated)
    flush_dns_cache()
    print(
        f"Updated {args.hosts_file} with {len(domains)} base domains (-> {args.ip}) "
        "and flushed macOS DNS cache."
    )


if __name__ == "__main__":
    main()
