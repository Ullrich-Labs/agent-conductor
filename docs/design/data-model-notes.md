# Data model: builder notes

Deviations from [data-model.md](data-model.md), one line each with the reason, and the open points of its
section 7. Code: `src/db/` (migrations in `src/db/migrations/`). Tests: `test/db-*.test.ts`.

## Deviations and additions

- **`user` is minimal (id, name, created_at); `session` is not created.** Task 7 defines both; nothing references
  `session` yet, so it arrives with task 7's migration.
- **`event`, `run_transition`, `owner_action` and `audit` have no `created_at`; `at` is their creation time.** A
  second time column on an append-only row would only repeat `at`.
- **`run.last_observation_id` added.** The engine stores the id of the last observation it consumed (engine.md
  section 4, rule E9).
- **`run.started_at` is the time the start was sent.** It is required in `starting`, `running` and `unknown`. A run
  closed straight from `reserved` has none, so rule 4's "not before its start" applies only when it is set.
- **Enumerations the document does not list:** `card.size` (`xs`–`xl`, from the UI draft), `card.risk`
  (`low`, `medium`, `high`), `review_finding.severity` (`blocker`, `major`, `minor`, `nit`), `host.state`
  (`unknown`, `online`, `offline`). Rule 18 asks for a CHECK on every enumeration.
- **Free text instead of an enumeration (a CHECK refuses the empty string):** `needs_owner.kind`, `event.kind`, `owner_action.kind`,
  `run.error_class`, `run.runtime`, `run.model`, `run.effort`. Tasks 4 and 5 own these lists and they will grow. In
  SQLite a changed CHECK needs a table rebuild, so they get one when the lists are settled.
- **`batch.parallel_limit >= 1`, not `>= 0`.** A limit of 0 would stall a running batch silently.
- **`needs_owner.cause_event_id` is required.** Every entry has a cause, so the "one entry per cause" rule always
  applies.
- **`card.source_key` is text, `card.order_key` an integer.** Text keeps other task sources possible. The integer
  sorts within `up_next`.
- **`setting` has a unique `key`.** Migration 1 writes `installation_id` with a random value. A copy of the
  database is the same installation, so its launch keys stay the same. The data-access layer refuses to change it.
- **Migrations are recorded in `schema_migration`.** Opening refuses a database that is newer than the app or whose
  recorded migrations differ. Each migration runs with foreign keys off, which must be set before the transaction.
  It reads the applied versions again under `BEGIN IMMEDIATE`, so concurrent opens apply each migration once. It
  runs `foreign_key_check` before commit, so a migration may rebuild a referenced table. Switching a new file to
  WAL is retried while another connection creates the same file.
- **`transaction()` is synchronous.** Its type refuses an async callback. At run time a returned promise rolls
  back and throws, because writes after an `await` would land outside the transaction. The callback runs in a
  scope (`AsyncLocalStorage`) that ends with the transaction. A connection from `openDatabase` and every
  statement, iterator and session it hands out refuse every method call from code still in an ended scope (after
  an `await`, or in a timer started inside the callback), `close()` included. A returned thenable's own `then` is
  never called. Binary results such as a changeset are returned untouched.
- **An exported copy is made with `VACUUM INTO`** (`exportDatabase`). The copy opens with the same code.
- **Rule 3 is two-way: a closed run has no deadline** (engine.md section 4). Closing a run clears it.
- **Rule 20: "finished batch" means `done` or `stopped`.** The trigger refuses any insert into such a batch and
  refuses re-activating a member. A membership never changes batch or card (leaving and joining are new rows), so
  no update can move a card into a finished batch. Its state only moves forward: `queued` to `active` to
  `finished`, or from `queued` or `active` to `removed`. `finished` and `removed` are final. The random test checks rule 20 like this: `done` or `stopped` means every card is
  finished or removed; `running` or `paused` means at least one card is queued or active. Empty `draft` batches are
  allowed.
