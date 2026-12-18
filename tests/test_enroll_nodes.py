import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
import enroll_nodes  # noqa: E402


class EnrollmentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = {"NODE_DEPLOY_SECRET": "0123456789abcdef" * 4}
        (self.root / "cluster-nodes.json").write_text(json.dumps({"primary": "192.0.2.1"}))
        (self.root / "pro-nodes.json").write_text(json.dumps({
            "dns_ip": "192.0.2.2",
            "workers": [{"name": "new-1", "ip": "192.0.2.3", "secret_env": "NEW_1_SECRET"},
                        {"name": "new-2", "ip": "192.0.2.4", "secret_env": "NEW_2_SECRET"}],
        }))

    def test_repeatable_distinct_keys_and_only_hashes_in_manifest(self):
        first = enroll_nodes.prepare(self.root, self.root / "first", True, self.env)
        second = enroll_nodes.prepare(self.root, self.root / "second", True, self.env)
        self.assertEqual(first, second)
        self.assertEqual(len({n["secretHash"] for n in first}), 4)
        for path in (self.root / "first").iterdir():
            token = path.read_text()
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertNotEqual(token, self.env["NODE_DEPLOY_SECRET"])
            self.assertNotIn(token, json.dumps(first))
            digest = hashlib.sha256(("pereval-secret:" + token).encode()).hexdigest()
            self.assertIn(digest, [n["secretHash"] for n in first])

    def test_existing_secrets_and_free_only(self):
        env = {"LEGACY_FREE_PRIMARY_SECRET": "primary", "LEGACY_PRO_DNS_SECRET": "dns",
               "LEGACY_WORKER_NEW_1_SECRET": "existing"}
        self.assertEqual(enroll_nodes.prepare(self.root, self.root / "free", False, env), [])
        with self.assertRaisesRegex(ValueError, "NODE_DEPLOY_SECRET"):
            enroll_nodes.prepare(self.root, self.root / "missing", True, env)
        directory = self.root / "mixed"
        manifest = enroll_nodes.prepare(self.root, directory, True, {**env, **self.env})
        self.assertEqual([n["name"] for n in manifest], ["new-2"])
        self.assertEqual((directory / "pro-worker-192.0.2.3").read_text(), "existing")

    def test_stage_reuse_separates_roles_and_fails_closed(self):
        directory = self.root / "keys"
        enroll_nodes.prepare(self.root, directory, True, self.env)
        stage = self.root / "stage"
        stage.mkdir()
        script = (ROOT / "deploy.sh").read_text()
        functions = script[script.index("resolve_pro_worker_secret_var()"):script.index("prepare_local_stage()")]
        prefix = 'set -eu\ndie() { exit 1; }\nwarn() { :; }\n' + functions
        env = dict(os.environ, NODE_SECRETS_DIR=str(directory), LOCAL_STAGE=str(stage),
                   CP_ORIGIN="https://example.org", PRO_DNS_IP="192.0.2.2", PRO_CP_IP="192.0.2.5",
                   PRO_DOMAIN="pro.example.org", CLUSTER_PRIMARY="192.0.2.1")
        for role, ip in [("primary", "192.0.2.1"), ("pro-dns", "192.0.2.2"),
                         ("pro-worker", "192.0.2.3"), ("pro-worker", "192.0.2.4"), ("worker", "192.0.2.6")]:
            subprocess.run(["bash", "-c", prefix + f'stage_node_env {role} {ip} ""'], check=True, env=env)
            if role == "worker":
                self.assertEqual(list(stage.iterdir()), [])
                continue
            self.assertEqual(list(stage.iterdir()), [stage / "node.env"])
            values = dict(line.split("=", 1) for line in (stage / "node.env").read_text().splitlines())
            self.assertEqual(values["NODE_SECRET"], (directory / f"{role}-{ip}").read_text())
        result = subprocess.run(["bash", "-c", prefix + 'stage_node_env pro-worker 192.0.2.99 ""'], env=env)
        self.assertNotEqual(result.returncode, 0)
