"""Exercise the service checks embedded in the remote deploy scripts."""

import subprocess
import unittest
from pathlib import Path


DEPLOY = (Path(__file__).resolve().parents[1] / "deploy.sh").read_text()


class DeployServiceChecks(unittest.TestCase):
    def test_remote_scripts_parse(self):
        for marker in ("REMOTE", "REMOTEPRO", "SERVICES"):
            with self.subTest(marker=marker):
                script = DEPLOY.split(f"<<'{marker}'\n", 1)[1].split(f"\n{marker}\n", 1)[0]
                subprocess.run(["bash", "-n"], input=script, text=True, check=True)

    def check_services(self, condition):
        helper = DEPLOY.split("<<'SERVICES'\n", 1)[1].split("\nSERVICES\n", 1)[0]
        script = """
set -euo pipefail
unset SECONDS
SECONDS=100
sleep() { SECONDS=$((SECONDS + $1)); }
say() { :; }
journalctl() { echo "journal $*"; return 1; }
systemctl() {
    echo "$SECONDS $3"
    %s
}
%s
wait_for_services nginx pereval-pro-agent || exit 42
""" % (condition, helper)
        return subprocess.run(["bash"], input=script, text=True, capture_output=True, timeout=5)

    def test_rechecks_all_services_during_restart(self):
        result = self.check_services("""
            if [[ $3 == nginx ]]; then (( SECONDS != 105 )); else (( SECONDS >= 105 )); fi
        """)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines()[-2:], ["106 nginx", "106 pereval-pro-agent"])
        self.assertEqual(result.stderr, "")

    def test_recovery_at_deadline(self):
        result = self.check_services("(( SECONDS >= 130 ))")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")

    def test_shared_timeout_and_only_failed_service_logs(self):
        result = self.check_services("[[ $3 == nginx && $SECONDS -ge 120 ]]")
        self.assertEqual(result.returncode, 42)
        self.assertEqual(result.stdout.splitlines()[-1], "130 pereval-pro-agent")
        self.assertNotIn("nginx", result.stderr)
        self.assertIn("journal -u pereval-pro-agent -n 30 --no-pager", result.stderr)

    def test_missing_journal_does_not_hide_other_failures(self):
        result = self.check_services("return 3")
        self.assertEqual(result.returncode, 42)
        self.assertEqual(result.stdout.splitlines()[-1], "130 pereval-pro-agent")
        self.assertEqual(result.stderr.count("journal -u "), 2)
