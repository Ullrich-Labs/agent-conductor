# Design overview

Status: slice 1 provides the foundation. Later slices are described in the roadmap.

"The app" below means this project. Its name lives in `config/brand.json`.

## 1. Goal

Get more work done by coding agents on your own servers, with less watching, asking and manual steps.

The app answers four questions without anyone asking an agent:

1. What is going on now, and does anything need me?
2. What is next, and when will the batch be done?
3. Are my servers used well, and what should be cleaned up?
4. Which model, thinking level and server work best for which kind of task?

Not goals: a task tracker (tasks stay in GitHub Issues), a hosted service, a replacement for the agent tools.

## 2. What the prototype taught us

A private prototype ran the loop "start an agent, have a second agent review, run fix rounds" on real work.

Worth keeping:

- A plain program, with no language model in the loop, can dispatch, review and run fix rounds.
- Starting an agent exactly once is solvable: reserve the slot and store a unique key before calling out, tell a
  definite failure from an unclear one, and look for an existing agent run before any retry.
- Separate slots for reviewers, and a reviewer on a different server than the worker.
- Phone alerts with de-duplication and retry.

What has to change:

| Lesson | Consequence for this design |
|---|---|
| Facts were guessed by polling (is the run finished, which pull request belongs to which task, what did the reviewer decide). Most defects came from these guesses. | Agents report facts. Polling stays only as a slow cross-check. |
| State lived in four places, and one database row per task was re-used for every step. | One row per agent run, one stage per card, one function that decides the next step. |
| The reviewing agent ran the tests and merged by itself. | The core runs the test gate on the exact commit and merges in order. |
| Some waits never ended, so work could stall in silence. | Every wait has a deadline that ends in progress or in a "Needs you" entry. |
| Run durations, tokens and cost were not recorded. | Every run is a recorded fact. Forecasts and suggestions come from those facts. |
| A permanent chat thread with a language model "watched" events. It replied to each one and never acted. | No permanent thread. Judgement is asked for on demand, in a fresh context. |
| Almost every setting lived in a file on the server. | A handful of start-up settings. Everything else is edited in the UI. |
| In the fix history, the same rule was written as separate checks in several places. | Each rule is enforced once: in the database where possible, otherwise in the one deciding function. |

## 3. Principles

1. **The core decides, agents report.** No step depends on trusting an agent's summary.
2. **Every wait ends.** A deadline turns silence into progress or into a clear request to the owner.
3. **One place per rule.** State changes go through one function. Simple rules are database constraints.
4. **Record first, then act.** Every outside action is written down before it is sent. An unclear delivery is
   checked before any retry.
5. **Record facts as they happen.** Learning needs data; data cannot be rebuilt later.
6. **Decisions first on screen.** Logs, IDs and configuration are one click away, never on the home screen.
7. **Small and local.** One process, one SQLite file, your own machines.
8. **Private by default.** Sign-in for everything. Keys are encrypted and can be replaced but not read back.

## 4. Building blocks

| Block | Job |
|---|---|
| Engine loop | Woken by every event; a slow safety check catches anything missed. |
| Card state machine | One pure function: given a card, its runs and the time, return the next step. |
| Scheduler | Server slots as explicit leases. Fix rounds go before new cards. |
| Outbox | Records each outside action (start an agent, send an alert, merge) before sending it, and checks an unclear delivery before any retry. |
| Agent runtimes | One small interface: start, send, status, result, cancel, list, health. T3 Code first. |
| Gate and merge train (planned) | Runs the full test gate on the exact commit and merges one card at a time. |
| Server collector (planned) | Reads load, disk, worktrees, branches and containers over SSH. Proposes cleanups. |
| Task source | Reads tasks from GitHub Issues and writes status back through a task-source interface. |
| Forecast (planned) | Built from measured durations. Each forecast is stored and compared with the outcome. |
| Settings and keys | Projects, servers, rules and connections in the UI. Keys encrypted, write-only, with a test button. |
| Judgement on demand (planned) | A language model is asked only for test-failure triage and a weekly report. |

## 5. Data

Slice 1 stores these facts in SQLite:

- `run` records each agent run with role, server, model, thinking level and times. The schema
  has fields for tokens and cost. Collecting those measurements is planned.
- `run_transition` and `stage_interval` record run and card state changes and their timing.
- `review_finding` records findings by severity.
- `needs_owner` and `owner_action` record requests for owner decisions and the owner's responses.
- `slot_lease` records which run holds each slot.
- `outbox` records outside actions and their delivery state.
- `setting`, `secret`, and `audit` store configuration, encrypted keys, and audit records.
- The append-only `event` table records what happened. The engine reads current state from
  the tables that own it.

The `host_samples` and `host_inventory` tables are planned for server load and inventory.
The `forecasts` table is planned for predictions and their outcomes.

## 6. Card stages

Five lanes on the board, driven by the pipeline and never moved by hand:

| Lane | Meaning |
|---|---|
| Up next | Ready, not started |
| Working | An agent is writing code |
| Review and fix | A second agent checks; fix rounds go back to the first |
| Gate and merge | Full tests on the exact commit, then merged in order |
| Done today | Merged or deployed today; older cards are under History |

A card can also carry a "Needs you" entry in any lane. It names the decision and the recommended action.

## 7. Security

- Sign-in for every request, including reads. Roles: viewer, operator, admin.
- Requests are accepted only for the app's own host names. This stops a web page from reaching the app through a
  forged address (DNS rebinding). State-changing requests are protected against cross-site submission.
- Standard security headers; no framing by other sites.
- Keys are encrypted at rest and write-only in the UI. Every change is in the audit log.
- The app and its build run as different accounts.

## 8. Testing

- Two functions decide everything: one picks the next step for a card, the other gives cards to free slots. Both
  take plain data and return plain data, so every rule is a short test.
- A card has a small, fixed set of stages and events. A test walks through every combination and checks each
  rule in all of them.
- Rules that came out of the prototype's fix history are kept as tests from day one, for example: never two
  active runs for one step, never more runs than slots, a batch is done exactly when every card is finished.

## 9. The UI

Three screens and one drawer. See the [clickable draft](ui-draft.html) and the [README](../../README.md).
