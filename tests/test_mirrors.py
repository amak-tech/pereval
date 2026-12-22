"""Optional nginx integration: MIRROR_NGINX_TEST=1 with Docker and OpenSSL 3."""
import asyncio
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
import generate
import mirror_cert
import enroll_nodes
import pro_dns
import pro_node_agent
from test_pro_dns import make_server, POLICY_MAP, TOK_PROXY, TOK_PLAIN, tu, dnscommon


def configured():
    doc = generate.parse(ROOT / "services.yaml")
    doc.pro.backup = dict(domain="ru.pro.example.org", dns_ip="192.0.2.1", publish=False,
                          mirrors={w.name: f"192.0.2.{i}" for i, w in enumerate(doc.pro.workers, 2)})
    return doc


class MirrorTests(unittest.TestCase):
    def test_validation_publication_and_enrollment(self):
        doc = configured()
        backup = doc.pro.backup
        self.assertFalse(generate.validate(doc)[0])
        public = lambda: json.loads(generate.services_json(doc, doc.nodes.primary))["pro"]
        self.assertNotIn("backup", public())
        tpl = ROOT / "templates"
        values = generate.pro_values(doc, generate.build_values(doc, doc.nodes.primary, "test"))
        self.assertIn('"route":"primary"', generate.render(tpl, "nginx/pro-dns-nginx.conf", values))
        files = dict(generate.backup_files(doc, tpl, values))
        self.assertIn('"route":"backup"', files["backup/pro-dns-nginx.conf"])
        policy = json.loads(files["backup/pro-policy-map.json"])
        self.assertEqual(policy["check_ip"], backup["dns_ip"])
        self.assertEqual(policy["mirrors"], {w.ip: backup["mirrors"][w.name] for w in doc.pro.workers})
        backup["publish"] = True
        self.assertEqual(public()["backup"], dict(domain=backup["domain"], dns_ip=backup["dns_ip"], mirrors=backup["mirrors"]))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "pro-nodes.json").write_text(generate.pro_nodes_json(doc))
            (root / "cluster-nodes.json").write_text(json.dumps({"primary": doc.nodes.primary}))
            nodes = enroll_nodes.prepare(root, root / "keys", True, {"NODE_DEPLOY_SECRET": "a" * 64})
            self.assertEqual(len(nodes), 3 + 2 * len(doc.pro.workers))
            self.assertTrue((root / "keys" / "pro-dns-192.0.2.1").exists())
        first = doc.pro.workers[0]
        backup["mirrors"][first.name] = first.ip
        self.assertTrue(generate.validate(doc)[0])
        del backup["mirrors"][first.name]
        self.assertTrue(generate.validate(doc)[0])

    def test_admin_inventory_before_publication_and_after_removal(self):
        doc = configured()
        with tempfile.TemporaryDirectory() as tmp:
            public = Path(tmp) / "generated" / "services.json"
            private = public.with_name("pro-backup.json")
            args = [str(ROOT / "services.yaml"), "--out-dir", str(Path(tmp) / "build")]
            with patch.object(generate, "SERVICES_JSON_DEFAULT", public), patch.object(
                generate, "parse", return_value=doc
            ), redirect_stdout(io.StringIO()):
                self.assertEqual(generate.main(args), 0)
                self.assertNotIn("backup", json.loads(public.read_text())["pro"])
                self.assertEqual(json.loads(private.read_text())["backup"], doc.pro.backup)
                doc.pro.backup = None
                self.assertEqual(generate.main(args), 0)
                self.assertIsNone(json.loads(private.read_text())["backup"])

    def test_exit_firewall(self):
        for render in (pro_node_agent.render_table_script, pro_node_agent.render_chain_rewrite_script):
            rules = render("192.0.2.1", "192.0.2.2")
            self.assertIn("tcp dport { 13080, 13443, 19339 } ip saddr 192.0.2.2 accept", rules)
            self.assertIn("tcp dport { 13080, 13443, 19339 } drop", rules)
            self.assertEqual(rules.count("192.0.2.2"), 1)

    def test_health_and_hrw(self):
        mirrors = {w["ip"]: f"192.0.2.{i}" for i, w in enumerate(POLICY_MAP["workers"], 2)}
        primary = make_server(tu.tmpdir())
        backup = make_server(tu.tmpdir(), policy_map=dict(POLICY_MAP, mirrors=mirrors))
        ident = backup.identify_token(TOK_PROXY, "198.51.100.10")
        q = dnscommon.parse_question(tu.make_query("claude.ai", 1))
        self.assertEqual(backup.decide(q, ident)[0], pro_dns.D_SERVFAIL)
        with patch("healthcheck.probe_tls_sni", new_callable=AsyncMock) as tls, \
                patch("healthcheck.probe_http_healthz", new_callable=AsyncMock) as http:
            tls.return_value = http.return_value = (True, 1, None)
            asyncio.run(backup.health_cycle())
            for probe in (tls, http):
                self.assertEqual({c.args[0] for c in probe.await_args_list}, set(mirrors.values()))
            report = backup.health_snapshot()
            self.assertEqual({w["exit_ip"]: w["ip"] for w in report["workers"]}, mirrors)
            self.assertTrue(all(w["healthy"] and w["last_error"] is None for w in report["workers"]))
            for i in range(50):
                key = str(i)
                self.assertEqual(backup.pick_worker(key, "ai"), mirrors[primary.pick_worker(key, "ai")])
            exit_ip = primary.decide(q, ident)[1]
            self.assertEqual(backup.decide(q, ident), (pro_dns.D_SYNTH_A, mirrors[exit_ip]))
            backup.health.update(exit_ip, "down", False, 0, "timeout", 1, fail_threshold=1)
            backup.recompute_routing()
            self.assertIn(backup.decide(q, ident)[1], set(mirrors.values()) - {mirrors[exit_ip]})
            tls.return_value = (False, 1, "timeout")
            for _ in range(2):
                asyncio.run(backup.health_cycle())
            self.assertEqual(backup.decide(q, ident)[0], pro_dns.D_SERVFAIL)
            plain = backup.identify_token(TOK_PLAIN, "198.51.100.11")
            self.assertEqual(backup.decide(q, plain)[0], pro_dns.D_FORWARD)

    def test_failover_and_recovery(self):
        async def run():
            workers = [dict(w, pools=["ai"] if i < 2 else ["default"], region=region)
                       for i, (w, region) in enumerate(zip(POLICY_MAP["workers"], ("eu", "us", "eu")))]
            mirrors = {w["ip"]: f"192.0.2.{i}" for i, w in enumerate(workers, 2)}
            eu, us, fallback = mirrors.values()
            pm = dict(POLICY_MAP, workers=workers, mirrors=mirrors, regions={"us": {"fail_threshold": 4}},
                      proxy_checks={"ai": "ai-probe.test"})
            srv = make_server(tu.tmpdir(), ["--answer-ttl", "30"], policy_map=pm)
            token = srv.identify_token(TOK_PROXY, "198.51.100.10")
            bound = srv.identify_ip("198.51.100.7")
            token.user["preferred_region"] = "eu"
            bound.user["preferred_region"] = "us"

            async def answer(ident=token, host="claude.ai"):
                packet = await srv.resolve(tu.make_query(host), ident, "udp" if ident is bound else "doh")
                if tu.parse_header(packet)["rcode"] == dnscommon.RCODE_SERVFAIL:
                    self.assertEqual(tu.a_answers(packet), [])
                    return None
                self.assertEqual(tu.parse_records(packet)[0][0][3], 30)
                return tu.a_answers(packet)[0]

            down = set()
            tls_only = set()

            async def probe(ip, port, *args, **kwargs):
                ok = ip not in down and not (port == 443 and ip in tls_only)
                return ok, 10, None if ok else "timeout"

            with patch("healthcheck.probe_tls_sni", probe), patch("healthcheck.probe_http_healthz", probe):
                await srv.health_cycle()
                self.assertEqual(await answer(), eu)
                self.assertEqual(await answer(bound), us)
                down.add(eu)
                await srv.health_cycle()
                self.assertEqual(await answer(), eu)  # один сбой не меняет маршрут
                await srv.health_cycle()
                self.assertEqual(await answer(), us)
                self.assertEqual(await answer(bound), us)
                self.assertEqual(await answer(host="ai-probe.test"), us)
                self.assertEqual(srv.health_snapshot()["pools"]["ai"], [us])
                tls_only.add(us)  # HTTP отвечает, TLS через выход перестал работать
                for _ in range(3):
                    await srv.health_cycle()
                    self.assertEqual(await answer(), us)
                await srv.health_cycle()
                self.assertEqual(await answer(), fallback)
                self.assertEqual(await answer(bound), fallback)
                self.assertEqual(srv.pick_worker("u-proxy", "ai", "eu", preview=True), fallback)
                down.add(fallback)
                for _ in range(2):
                    await srv.health_cycle()
                self.assertIsNone(await answer())
                self.assertFalse(srv.fail_open)
                self.assertIsNone(srv.pick_worker("u-proxy", "ai", "eu", preview=True))
                down.remove(eu)
                await srv.health_cycle()
                self.assertIsNone(await answer())
                await srv.health_cycle()
                self.assertEqual(await answer(), eu)
                self.assertEqual(await answer(bound), eu)

        asyncio.run(run())

    def test_pair_lost_during_acl_sync(self):
        async def run(all_down):
            mirrors = {w["ip"]: f"192.0.2.{i}" for i, w in enumerate(POLICY_MAP["workers"], 2)}
            srv = make_server(tu.tmpdir(), ["--acl-sync-grace", "0", "--fail-threshold", "1"],
                              policy_map=dict(POLICY_MAP, mirrors=mirrors))
            srv.cp = object()
            srv.tracker.attach_loop()
            ident = srv.identify_token(TOK_PROXY, "198.51.100.10")
            with patch("healthcheck.probe_tls_sni", new_callable=AsyncMock) as tls, \
                    patch("healthcheck.probe_http_healthz", new_callable=AsyncMock) as http:
                tls.return_value = http.return_value = (True, 1, None)
                await srv.health_cycle()
                initial = srv.pick_worker("u-proxy", "ai", preview=True)
                request = asyncio.create_task(srv.resolve(tu.make_query("claude.ai"), ident, "dot"))
                await asyncio.wait_for(srv.tracker.acl_event.wait(), 1)
                http.side_effect = lambda ip, *_: (False, 1, "down") if all_down or ip == initial else (True, 1, None)
                await srv.health_cycle()
                srv.tracker.mark_acl_flushed(srv.tracker.build_payload("pro-dns-ru", {}))
                packet = await request
                if all_down:
                    self.assertEqual(tu.parse_header(packet)["rcode"], dnscommon.RCODE_SERVFAIL)
                    self.assertEqual(srv.counters[pro_dns.D_SERVFAIL], 1)
                    self.assertEqual(srv.counters[pro_dns.D_SYNTH_A], 0)
                else:
                    self.assertNotIn(initial, tu.a_answers(packet))
                    self.assertEqual(tu.a_answers(packet), [srv.pick_worker("u-proxy", "ai", preview=True)])
                self.assertEqual(srv.counters["queries"], 1)

        for all_down in (False, True):
            with self.subTest(all_down=all_down):
                asyncio.run(run(all_down))

    @unittest.skipUnless(os.getenv("MIRROR_NGINX_TEST"), "optional isolated nginx smoke test")
    def test_nginx_pair(self):
        doc = configured()
        worker = doc.pro.workers[0]
        worker.ip = "127.0.0.1"
        doc.pro.backup["mirrors"][worker.name] = "127.0.0.2"
        tpl = ROOT / "templates"
        values = generate.pro_values(doc, generate.build_values(doc, doc.nodes.primary, "test"))
        configs = dict(generate.backup_files(doc, tpl, values))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            requests = []
            for side, identity, purpose in [("exit", worker.name, "serverAuth"), ("mirror", "mir-" + worker.name, "clientAuth")]:
                (path / side).mkdir()
                csr = subprocess.check_output(["openssl", "req", "-new", "-nodes", "-newkey", "ec",
                      "-pkeyopt", "ec_paramgen_curve:P-256", "-subj", "/CN=" + identity,
                      "-keyout", str(path / side / "node.key")])
                requests.append((identity, purpose, csr))
            ca, certs = mirror_cert.issue_pair(path, requests)
            for i, side in enumerate(("exit", "mirror")):
                (path / side / "ca.pem").write_bytes(ca)
                (path / side / "node.pem").write_bytes(certs[requests[i][0]])
                conf = configs[f"backup/127.0.0.{i+1}.conf"].replace("/etc/pereval/mtls", "/test/" + side)
                conf = conf.replace("/run/nginx.pid", "/tmp/" + side + ".pid")
                if side == "mirror":
                    conf = conf.replace("proxy_ssl on;", "proxy_bind 127.0.0.2; proxy_ssl on;")
                    for port in (80, 443, 9339):
                        conf = conf.replace(f"listen {port};", f"listen 127.0.0.2:{port};")
                else:
                    conf = conf.replace("listen 80 ", "listen 127.0.0.1:80 ").replace("listen 443 ", "listen 127.0.0.1:443 ")
                    # Локальный HTTPS-ответ вместо CP для одноразовых проб Pro.
                    conf = conf.replace(generate.site_domain(doc) + ":443;", "127.0.0.1:14443;")
                    conf = conf.replace("http {", """http {
    server {
        listen 127.0.0.1:14443 ssl;
        ssl_certificate /test/exit/node.pem;
        ssl_certificate_key /test/exit/node.key;
        return 200 'inner TLS';
    }
    server { listen 127.0.0.1:9339; return 200 'game'; }
""")
                (path / (side + ".conf")).write_text(conf)
            subprocess.run(["docker", "run", "--rm", "--network=none", "-v", tmp + ":/test:ro",
                            "nginx:latest", "sh", "-ec", """
mkdir /etc/nginx/geoblock
cd /etc/nginx/geoblock
touch extra-sni-allow.map extra-host-allow.map nginx-host-allow.map
echo 'service.test 127.0.0.1:14443;' >nginx-sni-allow.map
nginx -c /test/exit.conf
nginx -c /test/mirror.conf
sleep 0.3
curl -fsS --max-time 4 http://127.0.0.2/healthz | grep ok
curl -ksSf --max-time 4 --resolve service.test:443:127.0.0.2 https://service.test/ | grep 'inner TLS'
host=check-sabcdef0123456789abcdef01-proxy.SITE_DOMAIN
curl -ksSf --max-time 4 --resolve "$host:443:127.0.0.2" "https://$host/ping" | grep 'inner TLS'
curl -fsS --max-time 4 http://127.0.0.2:9339/ | grep game
test "$(curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.2/)" = 403
! curl -ksSf --max-time 3 --resolve unknown.test:443:127.0.0.2 https://unknown.test/
probe() {
    printf 'PROXY TCP4 192.0.2.3 192.0.2.4 5555 80\\r\\nGET /healthz HTTP/1.0\\r\\n\\r\\n' |
        timeout 4 openssl s_client -connect 127.0.0.1:13080 -bind 127.0.0.2:0 -quiet "$@" 2>/dev/null |
        grep '200 OK'
}
probe -cert /test/mirror/node.pem -key /test/mirror/node.key
if probe; then exit 1; fi
""".replace("SITE_DOMAIN", generate.site_domain(doc))], check=True)
