# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Coalesced automatic prompts: the plugin keeps at most one of its own prompts in flight; while one is pending, further notifications are held, de-duplicated and sent as one combined message when it is delivered, so busy sessions no longer stack up queued notices.
- Workstreams pane: separate "Agents" and "Work items" sections.
- View modes: recent, active (hides completed entries) and all; `a` cycles them.
- Review notifications: when a delegate run reaches "needs review", the session is prompted to verify it.
- Per-agent row colours, including gold for Hermes rows.
- Schedules pane (`/schedules`): lists the session's scheduled jobs and the plugin's own refresh timers, and switches each on or off.

## [0.2.0] - 2026-12-17

### Added

- Open questions pane: questions with options (pros/cons), a recommendation per question, and an "accept all recommendations" action that stages the recommended choice for each open question.
- `sensitive` flag on questions; security-sensitive questions are excluded from "accept all" and must be chosen individually.
- Tab badges on the pane tabs (open questions, blocked/failed workstreams, red CI runs).
- Unit tests for the tracker (`ws.py`), the GitHub CI source (`ci_github.py`), and the questions store (`qs.py`).

## [0.1.0] - 2026-12-17

### Added

- Workstreams pane: in-flight workstreams from a local SQLite tracker (`bin/ws.py`) — Claude subagents recorded automatically with mid-run progress and their git worktrees; other agents, PRs, and releases write via `ws.py`.
- CI & PRs pane: reads one JSON snapshot from a configurable command; default GitHub CI source shows open PRs and Actions runs via the GitHub CLI.
