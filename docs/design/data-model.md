# Data model and database rules

Status: task description for slice 1, task 3. Draft for review. Stack-neutral: it describes tables and rules, not
the library used to reach them.

Read [overview.md](overview.md) first. "The app" means this project.

## 1. What this task delivers

1. The SQLite schema below, as numbered migrations.
2. Every rule in section 4 marked "database" enforced by the schema itself, with one test per rule that tries to
   break it and expects the database to refuse.
3. A thin data-access layer: one module per table group, no business logic.
4. A short note for every deviation from this document, with the reason.

Not in this task: the deciding functions (task 4), the engine loop (task 5), sign-in details (task 7).

## 2. Ground rules

- **One row per agent run.** A run row is never re-used for another step. History is rows, not overwritten fields.
- **Current state is stored once.** A card has one `stage`. A run has one `state`. Nothing is derived by reading a log.
- **The log is a record, not a source.** `event` and `run_transition` are append-only. No code path reads them to
  find out what to do next.
- **Order by sequence, not by clock.** Every "what happened first" question is answered by an integer key that only
  grows. Clock times are for display and for durations.
- **Times** are UTC milliseconds as integers. A duration is never negative: if two clock values disagree, store 0.
- **Enumerations** are `CHECK` constraints, so an unknown value cannot be stored.
- **Foreign keys are on** and `RESTRICT` by default. Nothing is deleted in normal use; rows are closed or archived.

## 3. Tables

Columns are listed without the obvious `id` (integer primary key) and `created_at`.

### 3.1 Work

| Table | Columns | Notes |
|---|---|---|
| `project` | `name`, `repo` (owner/name), `default_branch`, `enabled` | One per repository. |
| `card` | `project_id`, `source` (`github`), `source_key` (issue number), `title`, `url`, `external_url`, `size`, `risk`, `order_key`, `stage`, `stage_since`, `hold`, `hold_reason`, `pr_number`, `head_sha`, `closed_at` | The task as the app sees it. Text stays in GitHub; only what orchestration needs is copied. |
| `card_dependency` | `card_id`, `depends_on_card_id`, `waived_at` | A card starts only when every card it depends on is done. `waived_at`: the owner removed a dropped dependency (rule 21). |
| `batch` | `project_id`, `name`, `state`, `parallel_limit`, `started_at`, `finished_at` | A set of cards started together. |
| `batch_card` | `batch_id`, `card_id`, `position`, `state` | Membership and order. |

`card.stage` is one of `up_next`, `working`, `review`, `fix`, `gate`, `merge`, `done`, `dropped`.
`card.hold` is one of `none`, `owner`, `blocked`. A hold is independent of the stage.
`batch.state` is one of `draft`, `running`, `paused`, `done`, `stopped`.
`batch_card.state` is one of `queued`, `active`, `finished`, `removed`.

### 3.2 Runs

| Table | Columns | Notes |
|---|---|---|
| `run` | `card_id`, `kind`, `attempt`, `parent_run_id`, `host_id`, `runtime`, `model`, `effort`, `launch_key`, `external_ref`, `state`, `base_sha`, `head_sha`, `started_at`, `ended_at`, `deadline_at`, `cancel_requested_at`, `nudges`, `result`, `error_class`, `tokens_in`, `tokens_out`, `cost` | One row per agent run. `result` holds what the agent reported: pull request, verdict, summary. |
| `run_transition` | `run_id`, `from_state`, `to_state`, `at`, `cause` | Append-only. One row per state change. |
| `run_observation` | `run_id`, `observation_id`, `created_at` | Append-only. Every runtime observation the engine consumed for a run (rule 23). |
| `review_finding` | `run_id`, `severity`, `title`, `location`, `fixed_by_run_id` | What a reviewer found. |
| `stage_interval` | `card_id`, `stage`, `waiting_on`, `entered_at`, `left_at` | How long a card spent where, and what it waited for. |

`run.kind` is one of `work`, `review`, `fix`, `gate`, `merge`, `triage`.
`run.state` is one of `reserved`, `starting`, `running`, `unknown`, `succeeded`, `failed`, `cancelled`.
The first four are **open** states; the last three are **closed**.
`stage_interval.waiting_on` is one of `agent`, `slot`, `dependency`, `owner`, `gate`, `merge`, `nothing`.

