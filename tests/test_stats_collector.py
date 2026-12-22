import json
import sys
import tempfile
import unittest
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parent.parent / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

import stats_collector  # noqa: E402


class StatsCollectorRoleOutputTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.service_map = self.tmp / "service-map.json"
        self.service_map.write_text(
            json.dumps({"claude.ai": {"service": "Claude", "category": "AI", "pool": "ai"}}),
            encoding="utf-8",
        )
        self.cluster_cfg = self.tmp / "cluster-nodes.json"
        self.cluster_cfg.write_text(
            json.dumps({"primary": "153.80.200.170", "domain": "free.pereval.top", "workers": []}),
            encoding="utf-8",
        )
        self.sni_log = self.tmp / "sni.log"
        self.http_log = self.tmp / "http.log"
        self.http_log.write_text("", encoding="utf-8")
        self.ts = stats_collector.parse_nginx_time("03/Nov/2026:19:55:12 +0000")
        self.sni_log.write_text(
            f'1.2.3.4 [03/Nov/2026:19:55:12 +0000] sni="claude.ai" up=104.18.0.1:443 status=200 sent=1200 recv=300 dur=0.120\n',
            encoding="utf-8",
        )

    def tearDown(self):
        self._tmp.cleanup()

    def test_stream_symptoms_are_aggregate_only_and_expire(self):
        collector = stats_collector.StatsCollector(self.service_map, None, None, state_path=self.tmp / "state.json")
        collector._apply_cluster_config({"check_domain": "check.example.org", "pools": {"a_b": {}}})
        collector.ingest_sni_line(self.sni_log.read_text().replace("claude.ai", "check-a-b-proxy.example.org"), now=self.ts)
        for name, duration in [("", "5.002"), ("-", "5.001"), ("", "0.01")]:
            collector.ingest_sni_line(
                f'1.2.3.4 [03/Nov/2026:19:55:12 +0000] sni="{name}" up=- status=200 sent=0 recv=0 dur={duration}',
                now=self.ts)
        self.assertFalse(collector.recent_5m_users)
        collector.ingest_sni_line(self.sni_log.read_text(), now=self.ts)
        collector.save_state(self.ts)
        collector.stream_counts.clear()
        collector.load_state(self.ts + 1)
        self.assertEqual(collector.build_node_snapshot(self.ts + 2)["stream_5m"], {
            "sessions": 4, "preread_timeout": 1, "empty_sni": 1, "missing_sni": 1, "exchange": 1,
        })
        self.assertEqual(collector.build_node_snapshot(self.ts + 301)["stream_5m"], {})

    def test_bootstrap_across_hourly_rotations(self):
        for index in (1, 2, 3, 24, 25):
            Path(f"{self.sni_log}.{index}").write_text(f"{index}\n")
        self.sni_log.write_text("current\n")
        saved = Path(f"{self.sni_log}.3")
        saved.write_text("old\n3\n")
        for cursors, expected in [
            ({}, ["24", "old", "3", "2", "1", "current"]),
            ({"sni": {"ino": saved.stat().st_ino, "offset": 4}}, ["3", "2", "1", "current"]),
            ({"sni": {"ino": saved.stat().st_ino, "offset": 6}}, ["2", "1", "current"]),
            ({"sni": {"ino": self.sni_log.stat().st_ino, "offset": 8}}, []),
        ]:
            with self.subTest(cursors=cursors):
                collector = stats_collector.StatsCollector(self.service_map, self.sni_log, None)
                self.addCleanup(collector.sni_tailer.close)
                lines = []
                collector.ingest_sni_line = lambda line, now: lines.append(line.strip())
                collector.bootstrap_logs(cursors, now=self.ts)
                self.assertEqual(lines, expected)

    def test_worker_role_writes_only_node_stats_not_stats_json(self):
        out_path = self.tmp / "stats.json"
        node_out = self.tmp / "node-stats.json"
        collector = stats_collector.StatsCollector(
            service_map_path=self.service_map,
            sni_log_path=self.sni_log,
            http_log_path=self.http_log,
            output_path=out_path,
            node_output_path=node_out,
            cluster_config_path=self.cluster_cfg,
            role="worker",
        )
        try:
            collector.bootstrap_logs({}, now=self.ts + 5)
            collector.tick(now=self.ts + 5)
            payload = collector.write_output(now=self.ts + 5)
        finally:
            if collector.sni_tailer:
                collector.sni_tailer.close()
            if collector.http_tailer:
                collector.http_tailer.close()

        self.assertIsNone(payload)
        self.assertTrue(node_out.is_file())
        self.assertFalse(out_path.exists())

    def test_primary_role_writes_both_node_stats_and_stats_json(self):
        out_path = self.tmp / "stats.json"
        node_out = self.tmp / "node-stats.json"
        collector = stats_collector.StatsCollector(
            service_map_path=self.service_map,
            sni_log_path=self.sni_log,
            http_log_path=self.http_log,
            output_path=out_path,
            node_output_path=node_out,
            cluster_config_path=self.cluster_cfg,
            role="primary",
        )
        try:
            collector.bootstrap_logs({}, now=self.ts + 5)
            collector.tick(now=self.ts + 5)
            payload = collector.write_output(now=self.ts + 5)
        finally:
            if collector.sni_tailer:
                collector.sni_tailer.close()
            if collector.http_tailer:
                collector.http_tailer.close()

        self.assertIsNotNone(payload)
        self.assertTrue(node_out.is_file())
        self.assertTrue(out_path.is_file())

    def test_decode_proc_ip_ipv6_canonical(self):
        # ::1 в /proc/net/tcp6 (4 little-endian uint32: 0, 0, 0, 0x01000000 -> 00000000000000000000000001000000)
        self.assertEqual(stats_collector.StatsCollector._decode_proc_ip("00000000000000000000000001000000"), "::1")
        # 2001:db8::1 -> words [0x20010db8, 0, 0, 1] в LE -> B80D0120 00000000 00000000 01000000
        self.assertEqual(stats_collector.StatsCollector._decode_proc_ip("B80D0120000000000000000001000000"), "2001:db8::1")

    def test_log_tailer_streams_lines_and_bucket_caps_services(self):
        tailer = stats_collector.LogTailer(self.sni_log)
        try:
            gen = tailer.read_new_lines()
            self.assertFalse(isinstance(gen, list))
            lines = list(gen)
            self.assertEqual(len(lines), 1)
            self.assertIn('sni="claude.ai"', lines[0])
        finally:
            tailer.close()

        b = stats_collector.Bucket(self.ts)
        for i in range(stats_collector.MAX_BUCKET_SERVICES + 50):
            b.add_event(i, f"unknown-{i}.example", "Другое", 10, 20)
        self.assertLessEqual(len(b.services), stats_collector.MAX_BUCKET_SERVICES + 1)
        self.assertIn("Другое", b.services)


if __name__ == "__main__":
    unittest.main()
