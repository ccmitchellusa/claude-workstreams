#!/usr/bin/env python3
"""ci_github.py [OWNER/REPO ...]: the CI pane's default source, read-only, through the GitHub CLI (`gh`).

Repositories come from the arguments, else $CI_REPOS (comma-separated), else the repository of the
current folder. For each one it lists the open pull requests with their combined check state, and the
GitHub Actions runs created in the last $CI_HOURS hours (default 12). GitHub Enterprise works through
`gh`'s own host setup (GH_HOST, or HOST/OWNER/REPO in the list).

Prints one JSON snapshot in the shape the pane reads (see README, "CI sources"); never prints tokens.
"""
import json, os, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone


def gh(args, repo=None):
    cmd = ["gh", *args] + (["-R", repo] if repo else [])
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args[:2])}{' ' + repo if repo else ''}: {(r.stderr or '').strip()[:160]}")
    return json.loads(r.stdout or "null")


def ts(v):
    return datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp() if v else 0.0


def check_state(rollup):
    states = [(c.get("conclusion") or c.get("state") or c.get("status") or "").upper() for c in rollup or []]
    failing = [c.get("name") or c.get("context") or "?" for c in rollup or []
               if (c.get("conclusion") or c.get("state") or "").upper() in ("FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED")]
    if failing:
        return "red", failing
    if any(s in ("IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED", "EXPECTED") for s in states):
        return "building", []
    if states and all(s in ("SUCCESS", "NEUTRAL", "SKIPPED", "COMPLETED") for s in states):
        return "green", []
    return "queued", []


def repo_snapshot(repo, hours):
    now = time.time()
    prs = []
    for p in gh(["pr", "list", "--state", "open", "--limit", "50", "--json",
                 "number,title,isDraft,headRefOid,mergeable,statusCheckRollup,url,createdAt,headRefName"], repo):
        state, failing = check_state(p.get("statusCheckRollup"))
        prs.append({"repo": repo, "number": p["number"], "title": p["title"], "draft": p.get("isDraft", False),
                    "sha": (p.get("headRefOid") or "")[:9], "ci": state, "failing": failing,
                    "detail": p.get("headRefName", ""), "run_id": None, "behind": 0, "has_main": None,
                    "mergeable": p.get("mergeable") or "", "batch": None, "age": now - ts(p.get("createdAt")),
                    "url": p.get("url", "")})
    runs = []
    try:
        got = gh(["run", "list", "--limit", "40", "--json",
                  "databaseId,workflowName,status,conclusion,event,headBranch,headSha,createdAt,updatedAt,url"], repo)
    except RuntimeError:
        got = []
    for r in got:
        created = ts(r.get("createdAt"))
        if now - created > hours * 3600:
            continue
        status = r.get("conclusion") or r.get("status") or ""
        status = {"success": "succeeded", "failure": "failed", "in_progress": "running"}.get(status, status)
        runs.append({"pipeline": f"{repo.split('/')[-1]}: {r.get('workflowName', '')}", "id": str(r.get("databaseId", "")),
                     "status": status, "trigger": r.get("event", ""), "poll": False, "pr": "",
                     "rev": (r.get("headSha") or "")[:9], "branch": r.get("headBranch", ""), "created": created,
                     "seconds": max(0.0, ts(r.get("updatedAt")) - created), "url": r.get("url", "")})
    return prs, runs


def main():
    repos = sys.argv[1:] or [x.strip() for x in os.environ.get("CI_REPOS", "").split(",") if x.strip()]
    hours = float(os.environ.get("CI_HOURS") or 12)
    snap = {"generated": time.time(), "main": "", "prs": [], "runs": [], "errors": []}
    if not repos:
        try:
            repos = [gh(["repo", "view", "--json", "nameWithOwner"])["nameWithOwner"]]
        except Exception as exc:
            snap["errors"].append(f"no repositories set (ciRepos) and none here: {str(exc)[:120]}")
    with ThreadPoolExecutor(6) as ex:
        for repo, fut in [(r, ex.submit(repo_snapshot, r, hours)) for r in repos]:
            try:
                p, r = fut.result()
                snap["prs"] += p; snap["runs"] += r
            except Exception as exc:
                snap["errors"].append(str(exc)[:200])
    snap["runs"].sort(key=lambda r: -r["created"])
    json.dump(snap, sys.stdout)


if __name__ == "__main__":
    main()
