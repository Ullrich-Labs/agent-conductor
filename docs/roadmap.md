# Roadmap

Three slices. Each slice is used on real work before the next one starts.

## Slice 1: Foundation

Content:

- Data model: runs, stage times, settings and keys.
- Engine loop with the outbox.
- Agent runtime interface with the T3 Code adapter.
- Agents report their results (pull request, verdict, findings).
- Sign-in for everything.
- One snapshot request plus small live changes for the UI.
- The Now screen with the card drawer.
- Settings for connections, projects and servers.
- Tasks from GitHub Issues, with a link field per card for other systems.

Done when: one real batch runs from start to review to fix without anyone asking an agent for status.

## Slice 2: Own the pipeline

Content:

- The core runs the test gate on the exact commit.
- Merge train: one card at a time, in order, through GitHub.
- Publish accepted review summaries in the pull request conversation, with optional native GitHub approvals for the exact reviewed head.
- A deadline on every wait.
- Servers read over SSH: load, disk, worktrees, branches, containers. See the [read-only inventory](operations/ssh-inventory.md).
- Cleanup proposals that the owner approves. See the [worktree and branch preview](operations/cleanup-preview.md).
- Deploy windows.

Done when: a batch merges with no agent pushing to the main branch, and no card can stall without a "Needs you"
entry.

## Slice 3: Learn

Content:

- The Insights screen.
- Forecasts from measured durations, with the forecast error shown.
- Routing suggestions by model, thinking level and server.
- A weekly report.
- Test-failure triage by a language model, in a fresh context each time.
- A second agent runtime: Claude Code and Codex on the command line over SSH.
- Alert channel: owner alerts for "Needs you" entries reach the owner reliably (issue #27).

Done when: the forecast error is shown and falls, and a second person runs a batch on their own machine.

## Before slice 1

- The name is a working title (see `config/brand.json`).
- A short trial on the real deployment target: build, run, back up, restore.
