# claude-workstreams

Two live panes for [Claude Code](https://claude.com/claude-code), for when several agents and pipelines are working at once.

- **Workstreams** (`/workstreams`): everything in flight, from a small local SQLite tracker.
  - Claude subagents are added automatically when they start. They update with mid-run progress (last tool call, call count) and finish with the first line of their report.
  - Expanding a row shows the git worktrees the agent has touched, each with its current branch.
  - Anything else can write to the tracker with one command: other local agents (Bob, Pi, Paver, your own scripts), PRs, releases, CI runs.
  - Each row shows the agent's name, colour-coded, plus status, kind, title and age.
- **CI & PRs** (`/ci`): open pull requests with their check state, plus recent CI runs.
  - Uses the GitHub CLI by default; any other CI system works through a small adapter command.
  - PRs are ordered by state: building, red, needs rebase, green.

A status line under the prompt sums both up, for example `workstreams: 3 running · CI: 2 running · 1 red`.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install workstreams --marketplace ccmitchellusa/claude-workstreams
```

Answer `y` to add the marketplace, then choose a scope (user scope loads it in every session).

From a shell:

```
claude plugin install workstreams --marketplace ccmitchellusa/claude-workstreams
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `ccmitchellusa/claude-workstreams`, then **Add plugin**.

**Requirements:**
- `python3` (3.9 or later, standard library only);
- for the default CI source, the [GitHub CLI](https://cli.github.com) (`gh`), signed in.

## Using the panes

Open a pane with `/workstreams` or `/ci`. Press **ctrl+x tab** (or click) to move focus into a pane, then use the arrow keys and **Enter**.

| Key | Workstreams pane | CI & PRs pane |
|---|---|---|
| Enter or click on a row | expand or collapse its details | expand or collapse its details |
| `a` | recent only, or all history | |
| `q` | | show or hide PRs with no CI yet |
| `r` | refresh now | refresh now |

The Workstreams pane refreshes every 5 seconds. The CI pane refreshes every 60 seconds by default (`ciRefreshSeconds`).

## The tracker

The tracker is `bin/ws.py`, a single-file SQLite store. Its default database is `~/.local/share/workstreams/workstreams.db`; set the `trackerDb` option or `$WS_DB` to use another.

Write to it from anything:

```sh
WS=~/.claude/plugins/…/workstreams/bin/ws.py   # or a copy anywhere on your PATH

python3 $WS upsert --id release:v1.4.0 --agent Human --kind release --status running \
  --title "Cut v1.4.0" --link https://github.com/acme/app/releases --workspace ~/src/app
python3 $WS upsert --id release:v1.4.0 --detail "tagged; deploying to staging"
python3 $WS done   --id release:v1.4.0 --status done --detail "staging verified"
python3 $WS list            # or: list --json, list --all
python3 $WS prune --days 14
```

- **Statuses:** `queued`, `running`, `waiting`, `blocked` (active); `done`, `failed`, `cancelled` (finished).
- **`--agent`** names who is doing the work. `Claude`, `Bob`, `Pi`, `Paver`, `Codex` and `Gemini` get a colour; any other name is drawn plain.
- **`--workspace`** takes any path inside a git checkout or worktree. It is stored as the checkout's top folder, and the pane shows that worktree's current branch.
- **`--link`** adds a link: URLs are clickable, and anything else (such as a run folder) is shown as text.
- **Never put secrets** in titles, details or links. Tool-call hints in subagent progress mask anything that looks like `token=…`, `api_key=…`, `password=…` or `bearer …`.

### Other local agents

A launcher script for another agent (a headless CLI agent, or a model behind any OpenAI-compatible endpoint such as Ollama) only needs three calls:
- `upsert … --status running` when it starts;
- an `upsert … --detail "<progress>"` every 30 seconds or so, for example from its streamed JSON;
- `done` when it finishes.

```sh
id="pi:$(date +%s)"
python3 $WS upsert --id "$id" --agent Pi --kind pi --status running --title "Fix flaky test" --workspace "$PWD"
( while sleep 30; do python3 $WS upsert --id "$id" --detail "$(tail -c 200 run.log | tr '\n' ' ')"; done ) & mon=$!
pi -p "…" > run.log 2>&1 && st=done || st=failed
kill $mon; python3 $WS done --id "$id" --status $st
```

## CI sources

The CI pane runs one command that prints one JSON snapshot.
- **The default** is `bin/ci_github.py`. Through `gh`, it reads the open PRs and GitHub Actions runs of the repositories in `ciRepos` (comma-separated `OWNER/REPO`), or of the current folder's repository. GitHub Enterprise works through `gh`'s own host settings.
- **Any other CI** (Jenkins, GitLab, Tekton, Buildkite, a team's own queue tool): set `ciCommand` to a command that prints:

```json
{
  "generated": 1767225600,
  "main": "abc1234",
  "errors": [],
  "prs": [
    { "repo": "acme/app", "number": 42, "title": "Fix login", "draft": false, "sha": "abc1234",
      "ci": "building | red | green | queued | REBASE NEEDED", "failing": ["unit-tests"],
      "detail": "run 7 running", "run_id": null, "behind": 0, "has_main": true,
      "mergeable": "MERGEABLE", "batch": null, "age": 3600, "url": "https://…/pull/42" }
  ],
  "runs": [
    { "pipeline": "pr-checks", "id": "7", "status": "running | succeeded | failed | cancelled",
      "trigger": "manual", "poll": false, "pr": "42", "rev": "abc1234", "branch": "fix/login",
      "created": 1767225000, "seconds": 300, "url": "https://…/runs/7" }
  ]
}
```

All times are Unix seconds. `main`, `repo`, `batch`, `behind` and `has_main` are optional. The command runs with `sh -c`, with `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` set. It should be **read-only** and finish within two minutes.

## Options

Set these in `/config` (or under `pluginConfigs.workstreams.options` in settings.json):

| Option | Default | Meaning |
|---|---|---|
| `trackerDb` | empty (`~/.local/share/workstreams/workstreams.db`) | SQLite file for the tracker |
| `recentHours` | 6 | how long finished items stay in the default view |
| `ciRepos` | empty (current folder's repository) | `OWNER/REPO` list for the GitHub source |
| `ciCommand` | empty (bundled GitHub source) | your own CI snapshot command |
| `ciRefreshSeconds` | 60 | CI refresh interval, at least 15 |

## Tests

The Python tools are covered by stdlib-only unit tests: `python3 -m unittest discover -s tests`.

## Security and privacy

- **Everything stays local.** The tracker is a file on your machine. The CI pane only runs the command you configure, which by default reads from GitHub through your own `gh` sign-in.
- **The panes never start, merge, cancel or change anything.** Both are read-only views.
- **Subagent progress** records the tool name, a short hint of its first argument (secret-looking values masked) and the git checkouts touched. Nothing is sent anywhere.

## License

MIT