`launch_key` is created when the run is reserved, before anything is sent. It is the key the agent runtime uses to
recognise a repeated request. It is built from the installation's own id (a `setting`), the card, the kind and the
attempt number. A retry after a definite failure is a **new run row** with the next attempt number and a new key.

`nudges` counts the reminders sent to an agent that stopped without a report. `cancel_requested_at` is set when a
cancel was asked for and not yet confirmed. Both are explained in [engine.md](engine.md).

`unknown` means: a start was sent and the answer was unclear. The run keeps its slot until a look-up at the runtime
settles it.

### 3.3 Servers and slots

| Table | Columns | Notes |
|---|---|---|
| `host` | `name`, `enabled`, `state` | A server that can run agents. |
| `host_slot` | `host_id`, `role`, `slot_no`, `retired_at` | One row per slot ever created. `role` is `worker`, `reviewer` or `gate`. |
| `slot_lease` | `host_slot_id`, `run_id`, `acquired_at`, `released_at` | Which run holds which slot. |

Capacity is the number of `host_slot` rows that are not retired. Lowering capacity marks the slot row retired (`retired_at`) and keeps it, because released leases still
reference it. The database refuses to retire a slot while a lease on it is open, and a retired slot is not granted. This is how "never more runs than slots" becomes a database rule instead of a count in code.

### 3.4 Outside actions and people

| Table | Columns | Notes |
|---|---|---|
| `outbox` | `kind`, `dedupe_key`, `payload`, `state`, `attempts`, `next_attempt_at`, `run_id`, `card_id`, `sent_at`, `last_error` | Every outside action, written in the same transaction as the change that causes it. |
| `needs_owner` | `card_id`, `batch_id`, `kind`, `reason`, `recommended_action`, `options`, `cause_event_id`, `opened_at`, `resolved_at`, `resolution`, `resolved_by`, `run_id`, `dependency_ids`, `outbox_id` | One row per decision asked of a person. It belongs to a card or to a batch, never to both. `run_id`: the run it is about (rule 22). `dependency_ids`: for `blocked`, the dropped dependencies it asks about (rule 21). `outbox_id` binds a label review to its exact outbox action. |
| `owner_action` | `user_id`, `kind`, `card_id`, `needs_owner_id`, `at`, `detail` | Every manual step, for the "your time per card" figure. |
| `event` | `at`, `kind`, `card_id`, `run_id`, `actor`, `data` | Append-only audit record. |

`outbox.kind` is one of `launch`, `send`, `cancel`, `alert`, `comment`, `label`, `merge`.
`outbox.state` is one of `pending`, `sending`, `sent`, `unknown`, `failed`, `cancelled`.
An alert's `dedupe_key` is built from the `needs_owner` row it belongs to, so a second incident on the same card is
a second alert.

### 3.5 Settings

| Table | Columns | Notes |
|---|---|---|
| `setting` | `key`, `value`, `updated_at`, `updated_by` | Everything that is not a start-up setting. |
| `secret` | `name`, `ciphertext`, `nonce`, `key_version`, `updated_at`, `updated_by` | Write-only from the UI. Never returned by any query used for the UI. |
| `audit` | `at`, `user_id`, `action`, `target`, `detail` | Every change to settings, secrets, servers and roles. |
| `user`, `session` | defined in task 7 | Named here so foreign keys have a target. |

### 3.6 Later slices

`forecast`, `host_sample` and `host_inventory` arrive with slices 2 and 3. Do not create them now.

## 4. Rules and where each one is enforced

"Database" means a constraint, index or trigger; no code path can break it. "Function" means the deciding
functions of task 4, which are the only writers of that field.

