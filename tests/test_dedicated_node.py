import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "tests"))
import dedicated_config as sync
import pro_dns
import dnscommon
import dnstestutil as tu


class DedicatedNode(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.template = (ROOT / "templates/nginx/dedicated-nginx.conf").read_text()
        self.data = dict(kind="dedicated", instance="one", ip="192.0.2.1", mode="proxy",
                         version="a"*64, ips=["192.0.2.2"], limits={"qps_limit": 150},
                         allowed=["example.org"], excluded=["direct.example.org"])
        self.file = self.root / "snapshot.json"
        self.file.write_text(json.dumps(self.data))

    @patch.dict(os.environ, CP_ORIGIN="https://pereval.test")
    def test_proxy_probe_is_pinned_and_does_not_authorize_clients(self):
        target = "check-dedicated-proxy.pereval.test pereval.test:443;"
        active = dict(self.data, proxy_probe=True)
        config = sync.render(active, self.template)
        self.assertIn(target, config)
        self.assertIn("default $client_target;", config)
        self.assertIn("default 127.0.0.1:9;", config)
        self.assertIn('"1:1" $ssl_preread_server_name:443;', config)
        self.assertEqual(config.count("192.0.2.2 1;"), 2)
        self.assertIn("if ($client_allowed = 0) { return 403; }", config)
        for data in (self.data, dict(active, mode="plain"), dict(active, proxy_probe=False)):
            self.assertNotIn(target, sync.render(data, self.template))

    @patch.dict(os.environ, CP_ORIGIN="https://cp.example.org")
    def test_watch_route_is_independent_of_manual_check_and_client_acl(self):
        target = "check-dedicated-watch-proxy.cp.example.org unix:%s;" % sync.WATCH_SOCKET
        for enabled in (False, True):
            config = sync.render(dict(self.data, proxy_probe=enabled), self.template)
            self.assertIn(target, config)
            self.assertIn("default $client_target;", config)
            self.assertEqual(config.count("192.0.2.2 1;"), 2)
            self.assertEqual("check-dedicated-proxy.cp.example.org cp.example.org:443;" in config, enabled)
        self.assertNotIn(target, sync.render(dict(self.data, mode="plain"), self.template))

    def test_watch_socket_forwards_only_to_cp_and_closes_without_poll(self):
        async def run():
            async def echo(reader, writer):
                writer.write(await reader.read(1024))
                await writer.drain()
                await reader.read()
                writer.close()

            server = await asyncio.start_server(echo, "127.0.0.1", 0)
            port = server.sockets[0].getsockname()[1]
            connect = asyncio.open_connection

            async def upstream(host, target_port, family):
                self.assertEqual((host, target_port), ("cp.example.org", 443))
                return await connect("127.0.0.1", port, family=family)

            path = self.root / "watch.sock"
            gate = sync.WatchGate("https://cp.example.org")
            with patch.object(sync, "WATCH_SOCKET", path), patch.object(asyncio, "open_connection", upstream):
                async with server:
                    for timed in (False, True):
                        await gate.change(1 if timed else 60)
                        reader, writer = await asyncio.open_unix_connection(str(path))
                        writer.write(b"opaque TLS")
                        await writer.drain()
                        self.assertEqual(await asyncio.wait_for(reader.read(10), 1), b"opaque TLS")
                        if not timed:
                            await gate.change(0)
                        self.assertEqual(await asyncio.wait_for(reader.read(), 2), b"")
                        self.assertFalse(path.exists())
                        writer.close()
                        await writer.wait_closed()
        asyncio.run(run())

    def test_doh_negotiates_http2_only_on_the_tls_endpoint(self):
        data = dict(self.data, domain="demo.example.org", cert_sha="c"*64)
        config = sync.render(data, self.template, self.root)
        self.assertIn("demo.example.org 127.0.0.1:18443;", config)
        self.assertIn("listen 127.0.0.1:18443 ssl http2 proxy_protocol;", config)
        self.assertIn("listen 192.0.2.1:443;", config)
        self.assertNotIn("18443", sync.render(self.data, self.template))

    def test_initial_tls_activation_starts_dns_once(self):
        ack = self.root / "ack.json"
        def command(*args):
            if args[-1] == "pereval-dedicated-dns":
                ack.write_text(json.dumps({"version": self.data["version"]}))
        with patch.object(sync, "ACK", ack), patch.object(sync, "command", side_effect=command) as run, \
                patch.object(sync, "stage_certificate"), patch.object(sync.http.client, "HTTPConnection") as http:
            http.return_value.getresponse.return_value.read.return_value = self.data["version"].encode()
            sync.install(self.root, dict(self.data, domain="demo.example.org", cert_sha="c"*64), self.template)
            dns = [c.args for c in run.call_args_list if c.args[-1] == "pereval-dedicated-dns"]
            self.assertEqual(dns, [("systemctl", "restart", "pereval-dedicated-dns")])

    def test_mismatch(self):
        for edit in (dict(ip="192.0.2.3"), dict(instance="two"), dict(allowed=["bad;domain"])):
            with self.assertRaises(ValueError):
                sync.validate_snapshot(dict(self.data, **edit), "one", self.data["ip"])

    @patch.dict(os.environ, DEDICATED_INSTANCE="one")
    def test_decisions_and_reload(self):
        server = pro_dns.build_server(pro_dns.parse_args(["--tier", "dedicated", "--policy-map",
            str(self.file), "--listen-ip", self.data["ip"]]))
        self.assertIsNone(server.cp)
        self.assertIsNone(server.switches)
        user = server.identify_ip("192.0.2.2")
        def query(name, kind=1):
            return dnscommon.parse_question(tu.make_query(name, kind))
        q = query("api.example.org")
        self.assertEqual(server.decide(q,user), (pro_dns.D_SYNTH_A, self.data["ip"]))
        self.assertEqual(server.decide(query("example.org",28),user)[0], pro_dns.D_NODATA)
        self.assertEqual(server.decide(query("direct.example.org"),user)[0], pro_dns.D_FORWARD)
        self.file.write_text("{}")
        server.reload()
        self.assertEqual(server.decide(q,user)[0], pro_dns.D_SYNTH_A)
        self.file.write_text(json.dumps(dict(self.data, allowed=[])))
        server.reload()
        self.assertEqual(server.decide(q,user)[0], pro_dns.D_FORWARD)
        self.file.write_text(json.dumps(dict(self.data, ips=[])))
        server.reload()
        self.assertEqual(server.decide(q,user)[0], pro_dns.D_REFUSED)

    @patch.object(sync, "command")
    def test_publish_rollback_and_clear(self, _command):
        sync.install(self.root, self.data, self.template, lambda v: None)
        snapshot = self.root / "current/snapshot.json"
        self.assertEqual(snapshot.stat().st_gid, self.root.stat().st_gid)
        self.assertEqual(snapshot.stat().st_mode & 0o777, 0o640)
        current = self.root / "current/nginx.conf"
        self.assertIn(".direct.example.org 0;", current.read_text())
        changed = dict(self.data, allowed=[], excluded=[], version="b"*64)
        def fail(v):
            if v == changed["version"]:
                raise RuntimeError()
        with self.assertRaises(RuntimeError):
            sync.install(self.root, changed, self.template, fail)
        self.assertIn(".example.org 1;", current.read_text())
        sync.install(self.root, changed, self.template, lambda v: None)
        self.assertNotIn("example.org", current.read_text())

    @patch.dict(os.environ, DEDICATED_INSTANCE="one")
    def test_profile_rotation_and_revocation(self):
        import hashlib
        import time
        def digest(value):
            return hashlib.sha256(("pereval-secret:" + value).encode("ascii")).hexdigest()
        old, new = "a" * 20, "b" * 20
        profile = dict(id="one", token_hash=digest(new), previous_hash=digest(old),
                       previous_until=int(time.time())+90)
        self.data["profiles"] = [profile]
        self.file.write_text(json.dumps(self.data))
        server = pro_dns.build_server(pro_dns.parse_args(["--tier", "dedicated", "--policy-map",
            str(self.file), "--listen-ip", self.data["ip"]]))
        prior = server.identify_token(old, "192.0.2.2")
        active = server.identify_token(new, "192.0.2.2")
        q = dnscommon.parse_question(tu.make_query("example.org"))
        for ident in (prior, active):
            self.assertEqual(server.decide(q, ident)[0], pro_dns.D_SYNTH_A)
        profile["previous_until"] = 1
        self.file.write_text(json.dumps(self.data))
        server.reload()
        self.assertEqual(server.decide(q, prior)[0], pro_dns.D_REFUSED)
        self.assertEqual(server.decide(q, active)[0], pro_dns.D_SYNTH_A)
        self.data["profiles"] = []
        self.file.write_text(json.dumps(self.data))
        server.reload()
        self.assertEqual(server.decide(q, active)[0], pro_dns.D_REFUSED)
