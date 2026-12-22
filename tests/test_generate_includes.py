"""Загрузка каталога и конфигурации нод из разных YAML-файлов."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import generate  # noqa: E402


class ConfigIncludeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.catalog = Path(tmp.name) / "services.yaml"
        self.part = self.catalog.parent / "config" / "cluster.yaml"
        self.part.parent.mkdir()
        self.catalog.write_text(
            "include: [config/cluster.yaml]\n"
            "categories: [{id: free, name: Free, services: []}]\n"
            "pro:\n"
            "  categories: [{id: work, name: Work, services: []}]\n"
            "  admin_services: [{name: Test, domains: [test.example]}]\n",
            encoding="utf-8",
        )

    def test_relative_to_catalog_and_preserves_pro_services(self):
        self.part.write_text(
            "nodes: {primary: 192.0.2.1}\n"
            "pro: {domain: pro.example, dns_ip: 192.0.2.2, workers: []}\n",
            encoding="utf-8",
        )
        doc = generate.parse(str(self.catalog))
        self.assertEqual(doc.nodes.primary, "192.0.2.1")
        self.assertEqual(doc.pro.domain, "pro.example")
        self.assertEqual(doc.pro.categories[0].id, "work")
        self.assertEqual(doc.pro.admin_services[0].domains, ["test.example"])

    def test_enforce_max_clients_is_per_cluster_and_defaults_to_true(self):
        for section in ("nodes", "pro"):
            with self.subTest(section=section):
                data = {"free": {"domain": "free.example"}, "nodes": {"primary": "192.0.2.1"},
                        "pro": {"domain": "pro.example", "dns_ip": "192.0.2.2", "workers": []}}
                data[section]["enforce_max_clients"] = False
                self.part.write_text(json.dumps(data), encoding="utf-8")
                doc = generate.parse(self.catalog)
                free = json.loads(generate.free_policy_map_json(doc, doc.nodes.primary))
                pro = json.loads(generate.pro_policy_map_json(doc))
                self.assertIs(free["enforce_max_clients"], section != "nodes")
                self.assertIs(pro["enforce_max_clients"], section != "pro")
                data[section]["enforce_max_clients"] = "false"
                self.part.write_text(json.dumps(data), encoding="utf-8")
                with self.assertRaisesRegex(generate.ParseError, "enforce_max_clients"):
                    generate.parse(self.catalog)

    def test_node_admin_alerts_opt_in_per_cluster(self):
        for section in ("nodes", "pro"):
            with self.subTest(section=section):
                data = {"free": {"domain": "free.example"}, "nodes": {"primary": "192.0.2.1"},
                        "pro": {"domain": "pro.example", "dns_ip": "192.0.2.2", "workers": []}}
                data[section]["node_admin_alerts"] = True
                self.part.write_text(json.dumps(data), encoding="utf-8")
                doc = generate.parse(self.catalog)
                catalog = json.loads(generate.services_json(doc, doc.nodes.primary))
                self.assertIs(catalog["free"]["node_admin_alerts"], section == "nodes")
                self.assertIs(catalog["pro"]["node_admin_alerts"], section == "pro")
                data[section]["node_admin_alerts"] = "false"
                self.part.write_text(json.dumps(data), encoding="utf-8")
                with self.assertRaisesRegex(generate.ParseError, "node_admin_alerts"):
                    generate.parse(self.catalog)

    def test_missing_include_names_file(self):
        with self.assertRaisesRegex(generate.ParseError, "cluster.yaml"):
            generate.parse(self.catalog)

    def test_rejects_overrides_and_nested_includes(self):
        for config in ("categories: []", "pro: {categories: []}", "include: [cluster.yaml]"):
            with self.subTest(config=config):
                self.part.write_text(config, encoding="utf-8")
                with self.assertRaisesRegex(generate.ParseError, "cluster.yaml"):
                    generate.parse(self.catalog)