| No. | Rule | Enforced by |
|---|---|---|
| 1 | A card has at most one open run. | Database: unique index on `run(card_id)` where the state is open |
| 2 | A launch key is used once. | Database: unique index on `run(launch_key)` |
| 3 | An open run always has a deadline. | Database: `CHECK` that `deadline_at` is set while the state is open |
| 4 | A closed run has an end time, not before its start. | Database: `CHECK` |
| 5 | A slot holds at most one run; a run holds at most one slot. | Database: unique index on `slot_lease(host_slot_id)` where `released_at` is null, and on `slot_lease(run_id)` where `released_at` is null |
| 6 | Capacity cannot drop below what is in use. | Database: trigger refuses setting `retired_at` while a lease on the slot is open, and refuses a lease on a retired slot |
| 7 | An open run of kind work, review, fix or gate holds a slot. | Function, checked by a test that walks all states |
| 8 | One card per task, and one card per pull request, within a project. | Database: unique index on `card(project_id, source, source_key)`, and on `card(project_id, pr_number)` where it is set |
| 9 | A card is in at most one batch that is not finished. | Database: unique index on `batch_card(card_id)` where the state is `queued` or `active` |
| 10 | Positions in a batch are unique. | Database: unique index on `batch_card(batch_id, position)` where the state is not `removed` |
| 11 | A batch only holds cards of its own project. | Database: `batch_card` carries `project_id` and references both `batch(id, project_id)` and `card(id, project_id)` |
| 12 | A card does not depend on itself. | Database: `CHECK`; longer cycles are refused by the function |
| 13 | A card has exactly one open stage interval. | Database: unique index allows at most one. The function creates and replaces it in the transaction that writes the card, and a test checks that one exists |
| 14 | Log tables are never changed or deleted. | Database: triggers on `event` and `run_transition` |
| 15 | An outside action is recorded once. | Database: unique index on `outbox(dedupe_key)` |
| 16 | One "needs you" entry per cause, and one open entry per kind for a card or a batch. Report application failures have one entry per run. An entry names a card or a batch, not both. | Database: unique indexes on cause, open card or batch and kind, and run for report application failures. A `CHECK` requires a card or batch. |
| 17 | Amounts are never negative. | Database: `CHECK` on tokens, cost, attempts, limits and positions |
| 18 | A stage or state value is always a known one. | Database: `CHECK` on every enumeration |
| 19 | Every change of `card.stage` or `run.state` writes its log row. | Function: one writer per field, in one transaction; verified by a test that compares the tables after random sequences |
| 20 | A batch is `done` exactly when every card in it is finished or removed. | Function; a finished batch refuses new cards (database: trigger on `batch_card` insert) |
| 21 | A waived dependency stays waived and no longer blocks its card. The engine reads `waived_at`, never the decision in the log. A `blocked` entry names the dependencies it asks about (`dependency_ids`); "remove the dependency" waives exactly those. | Database: trigger refuses changing a set `waived_at`, `CHECK` it is not before `created_at`; `dependency_ids` is a JSON array of dependencies of the entry's own card, only on `blocked`, never changed (triggers on insert, migration 5; on update of `card_id`, `kind` or `dependency_ids`, also `UPDATE OR REPLACE`, migration 6) |
| 22 | An entry's `run_id` is a run of the entry's own card and never changes. An owner grant counts for that run's kind, in that run's step. | Database: triggers on `needs_owner` insert and on update of `run_id` or `card_id` (migration 5); the counting is the engine's |
| 23 | Every observation id the engine consumed for a run is kept once, so a replayed one changes nothing. | Database: unique `(run_id, observation_id)`, append-only triggers; migration 5 copies each run's existing `last_observation_id`; function: every write of `run.last_observation_id` also writes `run_observation` |

## 5. Indexes for reading

Only what the Now screen and the engine need in slice 1:

- `card(project_id, stage)`, `card(stage, order_key)`
- `run(card_id, id)`, `run(state, deadline_at)`
- `outbox(state, next_attempt_at)`
- `needs_owner(resolved_at)` where it is null
- `stage_interval(card_id, entered_at)`

## 6. Acceptance checks

1. A fresh database is created by the migrations alone, and created again from an exported copy.
2. For each rule 1 to 18 enforced in the database (not rule 7, which the function enforces) and the trigger of rule 20: a test performs the forbidden write through raw SQL and the
   database refuses it.
3. A test inserts 10,000 random valid changes through the data-access layer and then verifies rules 7, 19 and 20.
4. No query in the data-access layer reads `event` or `run_transition` except the two that list history for display.
5. Opening the migrated database takes less than 5 ms on the development machine (measured, reported).
6. The names of this project and of any private system do not appear (`node scripts/dev/brand.mjs --check`).

## 7. Open points for the builder to settle and report

- Whether `card.hold` needs a third reason beyond `owner` and `blocked`.
- Whether `result` on `run` should be split into columns once the first real reports exist.
- The library used to reach SQLite. Measure start-up cost before choosing.
