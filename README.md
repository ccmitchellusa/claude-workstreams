# claude-workstreams

Four live panes for [Claude Code](https://claude.com/claude-code), for when several agents and pipelines are working at once.

- **Workstreams** (`/workstreams`): everything in flight, from a small local SQLite tracker.
  - Claude subagents are added automatically when they start. They update with mid-run progress (last tool call, call count) and finish with the first line of their report.
  - Expanding a row shows the git worktrees the agent has touched, each with its current branch.
  - Anything else can write to the tracker with one command: other local agents (Bob, Pi, Paver, your own scripts), PRs, releases, CI runs.
  - Three views, cycled with `a`: **recent** (active items plus those finished in the last `recentHours` hours, the default), **active** (only queued, running, waiting and blocked items — nothing finished) and **all** (the full history).
  - Rows are grouped in two sections: **Agents** (running agents — Claude subagents, Bob, Pi, Hermes, Paver, Codex, Gemini; any `agentKinds` kind) and **Work items** (everything else: PRs, releases, CI runs). An agent's row shows `running <age since it started>` while it runs and `<age> ago` once finished; a work item's row shows `updated <age> ago`.
  - Each row shows the agent's name, colour-coded, plus status, kind, title and age.
  - When a delegate run finishes waiting for review, the session is told with one message listing everything ready.
- **CI & PRs** (`/ci`): open pull requests with their check state, plus recent CI runs.
  - Uses the GitHub CLI by default; any other CI system works through a small adapter command.
  - PRs are ordered by state: building, red, needs rebase, green.
- **Open questions** (`/questions`): questions that agents need answered, each with options, pros and cons, and a recommendation. Pick answers by clicking, then send them all into the session at once.
- **Schedules** (`/schedules`): this session's scheduled jobs and the plugin's own refresh timers, each switchable on or off.

A status line under the prompt sums the first three up, for example `workstreams: 3 running · CI: 2 running · 1 red · questions: 2 new`. Each open pane's tab also carries a badge when something needs you: `Workstreams ⛔N` (blocked or failed), `CI & PRs ✗N` (red PRs), `Open questions ❗N` (unseen questions).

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

Open a pane with `/workstreams`, `/ci`, `/questions` or `/schedules`. Press **ctrl+x tab** (or click) to move focus into a pane, then use the arrow keys and **Enter**.

| Key | Workstreams pane | CI & PRs pane | Open questions pane |
|---|---|---|---|
| Enter or click on a row | expand or collapse its details | expand or collapse its details | expand or collapse the question |
| `a` | cycle the view: recent → active → all | | accept all recommendations |
| `q` | | show or hide PRs with no CI yet | |
| `s` | | | send the staged answers |
| `r` | refresh now | refresh now | refresh now |

The Workstreams and Open questions panes refresh every 5 seconds. The CI pane refreshes every 60 seconds by default (`ciRefreshSeconds`).

## Schedules

The Schedules pane (`/schedules`) has two lists:

- **Scheduled jobs (this session)**: the jobs the session has scheduled (read through the `CronList` tool), each with its human-readable schedule, next run time and the start of its prompt. Jobs are session-only: they exist only in the running session and are gone when it ends.
- **Plugin timers**: this plugin's own refresh timers (Workstreams refresh, CI & PRs refresh, Questions refresh).

Press a row to switch it. Turning a timer off stops that refresh until you turn it back on (a pane can still be refreshed by hand with `r`); this lasts for the session. Disabling a job saves its definition (schedule, prompt, recurring or one-shot) in the plugin's store and deletes the job; it stays listed as off. Enabling it creates the job again from the saved definition, with a new id. The pane refreshes every 30 seconds, or with `r`.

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
- **`--agent`** names who is doing the work. `Claude`, `Bob`, `Pi`, `Paver`, `Hermes` (gold), `Codex` and `Gemini` get a colour; any other name is drawn plain.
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

### Review notifications

When a run by a delegate agent changes to `waiting` with a detail starting `needs review` — the convention for a finished run that someone should check — the plugin tells the session: it submits one message listing every run waiting for review, sent as the plugin (not as you) 10 seconds after the first one arrives, so several runs finishing together are announced together. The session can then review the results and mark the runs done in the tracker.

Plugin prompts are delivered only when the session is idle, so a busy session (scheduled prompts, your own messages) could otherwise leave several notifications queued at once, stacking up "needs review" notices. The plugin keeps at most one automatic prompt in flight: while one is pending, further notifications are held and de-duplicated, and sent as one combined message once the pending one is delivered (the plugin recognises its own prompts via the `prompt.submit` hook). Prompts you submit yourself are never held or combined.

- `reviewNotify` (default `true`) turns the notifications off entirely.
- `reviewAgents` (default `Bob,Pi,Hermes,Paver`) is the comma-separated list of agent names to watch; runs by any other agent do not notify. Empty matches no agents.

## Questions

The Open questions pane shows questions that agents or scripts have put in `bin/qs.py`, a single-file SQLite store. Its default database is `~/.local/share/workstreams/questions.db`; set the `questionsDb` option or `$QS_DB` to use another.

An agent (or you) adds questions from a JSON file holding one question or a list of them:

```json
[
  {
    "id": "db-choice",
    "title": "Which database for the cache?",
    "context": "The cache needs to survive restarts and be shared by two workers.",
    "workstream": "release-1.4",
    "options": [
      { "label": "SQLite", "summary": "A local file.", "pros": ["no new service"], "cons": ["single host only"] },
      { "label": "Redis", "summary": "A shared server.", "pros": ["shared across hosts"], "cons": ["one more service to run"] }
    ],
    "recommended": "SQLite",
    "links": ["https://github.com/acme/app/issues/42"],
    "sensitive": false
  }
]
```

```sh
QS=~/.claude/plugins/…/workstreams/bin/qs.py   # or a copy anywhere on your PATH

python3 $QS ask questions.json        # add or replace; ids are stable, so asking again resets the question
python3 $QS list                      # or: list --json, list --all
python3 $QS stage --id db-choice --choice SQLite [--note "text"]
python3 $QS unstage --id db-choice
python3 $QS sent --ids db-choice,other-id
python3 $QS close --id db-choice [--answer "decided elsewhere"]
```

- **Fields:** `id` and `title` are required. `recommended` must be one of the option labels. `context`, `workstream`, `links` and the option `summary`, `pros` and `cons` are optional.
- **Rows:** a red bold `!` marks a question you have not seen yet; it turns into a yellow `?` once the pane is focused or the question is expanded. A chosen answer shows as `● choice`.
- **Expanded question:** each option is a button, with its summary, pros (green `+`) and cons (red `−`). The recommended option is highlighted with `★ recommended`. The input below the options takes "Other answer or a note…". Choosing an option or submitting the input only *stages* the answer; `clear my choice` undoes it.
- **Sending:** `s` sends all staged answers into the session as one message from you, then marks them answered. `a` first stages the recommendation for every open question that has one, then sends. `r` refreshes now.
- **Sensitive questions:** set `"sensitive": true` for anything security-sensitive or irreversible. These show a 🔒 and a red note, are skipped by `a` (accept all), and are labelled `[sensitive, chosen individually]` in the message, so each one needs its own choice.
- **Never put secrets** in questions.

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
| `questionsDb` | empty (`~/.local/share/workstreams/questions.db`) | SQLite file for the open questions |
| `recentHours` | 6 | how long finished items stay in the recent view |
| `ciRepos` | empty (current folder's repository) | `OWNER/REPO` list for the GitHub source |
| `ciCommand` | empty (bundled GitHub source) | your own CI snapshot command |
| `ciRefreshSeconds` | 60 | CI refresh interval, at least 15 |
| `reviewNotify` | `true` | tell the session when a delegate run finishes waiting for review |
| `reviewAgents` | `Bob,Pi,Hermes,Paver` | comma-separated agent names whose runs waiting for review notify; empty matches no agents |
| `agentKinds` | `subagent,bob,pi,hermes,paver,codex,gemini` | comma-separated workstream kinds shown in the Agents section; everything else is a work item |

## Tests

The Python tools are covered by stdlib-only unit tests: `python3 -m unittest discover -s tests`.

## Security and privacy

- **Everything stays local.** The tracker is a file on your machine. The CI pane only runs the command you configure, which by default reads from GitHub through your own `gh` sign-in.
- **The Workstreams and CI & PRs panes never start, merge, cancel or change anything.** They are read-only views. The Open questions pane only writes to its own question file, and sends your chosen answers into the session when you press send.
- **Subagent progress** records the tool name, a short hint of its first argument (secret-looking values masked) and the git checkouts touched. Nothing is sent anywhere.

## License

MIT
