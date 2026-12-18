"""Tests for bin/ws.py, run as a subprocess with WS_DB pointed at a temp file."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

WS = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "bin", "ws.py")


class WsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "ws.db")
        self.env = dict(os.environ, WS_DB=self.db)

    def tearDown(self):
        self.tmp.cleanup()

    def ws(self, *args):
        r = subprocess.run([sys.executable, WS, *args], env=self.env,
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def items(self, *args):
        return {i["id"]: i for i in json.loads(self.ws("list", "--json", *args))}

    def age(self, id, seconds):
        c = sqlite3.connect(self.db)
        c.execute("update ws set updated=? where id=?", (time.time() - seconds, id))
        c.commit()
        c.close()

    def test_upsert_creates_then_merges(self):
        self.ws("upsert", "--id", "t1", "--title", "Title one", "--detail", "Detail one",
                "--kind", "pr", "--owner", "me", "--agent", "bot", "--status", "waiting",
                "--link", "https://a", "--link", "https://b")
        it = self.items()["t1"]
        self.assertEqual(it["title"], "Title one")
        self.assertEqual(it["detail"], "Detail one")
        self.assertEqual(it["kind"], "pr")
        self.assertEqual(it["owner"], "me")
        self.assertEqual(it["agent"], "bot")
        self.assertEqual(it["status"], "waiting")
        self.assertEqual(it["links"], ["https://a", "https://b"])

        # second upsert with no title: old title and detail kept, links merged and de-duplicated
        self.ws("upsert", "--id", "t1", "--link", "https://b", "--link", "https://c",
                "--detail", "Detail two")
        it = self.items()["t1"]
        self.assertEqual(it["title"], "Title one")
        self.assertEqual(it["detail"], "Detail two")  # replaced when given
        self.assertEqual(it["links"], ["https://a", "https://b", "https://c"])
        self.assertEqual(it["status"], "waiting")

    def git_repo(self, name, head="ref: refs/heads/ws-branch"):
        """A fake git checkout: ws.py only needs a .git entry and a readable HEAD file."""
        repo = os.path.join(self.tmp.name, name)
        os.makedirs(os.path.join(repo, ".git"))
        with open(os.path.join(repo, ".git", "HEAD"), "w") as f:
            f.write(head + "\n")
        return repo

    def test_workspace_in_git_repo_stored_as_top_folder(self):
        repo = self.git_repo("repo")
        os.makedirs(os.path.join(repo, "sub", "deep"))
        self.ws("upsert", "--id", "t2", "--workspace", os.path.join(repo, "sub", "deep"))
        it = self.items()["t2"]
        self.assertEqual(it["workspaces"], [{"path": repo, "branch": "ws-branch"}])

        # adding the same workspace again (from another path inside) does not duplicate it
        self.ws("upsert", "--id", "t2", "--workspace", os.path.join(repo, "sub"))
        it = self.items()["t2"]
        self.assertEqual(it["workspaces"], [{"path": repo, "branch": "ws-branch"}])

    def test_workspace_outside_git_repo_ignored(self):
        plain = os.path.join(self.tmp.name, "plain")
        os.makedirs(plain)
        self.ws("upsert", "--id", "t3", "--workspace", plain)
        it = self.items()["t3"]
        self.assertEqual(it["workspaces"], [])

    def test_done_sets_status(self):
        self.ws("upsert", "--id", "t4", "--title", "Finish me", "--detail", "old detail")
        self.ws("done", "--id", "t4", "--detail", "all good")
        it = self.items("--all")["t4"]
        self.assertEqual(it["status"], "done")
        self.assertEqual(it["detail"], "all good")
        self.assertEqual(it["title"], "Finish me")

        self.ws("upsert", "--id", "t5")
        self.ws("done", "--id", "t5", "--status", "failed")
        self.assertEqual(self.items("--all")["t5"]["status"], "failed")

    def test_list_hides_old_finished_shows_active(self):
        self.ws("upsert", "--id", "active")
        self.ws("upsert", "--id", "stale-active")
        self.ws("upsert", "--id", "fresh-done")
        self.ws("done", "--id", "fresh-done")
        self.ws("upsert", "--id", "old-done")
        self.ws("done", "--id", "old-done")
        self.age("stale-active", 10 * 3600)
        self.age("old-done", 10 * 3600)

        # default (6h): finished items older than that are hidden, active ones always shown
        self.assertEqual(set(self.items()),
                         {"active", "stale-active", "fresh-done"})
        # --hours 12 reaches the 10h-old finished item
        self.assertEqual(set(self.items("--hours", "12")),
                         {"active", "stale-active", "fresh-done", "old-done"})
        # --all shows everything
        self.assertEqual(set(self.items("--all")),
                         {"active", "stale-active", "fresh-done", "old-done"})

    def test_prune_removes_only_old_finished(self):
        self.ws("upsert", "--id", "old-active")
        self.age("old-active", 10 * 86400)
        self.ws("upsert", "--id", "recent-done")
        self.ws("done", "--id", "recent-done")
        self.age("recent-done", 1 * 86400)
        self.ws("upsert", "--id", "old-done")
        self.ws("done", "--id", "old-done")
        self.age("old-done", 10 * 86400)

        self.ws("prune", "--days", "7")
        self.assertEqual(set(self.items("--all")), {"old-active", "recent-done"})

    def test_json_output_shape(self):
        self.ws("upsert", "--id", "shape", "--title", "T", "--kind", "pr", "--owner", "me",
                "--agent", "bot", "--link", "https://x")
        out = json.loads(self.ws("list", "--json"))
        self.assertEqual(len(out), 1)
        item = out[0]
        self.assertEqual(set(item), {"id", "title", "kind", "owner", "status", "detail",
                                     "links", "parent", "created", "updated", "agent",
                                     "workspaces"})
        self.assertEqual(item["id"], "shape")
        self.assertEqual(item["links"], ["https://x"])
        self.assertIsInstance(item["links"], list)
        self.assertIsInstance(item["workspaces"], list)
        for key in ("created", "updated"):
            self.assertIsInstance(item[key], float)

        # each workspace entry has exactly path and branch
        repo = self.git_repo("repo2")
        self.ws("upsert", "--id", "shape", "--workspace", repo)
        ws_entry = json.loads(self.ws("list", "--json"))[0]["workspaces"][0]
        self.assertEqual(set(ws_entry), {"path", "branch"})


if __name__ == "__main__":
    unittest.main()
