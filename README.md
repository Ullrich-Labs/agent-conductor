# agent-conductor

**A control room for coding agents on your own servers.**

> **Status: design phase. There is no code to run yet.**
> This repository holds the design, a clickable UI draft and the roadmap. Building starts with slice 1 of the
> [roadmap](docs/roadmap.md).

![The Now screen of the UI draft](docs/design/screenshots/now.png)

## The problem

Running several coding agents on several machines turns you into the dispatcher:

- You keep asking agents for status, timelines and diagnostics.
- You guess which server has room and which model to use.
- A stalled run stays stalled until you notice it.
- Agents review and merge on their own word.
- Nothing is recorded, so next week you guess again.

## What this will do

- **Dispatch.** Take tasks from GitHub Issues and start them on free slots of your own servers. A second agent
  on another server reviews the work; fix rounds go back to the first agent.
- **Own the pipeline.** Run the full test gate on the exact commit and merge in order. No merge on an agent's word.
- **No silent stalls.** Every wait has a deadline. It ends in progress or in a "Needs you" entry with a phone alert.
- **Facts, not guesses.** Record every agent run: model, thinking level, server, duration, tokens, cost and review
  findings. Forecast from measured durations and show how far off the forecast was.
- **Know your servers.** Slots, load, disk, worktrees, branches and containers per server, with cleanup proposals
  that you approve.
- **Settings in the UI.** Connections, keys (encrypted and write-only), projects, servers and routing rules, with a
  test button for each connection.

It is one process with one SQLite file, on your own machine. No cloud service.

## The UI in three screens

| Screen | For |
|---|---|
| **Now** | What needs you, what is running, what is next, and how the servers are doing. Fits one screen. |
| **Insights** | Where time goes, which model and thinking level work best, how the servers are used. |
| **Settings** | Connections, projects, servers, rules, cleanup and the activity log. |

- Clickable draft: download [docs/design/ui-draft.html](docs/design/ui-draft.html) and open it in a browser. It
  uses invented sample data.
- Pictures: [card detail](docs/design/screenshots/card.png), [Insights](docs/design/screenshots/insights.png),
  [Settings](docs/design/screenshots/settings.png).

## Architecture

![Prototype and production design](docs/design/screenshots/architecture.png)

- One engine loop, woken by every event, with a slow safety check.
- One function decides the next step for a card; one row per agent run.
- Every outside action is recorded before it is sent, and an unclear delivery is checked before any retry.
- Agent tools sit behind one small interface. [T3 Code](https://github.com/pingdotgg/t3code) comes first; Claude
  Code and Codex over SSH follow.
- Servers are read over SSH. Nothing has to be installed on them.

More: [design overview](docs/design/overview.md), [decisions](docs/decisions.md).

## Roadmap

| Slice | Content | Done when |
|---|---|---|
| 1. Foundation | Data model, engine, T3 Code adapter, sign-in, the Now screen, settings | One real batch runs from start to review to fix without anyone asking for status |
| 2. Own the pipeline | Test gate and ordered merging by the core, deadlines on every wait, server data, cleanup | A batch merges with no agent pushing to the main branch |
| 3. Learn | Insights, forecasts from measured data, routing suggestions, a second agent tool | The forecast error is shown and falls |

Details: [docs/roadmap.md](docs/roadmap.md).

## Background

A private prototype ran the core loop (start, review, fix rounds) on real work. It proved the idea and showed what
has to change. This repository is the clean rewrite; the lessons are in the
[design overview](docs/design/overview.md).

## The name

The name is a working title. It is written in one place, [config/brand.json](config/brand.json).
`node scripts/dev/brand.mjs` renders it into the files that show it, and `node scripts/dev/brand.mjs --check`
fails if the name appears in any other file or file name. Screenshots are taken with the name hidden.

## Licence

[Apache-2.0](LICENSE).

<!-- Rendered by scripts/dev/brand.mjs from README.md.tmpl. Edit the .tmpl file, not this one. -->
