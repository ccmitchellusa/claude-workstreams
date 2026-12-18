"""Tests for bin/qs.py, run as a subprocess with QS_DB in a temp dir (stdlib only)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

QS = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "bin", "qs.py")


class QsTestCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.dir.name, "questions.db")
        self.env = dict(os.environ, QS_DB=self.db)

    def tearDown(self):
        self.dir.cleanup()

    def qs(self, *args):
        return subprocess.run([sys.executable, QS, *args], env=self.env,
                              capture_output=True, text=True)

    def qs_ok(self, *args):
        r = self.qs(*args)
        self.assertEqual(r.returncode, 0, msg=f"stderr: {r.stderr}")
        return r

    def ask(self, questions):
        path = os.path.join(self.dir.name, "ask.json")
        with open(path, "w") as f:
            json.dump(questions, f)
        return self.qs("ask", path)

    def listing(self, *extra):
        return json.loads(self.qs_ok("list", "--json", *extra).stdout)

    def question(self, qid, **kw):
        q = {"id": qid, "title": kw.pop("title", f"{qid} title"),
             "options": [{"label": "A", "summary": "a"}, {"label": "B", "summary": "b"}],
             "recommended": kw.pop("recommended", "A")}
        q.update(kw)
        return q

    def by_id(self, qid, *extra):
        return next(q for q in self.listing(*extra) if q["id"] == qid)


class AskTests(QsTestCase):
    def test_ask_single_object(self):
        self.qs_ok("ask", self.write(self.question("db-choice")))
        rows = self.listing()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], "db-choice")
        self.assertEqual(rows[0]["status"], "open")
        self.assertEqual(rows[0]["recommended"], "A")

    def test_ask_list(self):
        self.ask([self.question("one"), self.question("two", sensitive=True)])
        self.assertEqual([q["id"] for q in self.listing()], ["one", "two"])

    def test_re_ask_keeps_created_resets_to_open(self):
        self.ask(self.question("q1"))
        created = self.by_id("q1")["created"]
        self.qs_ok("stage", "--id", "q1", "--choice", "B")
        self.ask(self.question("q1", title="new title"))
        q = self.by_id("q1")
        self.assertEqual(q["status"], "open")
        self.assertEqual(q["choice"], "")
        self.assertEqual(q["title"], "new title")
        self.assertEqual(q["created"], created)

    def test_ask_rejects_recommended_not_in_options(self):
        r = self.ask(self.question("bad", recommended="C"))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("recommended", r.stderr)

    def write(self, data):
        path = os.path.join(self.dir.name, "ask.json")
        with open(path, "w") as f:
            json.dump(data, f)
        return path


class ListTests(QsTestCase):
    def test_json_shape(self):
        self.ask([self.question("q1", links=["https://example.com"], sensitive=True)])
        (q,) = self.listing()
        self.assertEqual(set(q), {"id", "title", "context", "options", "recommended", "links",
                                  "workstream", "status", "choice", "note", "created", "updated",
                                  "sensitive"})
        self.assertIsInstance(q["sensitive"], bool)
        self.assertIsInstance(q["options"], list)
        self.assertIsInstance(q["links"], list)
        self.assertEqual(q["options"][0]["label"], "A")
        self.assertEqual(q["links"], ["https://example.com"])
        self.assertTrue(q["sensitive"])

    def test_hides_answered_unless_all(self):
        self.ask([self.question("open"), self.question("done")])
        self.qs_ok("close", "--id", "done", "--answer", "A")
        self.assertEqual([q["id"] for q in self.listing()], ["open"])
        self.assertEqual([q["id"] for q in self.listing("--all")], ["open", "done"])


class StageTests(QsTestCase):
    def test_stage_option_label(self):
        self.ask(self.question("q1"))
        self.qs_ok("stage", "--id", "q1", "--choice", "B", "--note", "why not")
        q = self.by_id("q1")
        self.assertEqual(q["status"], "staged")
        self.assertEqual(q["choice"], "B")
        self.assertEqual(q["note"], "why not")

    def test_stage_other_with_note(self):
        self.ask(self.question("q1"))
        self.qs_ok("stage", "--id", "q1", "--choice", "Other", "--note", "something else")
        q = self.by_id("q1")
        self.assertEqual(q["status"], "staged")
        self.assertEqual(q["choice"], "Other")
        self.assertEqual(q["note"], "something else")

    def test_stage_rejects_unknown_label(self):
        self.ask(self.question("q1"))
        r = self.qs("stage", "--id", "q1", "--choice", "Nope")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Nope", r.stderr)
        self.assertEqual(self.by_id("q1")["status"], "open")

    def test_unstage_resets(self):
        self.ask(self.question("q1"))
        self.qs_ok("stage", "--id", "q1", "--choice", "A", "--note", "n")
        self.qs_ok("unstage", "--id", "q1")
        q = self.by_id("q1")
        self.assertEqual(q["status"], "open")
        self.assertEqual(q["choice"], "")
        self.assertEqual(q["note"], "")


class SentTests(QsTestCase):
    def test_sent_moves_staged_leaves_open(self):
        self.ask([self.question("s"), self.question("o")])
        self.qs_ok("stage", "--id", "s", "--choice", "A")
        self.qs_ok("sent", "--ids", "s,o")
        self.assertEqual(self.by_id("s", "--all")["status"], "answered")
        self.assertEqual(self.by_id("o")["status"], "open")

    def test_sent_only_marks_staged(self):
        self.ask(self.question("q1"))
        self.qs_ok("sent", "--ids", "q1")
        self.assertEqual(self.by_id("q1")["status"], "open")


class CloseTests(QsTestCase):
    def test_close_with_answer(self):
        self.ask(self.question("q1"))
        self.qs_ok("close", "--id", "q1", "--answer", "B")
        q = self.by_id("q1", "--all")
        self.assertEqual(q["status"], "answered")
        self.assertEqual(q["choice"], "B")

    def test_close_without_answer_is_withdrawn(self):
        self.ask(self.question("q1"))
        self.qs_ok("close", "--id", "q1")
        q = self.by_id("q1", "--all")
        self.assertEqual(q["status"], "withdrawn")
        self.assertEqual(q["choice"], "")


class SensitiveTests(QsTestCase):
    def test_sensitive_round_trip(self):
        self.ask([self.question("plain"), self.question("sec", sensitive=True)])
        flags = {q["id"]: q["sensitive"] for q in self.listing()}
        self.assertFalse(flags["plain"])
        self.assertTrue(flags["sec"])

    def test_sensitive_false_when_absent(self):
        self.ask(self.question("q1"))
        self.assertFalse(self.by_id("q1")["sensitive"])


if __name__ == "__main__":
    unittest.main()
