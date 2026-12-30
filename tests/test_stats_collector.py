import gzip
import hashlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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

    def test_delta_matches_full_after_late_events_rollover_and_missed_polls(self):
        node = self.tmp / "node-stats.json"
        worker = stats_collector.StatsCollector(self.service_map, None, None,
                                               node_output_path=node, role="worker")
        worker._apply_cluster_config({"free_domains": ["free.example"]})
        start = self.ts // 3600 * 3600 + 3590
        worker.record_event("192.0.2.1", start - 3540, "claude.ai", 10, 0, now=start)
        worker.record_event("192.0.2.1", start, "claude.ai", 20, 1, now=start)
        base = worker.write_node_snapshot(start)
        for i in range(1, 8):
            now = start + i * 5
            if i == 2:
                worker.record_event("192.0.2.2", start, "claude.ai", 8, 3, now=now)
            if i == 3:
                worker.record_event("192.0.2.2", now, "claude.ai", 7, 0, now=now)
            worker.prune(now)
            worker.write_node_snapshot(now)
            full = json.loads(node.read_text())
            delta = json.loads((self.tmp / "node-stats-delta.json").read_text())
            if i == 3:
                merged = stats_collector.apply_delta(base, delta)
                self.assertEqual(full, merged)
                self.assertEqual(full, stats_collector.apply_delta(merged, delta))
            if i == 4:
                with self.assertRaises(ValueError):
                    stats_collector.apply_delta(base, delta)
            if i >= 4:
                merged = stats_collector.apply_delta(merged, delta)
                self.assertEqual(full, merged)
        self.assertEqual(delta["hour_buckets"], [])
        self.assertEqual(delta["minute_buckets"], [])
        with self.assertRaises(ValueError):
            stats_collector.apply_delta(merged, dict(delta, epoch="other"))

    def test_incremental_poll_gzip_full_resync_and_legacy_fallback(self):
        primary = stats_collector.StatsCollector(self.service_map, None, None, role="primary")
        self.addCleanup(primary.close)
        primary._apply_cluster_config({"workers": ["192.0.2.2"]})
        publisher = stats_collector.SnapshotPublisher()
        full = primary.build_node_snapshot(self.ts)
        publisher.prepare(full)
        primary.active_connections = 25
        updated = primary.build_node_snapshot(self.ts + 5)
        delta = publisher.prepare(updated)
        legacy = primary.build_node_snapshot(self.ts + 1000)
        def response(data, compress=True):
            raw = json.dumps(data).encode()
            stream = io.BytesIO(gzip.compress(raw) if compress else raw)
            stream.status = 200
            stream.headers = {"Content-Encoding": "gzip"} if compress else {}
            return stream

        with mock.patch("urllib.request.urlopen", side_effect=[
            response(full), response(delta), response(dict(delta, epoch="new")),
            response(updated), response(legacy, False), response(legacy, False),
            TimeoutError(), TimeoutError(),
        ]) as fetch:
            self.assertEqual(primary.fetch_worker_snapshots(self.ts), [full])
            self.assertEqual(primary.fetch_worker_snapshots(self.ts + 5), [updated])
            self.assertEqual(primary.fetch_worker_snapshots(self.ts + 10), [updated])
            self.assertEqual(primary.fetch_worker_snapshots(self.ts + 910), [legacy])
            self.assertEqual(primary.fetch_worker_snapshots(self.ts + 915), [legacy])
            self.assertEqual(primary.fetch_worker_snapshots(self.ts + 920), [dict(legacy, active_connections=0)])
            self.assertEqual(primary.fetch_worker_snapshots(self.ts + 980), [])
            requests = [c.args[0] for c in fetch.call_args_list]
            self.assertTrue(all(r.get_header("Accept-encoding") == "gzip" for r in requests))
            self.assertEqual([i for i, r in enumerate(requests) if "-delta" in r.full_url], [1, 2])

        with mock.patch.object(stats_collector, "MAX_SNAPSHOT_BYTES", 128), mock.patch(
                "urllib.request.urlopen", return_value=response({"many": "x"*512})):
            with self.assertRaisesRegex(ValueError, "decompressed"):
                primary._read_snapshot("http://example.test/node-stats.json")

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


