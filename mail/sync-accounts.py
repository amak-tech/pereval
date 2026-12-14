"""Read the two passwords from stdin and reconcile Docker Mailserver maps."""

import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile


def update_map(path, separator, entries):
    lines = path.read_text().splitlines() if path.exists() else []
    retained = [
        line for line in lines
        if not line.strip() or line.split(separator, 1)[0].strip().lower() not in entries
    ]
    if separator is None:
        managed = [f"{address} {value}" for address, value in entries.items()]
    else:
        managed = [f"{address}{separator}{value}" for address, value in entries.items()]
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write("\n".join(retained + managed) + "\n")
            output.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def main():
    passwords = json.load(sys.stdin)
    addresses = ("admin@pereval.top", "support@pereval.top")
    hashes = {}
    for address in addresses:
        password = passwords.get(address)
        if not password or any(character in password for character in "\r\n\0"):
            sys.exit(f"Missing or invalid single-line password for {address}")
        result = subprocess.run(
            ["openssl", "passwd", "-6", "-stdin"],
            input=password + "\n",
            text=True,
            stdout=subprocess.PIPE,
            check=True,
        )
        hashes[address] = "{SHA512-CRYPT}" + result.stdout.strip()

    private_key = passwords.get("dkim", "")
    subprocess.run(
        ["openssl", "rsa", "-check", "-noout"],
        input=private_key,
        text=True,
        stdout=subprocess.DEVNULL,
        check=True,
    )

    os.umask(0o077)
    config = Path("config")
    config.mkdir(exist_ok=True)
    opendkim = config / "opendkim"
    shutil.copytree("opendkim", opendkim, dirs_exist_ok=True)
    key_dir = opendkim / "keys" / "pereval.top"
    key_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=key_dir, delete=False) as output:
        key_path = Path(output.name)
        try:
            output.write(private_key.rstrip() + "\n")
            output.close()
            key_path.replace(key_dir / "mail.private")
        finally:
            key_path.unlink(missing_ok=True)
    update_map(config / "postfix-accounts.cf", "|", hashes)
    update_map(config / "postfix-virtual.cf", None, {
        "abuse@pereval.top": "support@pereval.top",
    })


if __name__ == "__main__":
    main()
