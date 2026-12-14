import unittest
from pathlib import Path
from src import generate


class DedicatedConfigTest(unittest.TestCase):
    def setUp(self):
        self.cfg = generate.parse(Path(__file__).resolve().parents[1] / "services.yaml").dedicated
        self.cfg.update(enabled=True, domain="dns.example", locations=[
            dict(id="nl", country="NL", name="NL", dc_id=3, enabled=True),
            dict(id="de", country="DE", name="DE", dc_id=4, enabled=False),
        ])

    def test_public(self):
        self.assertEqual(generate.validate_dedicated(self.cfg), [])
        public = generate.public_dedicated(self.cfg)
        self.assertEqual([loc["id"] for loc in public["locations"]], ["nl"])
        self.assertNotIn("dc_id", public["locations"][0])
        self.assertNotIn("provider", public["limits"])
        self.cfg["enabled"] = False
        self.assertEqual(generate.public_dedicated(self.cfg)["locations"], [])

    def test_invalid(self):
        for change in (dict(locations=[]), dict(domain=""), dict(enabled="false"),
                       dict(locations=self.cfg["locations"] * 2)):
            self.assertTrue(generate.validate_dedicated(dict(self.cfg, **change)))
        self.cfg["plans"]["family"]["max_profiles"] = True
        self.assertTrue(generate.validate_dedicated(self.cfg))
