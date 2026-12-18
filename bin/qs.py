#!/usr/bin/env python3
"""qs.py: open questions for the owner, with options, pros/cons and a recommendation (SQLite).

  qs.py ask FILE.json            add or replace questions; FILE holds one question object or a list of them:
        {"id": "db-choice", "title": "...", "context": "...", "workstream": "release-1.4",
         "options": [{"label": "Option 2", "summary": "...", "pros": ["..."], "cons": ["..."]}],
         "recommended": "Option 2", "links": ["https://..."],
         "sensitive": false}   # true: security-sensitive or irreversible; never included in "accept all"
  qs.py list [--json] [--all]    open questions (and staged answers), oldest first; --all includes answered
  qs.py stage --id ID --choice LABEL [--note TEXT]   pick an answer (not yet sent)
  qs.py unstage --id ID
  qs.py sent --ids ID,ID         mark staged answers as sent to the session
  qs.py close --id ID [--answer TEXT]                close a question (answered elsewhere, or withdrawn)

Database: $QS_DB, else ~/.local/share/workstreams/questions.db. Never put secrets in questions.
"""
import argparse, json, os, sqlite3, sys, time

DB = os.path.expanduser(os.environ.get("QS_DB") or "~/.local/share/workstreams/questions.db")
COLS = ("id", "title", "context", "options", "recommended", "links", "workstream", "status", "choice", "note",
        "created", "updated", "sensitive")


def conn():
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    c = sqlite3.connect(DB, timeout=5)
    c.execute("""create table if not exists q (id text primary key, title text, context text, options text,
        recommended text, links text, workstream text, status text, choice text, note text, created real, updated real)""")
    if "sensitive" not in [r[1] for r in c.execute("pragma table_info(q)")]:
        c.execute("alter table q add column sensitive integer default 0")
    return c


def get(c, qid):
    r = c.execute("select " + ",".join(COLS) + " from q where id=?", (qid,)).fetchone()
    if not r:
        sys.exit(f"no question {qid}")
    return dict(zip(COLS, r))


def put(c, d):
    d["updated"] = time.time()
    c.execute("insert or replace into q (" + ",".join(COLS) + ") values (" + ",".join("?" * len(COLS)) + ")",
              tuple(d[k] for k in COLS))
    c.commit()


def ask(a):
    data = json.load(open(a.file))
    c = conn(); now = time.time()
    for q in data if isinstance(data, list) else [data]:
        opts = q.get("options") or []
        labels = [o["label"] for o in opts]
        if q.get("recommended") and q["recommended"] not in labels:
            sys.exit(f"{q['id']}: recommended {q['recommended']!r} is not one of the options")
        old = c.execute("select created from q where id=?", (q["id"],)).fetchone()
        put(c, {"id": q["id"], "title": q["title"], "context": q.get("context", ""), "options": json.dumps(opts),
                "recommended": q.get("recommended", ""), "links": json.dumps(q.get("links") or []),
                "workstream": q.get("workstream", ""), "status": "open", "choice": "", "note": "",
                "created": old[0] if old else now, "updated": now, "sensitive": 1 if q.get("sensitive") else 0})


def listing(a):
    c = conn()
    where = "" if a.all else " where status in ('open','staged')"
    rows = [dict(zip(COLS, r)) for r in c.execute("select " + ",".join(COLS) + " from q" + where + " order by created")]
    for r in rows:
        r["options"] = json.loads(r["options"] or "[]"); r["links"] = json.loads(r["links"] or "[]")
        r["sensitive"] = bool(r["sensitive"])
    if a.json:
        json.dump(rows, sys.stdout)
    else:
        for r in rows:
            print(f"{r['status']:<8} {r['id']:<28} {r['title'][:60]}  -> {r['choice'] or '(rec: ' + (r['recommended'] or '-') + ')'}")


def stage(a):
    c = conn(); d = get(c, a.id)
    labels = [o["label"] for o in json.loads(d["options"] or "[]")]
    if a.choice not in labels and a.choice != "Other":
        sys.exit(f"{a.id}: {a.choice!r} is not one of {labels}")
    d.update(status="staged", choice=a.choice, note=a.note or "")
    put(c, d)


def unstage(a):
    c = conn(); d = get(c, a.id); d.update(status="open", choice="", note=""); put(c, d)


def sent(a):
    c = conn()
    for qid in a.ids.split(","):
        d = get(c, qid)
        if d["status"] == "staged":
            d["status"] = "answered"; put(c, d)


def close(a):
    c = conn(); d = get(c, a.id); d.update(status="answered" if a.answer else "withdrawn", choice=a.answer or d["choice"]); put(c, d)


def main():
    p = argparse.ArgumentParser(); s = p.add_subparsers(dest="cmd", required=True)
    x = s.add_parser("ask"); x.add_argument("file")
    x = s.add_parser("list"); x.add_argument("--json", action="store_true"); x.add_argument("--all", action="store_true")
    x = s.add_parser("stage"); x.add_argument("--id", required=True); x.add_argument("--choice", required=True); x.add_argument("--note")
    x = s.add_parser("unstage"); x.add_argument("--id", required=True)
    x = s.add_parser("sent"); x.add_argument("--ids", required=True)
    x = s.add_parser("close"); x.add_argument("--id", required=True); x.add_argument("--answer")
    a = p.parse_args()
    {"ask": ask, "list": listing, "stage": stage, "unstage": unstage, "sent": sent, "close": close}[a.cmd](a)


if __name__ == "__main__":
    main()
