#!/usr/bin/env python3
"""ws.py: a small SQLite tracker for in-flight workstreams (Claude subagents, other local agents, PRs, CI, releases).

  ws.py upsert --id ID [--agent NAME] [--title T] [--kind K] [--owner O] [--status S] [--detail D]
               [--link URL ...] [--workspace PATH ...] [--parent ID]
  ws.py list [--json] [--all] [--hours N]     active items plus those finished in the last N hours (default 6)
  ws.py done --id ID [--status done|failed|cancelled] [--detail D]
  ws.py prune --days N                         drop finished items older than N days

Statuses: queued, running, waiting, blocked (active); done, failed, cancelled (finished).
--workspace takes any path inside a git checkout or worktree; it is stored as the checkout's top folder,
and listings show each one's current branch. Paths outside a git checkout are ignored.

Database: $WS_DB, else ~/.local/share/workstreams/workstreams.db. Never store secrets in title or detail.
"""
import argparse, json, os, sqlite3, sys, time

DB = os.path.expanduser(os.environ.get("WS_DB") or "~/.local/share/workstreams/workstreams.db")
ACTIVE = ("queued", "running", "waiting", "blocked")
COLS = ("id", "title", "kind", "owner", "status", "detail", "links", "parent", "created", "updated", "agent", "workspaces")


def conn():
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    c = sqlite3.connect(DB, timeout=5)
    c.execute("""create table if not exists ws (
        id text primary key, title text, kind text, owner text, status text,
        detail text, links text, parent text, created real, updated real)""")
    cols = [r[1] for r in c.execute("pragma table_info(ws)")]
    if "agent" not in cols:
        c.execute("alter table ws add column agent text default ''")
    if "workspaces" not in cols:
        c.execute("alter table ws add column workspaces text default '[]'")
    return c


def checkout_root(path):
    """The top folder of the git checkout or worktree holding `path`, or None."""
    p = os.path.abspath(os.path.expanduser(path))
    if not os.path.isdir(p):
        p = os.path.dirname(p)
    home = os.path.expanduser("~")
    while p and p != os.path.dirname(p):
        if os.path.exists(os.path.join(p, ".git")):
            return None if p == home else p
        p = os.path.dirname(p)
    return None


def branch(path):
    """The checked-out branch (or short sha) of a checkout, read from its HEAD file; '' if unreadable."""
    try:
        g = os.path.join(path, ".git")
        if os.path.isfile(g):
            with open(g) as f:
                line = f.read().strip()
            g = line.split("gitdir:", 1)[1].strip() if line.startswith("gitdir:") else ""
            if g and not os.path.isabs(g):
                g = os.path.normpath(os.path.join(path, g))
        with open(os.path.join(g, "HEAD")) as f:
            head = f.read().strip()
        return head[len("ref: refs/heads/"):] if head.startswith("ref: refs/heads/") else "detached " + head[:9]
    except Exception:
        return ""


def upsert(a):
    c = conn(); now = time.time()
    row = c.execute("select " + ",".join(COLS[1:]) + " from ws where id=?", (a.id,)).fetchone()
    old = dict(zip(COLS[1:], row)) if row else {}
    spaces = json.loads(old.get("workspaces") or "[]")
    for w in a.workspace or []:
        root = checkout_root(w)
        if root and root not in spaces:
            spaces.append(root)
    links = json.loads(old.get("links") or "[]")
    for l in a.link or []:
        if l not in links:
            links.append(l)
    vals = (a.id, a.title or old.get("title") or a.id, a.kind or old.get("kind") or "other",
            a.owner or old.get("owner") or "", a.status or old.get("status") or "running",
            a.detail if a.detail is not None else old.get("detail") or "", json.dumps(links),
            a.parent or old.get("parent") or "", old.get("created") or now, now,
            a.agent or old.get("agent") or "", json.dumps(spaces[-6:]))
    c.execute("insert or replace into ws (" + ",".join(COLS) + ") values (" + ",".join("?" * len(COLS)) + ")", vals)
    c.commit()


def listing(a):
    c = conn(); cutoff = time.time() - a.hours * 3600
    q = "select " + ",".join(COLS) + " from ws"
    rows = c.execute(q + ("" if a.all else " where status in (%s) or updated >= ?" % ",".join("?" * len(ACTIVE))),
                     () if a.all else (*ACTIVE, cutoff)).fetchall()
    items = [dict(zip(COLS, r)) for r in rows]
    for i in items:
        i["links"] = json.loads(i["links"] or "[]")
        i["workspaces"] = [{"path": w, "branch": branch(w)} for w in json.loads(i["workspaces"] or "[]")]
        i["agent"] = i["agent"] or ""
    order = {s: n for n, s in enumerate(("running", "waiting", "blocked", "queued", "failed", "done", "cancelled"))}
    items.sort(key=lambda i: (order.get(i["status"], 9), -i["updated"]))
    if a.json:
        json.dump(items, sys.stdout)
    else:
        for i in items:
            age = int((time.time() - i["updated"]) / 60)
            print(f"{i['status']:<9} {(i['agent'] or '-'):<7} {i['kind']:<8} {i['title'][:60]:<60} {age:>4}m  {i['detail'][:60]}")


def main():
    p = argparse.ArgumentParser(); s = p.add_subparsers(dest="cmd", required=True)
    u = s.add_parser("upsert")
    for f in ("id", "title", "kind", "owner", "status", "detail", "parent", "agent"):
        u.add_argument("--" + f, required=(f == "id"))
    u.add_argument("--link", action="append")
    u.add_argument("--workspace", action="append")
    l = s.add_parser("list"); l.add_argument("--json", action="store_true"); l.add_argument("--all", action="store_true")
    l.add_argument("--hours", type=float, default=6)
    d = s.add_parser("done"); d.add_argument("--id", required=True); d.add_argument("--status", default="done")
    d.add_argument("--detail")
    pr = s.add_parser("prune"); pr.add_argument("--days", type=float, required=True)
    a = p.parse_args()
    if a.cmd == "upsert":
        upsert(a)
    elif a.cmd == "list":
        listing(a)
    elif a.cmd == "done":
        a.title = a.kind = a.owner = a.parent = a.agent = None; a.link = None; a.workspace = None
        upsert(a)
    elif a.cmd == "prune":
        c = conn(); c.execute("delete from ws where status not in (%s) and updated < ?" % ",".join("?" * len(ACTIVE)),
                              (*ACTIVE, time.time() - a.days * 86400)); c.commit()


if __name__ == "__main__":
    main()