class SaltSecretTest(unittest.TestCase):
    """The daily salt is a keyed BLAKE2b; the key never reaches a published file."""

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

    def tearDown(self):
        self._tmp.cleanup()

    def _collector(self, secret):
        return stats_collector.StatsCollector(
            service_map_path=self.service_map,
            sni_log_path=None,
            http_log_path=None,
            cluster_config_path=self.cluster_cfg,
            salt_secret=secret,
        )

    def test_secret_changes_hash_and_is_stable(self):
        a1 = self._collector(b"secret-A").hash_ip("8.8.8.8")
        a2 = self._collector(b"secret-A").hash_ip("8.8.8.8")
        b1 = self._collector(b"secret-B").hash_ip("8.8.8.8")
        self.assertEqual(a1, a2, "same secret must give a stable hash (cross-worker dedup)")
        self.assertNotEqual(a1, b1, "a different secret must give a different hash")

    def test_no_secret_matches_legacy_unkeyed_hash(self):
        """Back-compat: an empty secret reproduces the pre-fix unkeyed value."""
        c = self._collector(b"")
        day = c.salt_day
        legacy_salt = hashlib.blake2b(
            f"pereval-stats-v1:{c.salt_seed}:{day}".encode("utf-8"), digest_size=16
        ).hexdigest()
        legacy_hash = int.from_bytes(
            hashlib.blake2b(f"{legacy_salt}:8.8.8.8".encode("utf-8"), digest_size=8).digest(), "big"
        )
        self.assertEqual(c.hash_ip("8.8.8.8"), legacy_hash)

    def test_secret_and_salt_never_published(self):
        secret = b"topsecret-key-value-1234567890"
        c = self._collector(secret)
        node_snap = json.dumps(c.build_node_snapshot(now=int(self.service_map.stat().st_mtime) + 1))
        self.assertNotIn(secret.decode(), node_snap)
        self.assertNotIn(c.salt, node_snap, "derived daily salt must not leak into node-stats.json")
        self.assertIn("salt_day", json.loads(node_snap), "only the public day index is published")

    def test_secret_truncated_to_blake2b_key_limit(self):
        c = self._collector(b"x" * 200)
        self.assertEqual(len(c.salt_secret), 64)
        self.assertIsInstance(c.hash_ip("1.1.1.1"), int)

    def test_load_or_create_salt_secret_persists_0600_and_is_idempotent(self):
        path = self.tmp / "sub" / "salt.secret"
        s1 = stats_collector.load_or_create_salt_secret(path)
        self.assertTrue(path.is_file())
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(s1), 64)  # 32 bytes hex-encoded
        s2 = stats_collector.load_or_create_salt_secret(path)
        self.assertEqual(s1, s2, "an existing secret must be read back unchanged")

    def test_empty_path_disables_secret(self):
        self.assertEqual(stats_collector.load_or_create_salt_secret(None), b"")

    def test_empty_secret_file_is_replaced_with_a_persisted_stable_secret(self):
        """A pre-existing empty/whitespace secret file must not yield an unpersisted,
        per-restart ephemeral secret — it must be filled once and read back stably."""
        path = self.tmp / "salt.secret"
        path.write_text("   \n")  # exists but empty after strip()
        s1 = stats_collector.load_or_create_salt_secret(path)
        self.assertTrue(s1, "must return a non-empty secret")
        self.assertEqual(path.read_bytes().strip(), s1, "secret must be persisted to the file")
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        s2 = stats_collector.load_or_create_salt_secret(path)
        self.assertEqual(s1, s2, "a second run must read back the SAME secret, not regenerate")

    def test_save_state_never_persists_the_derived_daily_salt(self):
        """save_state() must not write the derived daily salt — it alone reverses every
        published ip_hash — and the state file must be 0600."""
        state = self.tmp / "state.json"
        c = stats_collector.StatsCollector(
            service_map_path=self.service_map,
            sni_log_path=None,
            http_log_path=None,
            cluster_config_path=self.cluster_cfg,
            state_path=state,
            salt_secret=b"server-only-secret",
        )
        c.save_state(now=int(self.service_map.stat().st_mtime) + 1)
        raw = state.read_text()
        self.assertNotIn(c.salt, raw, "derived daily salt must not reach state.json")
        self.assertNotIn("\"salt\"", raw, "state.json must not carry a 'salt' field")
        self.assertIn("salt_day", json.loads(raw), "only the public day index is kept")
        self.assertEqual(state.stat().st_mode & 0o777, 0o600, "state.json must be 0600")


if __name__ == "__main__":
    unittest.main()