- **Rule 19 for cards:** a stage change closes the open `stage_interval`, opens the next one and writes a
  `card.stage` event. A change of `waiting_on` within a stage opens a new interval without an event.
- **Extra database guards beyond section 4:**
  - Runs: a closed run never reopens; card, kind, attempt and launch key never change; `(card, kind, attempt)` is
    unique.
  - Slots: a slot retirement is final, and a lease can only be released, once.
  - Logs: `audit` is append-only like `event` and `run_transition`.
  - No row of any table is deleted ("nothing is deleted in normal use"). Every table has a delete guard and a guard
    against an insert that reuses an existing id. `openDatabase` turns `recursive_triggers` on, so the delete
    behind `INSERT OR REPLACE` and `UPDATE OR REPLACE` also meets the delete guard. A connection without that
    setting is still refused a REPLACE on an existing id, but not one on another unique index. Future retention
    needs a migration that relaxes the guard.
  - Every id is positive (`CHECK (id > 0)`). SQLite shows a trigger `NEW.id = -1` for an insert without an id, so a
    row with id -1 would otherwise block every automatic id.
  - Trigger conditions are NULL-safe: `UPDATE OR REPLACE ... SET x = NULL` swaps in the column default only
    after the triggers have run.
  - Rows stay consistent: `closed_at` is set exactly while a card is `done` or `dropped`; `hold_reason` is set
    only while a card is held; a "needs you" entry has a resolution exactly when it is resolved; batch start and
    finish times follow the state.
  - Values: JSON columns must hold valid JSON; commit ids are 40 or 64 lowercase hex characters; all tables are
    `STRICT`.
- **The data-access layer handles the clock and the slot release.** It stamps the clock rules: end, release,
  finish and resolve times are raised to their start when the clock went back, so no duration is negative. Closing
  a run releases its slot lease in the same transaction (engine.md section 4), which supports rule 7.
- **`created_at` has no database default.** Callers pass the time, so tests and the engine control the clock.
- **Extra indexes:** `event(card_id, id)` for card history; `run_transition(run_id, id)`; lookups on
  `slot_lease(run_id)`, `card_dependency(depends_on_card_id)`, `review_finding(run_id)` and `owner_action(card_id)`.
- **Gate:** the test script names the test files, because Node 22 does not find `.ts` tests by default. Type checks
  cover the tests. CI runs on Node 22 and 24, as ADR 0001 asks once the data layer lands.

## Open points of section 7

- **A third hold reason:** not needed now. `owner` (an open "needs you" entry) and `blocked` cover the engine's
  cases, and `hold_reason` carries the detail. Adding a value later takes a table-rebuild migration.
- **Splitting `run.result`:** keep one JSON column, checked with `json_valid`, until the first real reports exist.
  Facts that are queried already have their own columns (`head_sha`, tokens, cost, `error_class`).
- **SQLite library:** built-in `node:sqlite` (D-009). Opening the migrated file database, migration check
  included, measured on the development machine: median 0.64–0.73 ms on Node 24.21, 0.81 ms on Node 22.22 (the
  limit is 5 ms). It needs no native add-on.

## Measurements (development machine, 2026-12-06)

- Open time: see above (`test/db-migrations.test.ts` prints it).
- Random test: 10,000 changes in about 2.5 s (Node 24) and 3.2 s (Node 22). The run produced about 1,500 runs,
  4,300 transitions and 120 finished batches. Five other seeds also pass.
- The local Node 22 is a distribution build without TypeScript support. There, the tests ran from `tsc` output;
  official Node 22.18+ builds, as used by CI, run them directly.

## Snapshot and live updates

- Migration 8 adds the `settings_test` outbox kind. Queued tests use the existing outbox state and
  identify a target by id. A key replacement advances a revision on the existing secret row so a test
  can identify the key it checked even when replacements share a timestamp. Rotation preserves it.
- Snapshot transactions enable SQLite query-only mode so only write transactions can publish a change.
- The activity ticker uses the same display-only event reader as card history. Its filter includes
  card events and the `batch.` and `host.` event families.
