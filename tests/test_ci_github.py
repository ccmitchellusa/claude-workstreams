"""Tests for bin/ci_github.py, imported by path; no gh or network calls."""
import importlib.util
import os
import unittest
from datetime import datetime

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "bin", "ci_github.py")
spec = importlib.util.spec_from_file_location("ci_github", PATH)
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)


class CheckStateTests(unittest.TestCase):
    def test_no_checks_is_queued(self):
        self.assertEqual(ci.check_state([]), ("queued", []))
        self.assertEqual(ci.check_state(None), ("queued", []))
        self.assertEqual(ci.check_state([{}]), ("queued", []))

    def test_all_success_is_green(self):
        rollup = [{"name": "build", "conclusion": "SUCCESS"},
                  {"name": "test", "conclusion": "SUCCESS"},
                  {"name": "lint", "conclusion": "SKIPPED"}]
        self.assertEqual(ci.check_state(rollup), ("green", []))

    def test_any_failure_is_red_with_names(self):
        rollup = [{"name": "build", "conclusion": "SUCCESS"},
                  {"name": "unit-tests", "conclusion": "FAILURE"}]
        self.assertEqual(ci.check_state(rollup), ("red", ["unit-tests"]))

        # commit status shape: state + context
        rollup = [{"context": "ci/travis", "state": "ERROR"}]
        self.assertEqual(ci.check_state(rollup), ("red", ["ci/travis"]))

        # no name or context falls back to "?"
        self.assertEqual(ci.check_state([{"conclusion": "TIMED_OUT"}]), ("red", ["?"]))

        # a failure outweighs checks still in progress
        rollup = [{"name": "build", "status": "in_progress"},
                  {"name": "e2e", "conclusion": "CANCELLED"}]
        self.assertEqual(ci.check_state(rollup), ("red", ["e2e"]))

    def test_in_progress_is_building(self):
        for status in ("in_progress", "queued", "pending"):
            rollup = [{"name": "build", "status": status}]
            self.assertEqual(ci.check_state(rollup), ("building", []))
        self.assertEqual(ci.check_state([{"name": "build", "state": "WAITING"}]),
                         ("building", []))

    def test_mixed_success_and_pending_is_building(self):
        rollup = [{"name": "build", "conclusion": "SUCCESS"},
                  {"name": "test", "status": "in_progress"}]
        self.assertEqual(ci.check_state(rollup), ("building", []))


class TsTests(unittest.TestCase):
    def test_parses_iso_z(self):
        self.assertEqual(ci.ts("2024-01-02T03:04:05Z"),
                         datetime.fromisoformat("2024-01-02T03:04:05+00:00").timestamp())

    def test_parses_iso_offset(self):
        self.assertEqual(ci.ts("2024-01-02T03:04:05+02:00"),
                         datetime.fromisoformat("2024-01-02T03:04:05+02:00").timestamp())

    def test_empty_is_zero(self):
        self.assertEqual(ci.ts(""), 0.0)
        self.assertEqual(ci.ts(None), 0.0)


if __name__ == "__main__":
    unittest.main()
