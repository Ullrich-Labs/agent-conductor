// Migration 1: the slice 1 schema from docs/design/data-model.md.
// A migration is frozen once it is on the main branch. Change the schema with a new numbered migration.
//
// Conventions:
// - Every table is STRICT, so a value of the wrong type is refused.
// - Times are UTC milliseconds as integers. Booleans are 0 or 1.
// - Enumerations are CHECK constraints (rule 18). The lists match src/db/enums.ts; a test keeps them in step.
// - Foreign keys default to RESTRICT behaviour (no action clauses). Nothing is deleted in normal use.
// - Rule numbers refer to section 4 of the data model.
// - Trigger conditions are NULL-safe (IS / IS NOT): UPDATE OR REPLACE swaps a NULL for the column default only after
//   the BEFORE triggers have seen the NULL.
// - Every id is positive (CHECK (id > 0)). During an insert without an id, SQLite shows the trigger NEW.id = -1;
//   since no row can have that id, the reused-id guard never blocks an automatic id.
// - No row is ever deleted, and no insert may reuse an existing id (guards at the end of this file). With
//   PRAGMA recursive_triggers = ON (set by openDatabase) this also refuses every REPLACE that would delete a row.

/** Every table of this migration. Each gets the row guards below; a test checks that none is missing. */
const TABLES = [
  "user", "project", "card", "card_dependency", "batch", "batch_card", "host", "host_slot", "run", "run_transition",
  "review_finding", "stage_interval", "slot_lease", "event", "outbox", "needs_owner", "owner_action", "setting",
  "secret", "audit",
] as const;

// Nothing is deleted in normal use (data-model.md section 2). Refusing every delete also refuses the delete that
// INSERT OR REPLACE and UPDATE OR REPLACE perform on a conflicting row, when recursive_triggers is on (it is on
// every connection opened by openDatabase). Refusing an insert that reuses an existing id closes the most direct
// REPLACE also on a connection without that setting.
const rowGuards = TABLES.map(
  (table) => `CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;
CREATE TRIGGER ${table}_no_reused_id BEFORE INSERT ON ${table}
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM ${table} WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;`,
).join("\n");

export const sql = `
-- Users and sessions are defined in task 7. The user table exists now so foreign keys have a target.
CREATE TABLE user (
  id         INTEGER PRIMARY KEY CHECK (id > 0),
  name       TEXT    NOT NULL UNIQUE CHECK (name <> ''),
  created_at INTEGER NOT NULL
) STRICT;

-- 3.1 Work -----------------------------------------------------------------------------------------

CREATE TABLE project (
  id             INTEGER PRIMARY KEY CHECK (id > 0),
  name           TEXT    NOT NULL UNIQUE CHECK (name <> ''),
  repo           TEXT    NOT NULL UNIQUE CHECK (repo GLOB '?*/?*' AND repo NOT GLOB '*/*/*'),
  default_branch TEXT    NOT NULL DEFAULT 'main' CHECK (default_branch <> ''),
  enabled        INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at     INTEGER NOT NULL
) STRICT;

CREATE TABLE card (
  id           INTEGER PRIMARY KEY CHECK (id > 0),
  project_id   INTEGER NOT NULL REFERENCES project (id),
  source       TEXT    NOT NULL DEFAULT 'github' CHECK (source IN ('github')),
  source_key   TEXT    NOT NULL CHECK (source_key <> ''),
  title        TEXT    NOT NULL,
  url          TEXT    NOT NULL,
  external_url TEXT,
  size         TEXT    CHECK (size IN ('xs', 's', 'm', 'l', 'xl')),
  risk         TEXT    CHECK (risk IN ('low', 'medium', 'high')),
  order_key    INTEGER NOT NULL DEFAULT 0,
  stage        TEXT    NOT NULL DEFAULT 'up_next'
               CHECK (stage IN ('up_next', 'working', 'review', 'fix', 'gate', 'merge', 'done', 'dropped')),
  stage_since  INTEGER NOT NULL,
  hold         TEXT    NOT NULL DEFAULT 'none' CHECK (hold IN ('none', 'owner', 'blocked')),
  hold_reason  TEXT,
  pr_number    INTEGER CHECK (pr_number > 0),
  head_sha     TEXT    CHECK (length(head_sha) IN (40, 64) AND head_sha NOT GLOB '*[^0-9a-f]*'),
  closed_at    INTEGER,
  created_at   INTEGER NOT NULL,
  -- A reason only while a hold is set.
  CHECK (hold <> 'none' OR hold_reason IS NULL),
  -- A card is closed exactly while it is done or dropped.
  CHECK ((stage IN ('done', 'dropped')) = (closed_at IS NOT NULL)),
  -- Target of the composite key in batch_card (rule 11).
  UNIQUE (id, project_id)
) STRICT;

-- Rule 8: one card per task, and one card per pull request, within a project.
CREATE UNIQUE INDEX card_source_unique ON card (project_id, source, source_key);
CREATE UNIQUE INDEX card_pr_unique ON card (project_id, pr_number) WHERE pr_number IS NOT NULL;
CREATE INDEX card_project_stage ON card (project_id, stage);
CREATE INDEX card_stage_order ON card (stage, order_key);

CREATE TABLE card_dependency (
  id                 INTEGER PRIMARY KEY CHECK (id > 0),
  card_id            INTEGER NOT NULL REFERENCES card (id),
  depends_on_card_id INTEGER NOT NULL REFERENCES card (id),
  created_at         INTEGER NOT NULL,
  -- Rule 12: a card does not depend on itself. Longer cycles are refused by the deciding function.
  CHECK (card_id <> depends_on_card_id),
  UNIQUE (card_id, depends_on_card_id)
) STRICT;

CREATE INDEX card_dependency_target ON card_dependency (depends_on_card_id);

CREATE TABLE batch (
  id             INTEGER PRIMARY KEY CHECK (id > 0),
  project_id     INTEGER NOT NULL REFERENCES project (id),
  name           TEXT    NOT NULL,
  state          TEXT    NOT NULL DEFAULT 'draft'
                 CHECK (state IN ('draft', 'running', 'paused', 'done', 'stopped')),
  parallel_limit INTEGER NOT NULL DEFAULT 1 CHECK (parallel_limit >= 1),
  started_at     INTEGER,
  finished_at    INTEGER,
  created_at     INTEGER NOT NULL,
  CHECK (state = 'draft' OR started_at IS NOT NULL),
  CHECK ((state IN ('done', 'stopped')) = (finished_at IS NOT NULL)),
  CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at),
  -- Target of the composite key in batch_card (rule 11).
  UNIQUE (id, project_id)
) STRICT;

CREATE TABLE batch_card (
  id         INTEGER PRIMARY KEY CHECK (id > 0),
  batch_id   INTEGER NOT NULL,
  card_id    INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  position   INTEGER NOT NULL CHECK (position >= 0),
  state      TEXT    NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'active', 'finished', 'removed')),
  created_at INTEGER NOT NULL,
  -- Rule 11: a batch only holds cards of its own project.
  FOREIGN KEY (batch_id, project_id) REFERENCES batch (id, project_id),
  FOREIGN KEY (card_id, project_id) REFERENCES card (id, project_id)
) STRICT;

-- Rule 9: a card is in at most one batch that is not finished.
CREATE UNIQUE INDEX batch_card_one_open_batch ON batch_card (card_id) WHERE state IN ('queued', 'active');
-- Rule 10: positions in a batch are unique.
CREATE UNIQUE INDEX batch_card_position ON batch_card (batch_id, position) WHERE state <> 'removed';
CREATE UNIQUE INDEX batch_card_member ON batch_card (batch_id, card_id) WHERE state <> 'removed';

-- Rule 20 (database part): a finished batch refuses new cards.
CREATE TRIGGER batch_card_finished_batch_insert
BEFORE INSERT ON batch_card
WHEN (SELECT state FROM batch WHERE id = NEW.batch_id) IN ('done', 'stopped')
BEGIN
  SELECT RAISE(ABORT, 'batch is finished and takes no new cards');
END;

-- A membership moves only forward: queued -> active -> finished, and queued or active -> removed. finished and
-- removed are final, so no update can bring a card back into a batch (a new membership is a new row).
CREATE TRIGGER batch_card_state_forward
BEFORE UPDATE OF state ON batch_card
WHEN NEW.state IS NOT OLD.state AND NOT (
  (OLD.state = 'queued' AND NEW.state IS NOT NULL AND NEW.state IN ('active', 'finished', 'removed'))
  OR (OLD.state = 'active' AND NEW.state IS NOT NULL AND NEW.state IN ('finished', 'removed'))
)
BEGIN
  SELECT RAISE(ABORT, 'a membership moves only from queued to active to finished, or to removed');
END;

CREATE TRIGGER batch_card_finished_batch_update
BEFORE UPDATE OF state ON batch_card
WHEN (NEW.state IS NULL OR NEW.state IN ('queued', 'active'))
 AND (SELECT state FROM batch WHERE id = NEW.batch_id) IN ('done', 'stopped')
BEGIN
  SELECT RAISE(ABORT, 'batch is finished and takes no new cards');
END;

-- A membership never moves to another batch or card; leaving and joining are new rows. Without this, moving a
-- membership would add a card to a finished batch.
CREATE TRIGGER batch_card_identity_fixed
BEFORE UPDATE OF batch_id, card_id, project_id ON batch_card
WHEN NEW.batch_id IS NOT OLD.batch_id OR NEW.card_id IS NOT OLD.card_id OR NEW.project_id IS NOT OLD.project_id
BEGIN
  SELECT RAISE(ABORT, 'a membership keeps its batch and card');
END;

-- 3.3 Servers and slots (before runs, which reference hosts) -----------------------------------------

CREATE TABLE host (
  id         INTEGER PRIMARY KEY CHECK (id > 0),
  name       TEXT    NOT NULL UNIQUE CHECK (name <> ''),
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  state      TEXT    NOT NULL DEFAULT 'unknown' CHECK (state IN ('unknown', 'online', 'offline')),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE host_slot (
  id         INTEGER PRIMARY KEY CHECK (id > 0),
  host_id    INTEGER NOT NULL REFERENCES host (id),
  role       TEXT    NOT NULL CHECK (role IN ('worker', 'reviewer', 'gate')),
  slot_no    INTEGER NOT NULL CHECK (slot_no >= 1),
  retired_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX host_slot_number ON host_slot (host_id, role, slot_no) WHERE retired_at IS NULL;

-- 3.2 Runs ---------------------------------------------------------------------------------------------

CREATE TABLE run (
  id                  INTEGER PRIMARY KEY CHECK (id > 0),
  card_id             INTEGER NOT NULL REFERENCES card (id),
  kind                TEXT    NOT NULL CHECK (kind IN ('work', 'review', 'fix', 'gate', 'merge', 'triage')),
  attempt             INTEGER NOT NULL CHECK (attempt >= 1),
  parent_run_id       INTEGER REFERENCES run (id),
  host_id             INTEGER REFERENCES host (id),
  runtime             TEXT    CHECK (runtime <> ''),
  model               TEXT    CHECK (model <> ''),
  effort              TEXT    CHECK (effort <> ''),
  launch_key          TEXT    NOT NULL CHECK (launch_key <> ''),
  external_ref        TEXT,
  state               TEXT    NOT NULL DEFAULT 'reserved'
                      CHECK (state IN ('reserved', 'starting', 'running', 'unknown', 'succeeded', 'failed', 'cancelled')),
  base_sha            TEXT    CHECK (length(base_sha) IN (40, 64) AND base_sha NOT GLOB '*[^0-9a-f]*'),
  head_sha            TEXT    CHECK (length(head_sha) IN (40, 64) AND head_sha NOT GLOB '*[^0-9a-f]*'),
  started_at          INTEGER,
  ended_at            INTEGER,
  deadline_at         INTEGER,
  cancel_requested_at INTEGER,
  nudges              INTEGER NOT NULL DEFAULT 0 CHECK (nudges >= 0),
  last_observation_id TEXT,
  result              TEXT    CHECK (json_valid(result)),
  error_class         TEXT    CHECK (error_class <> ''),
  tokens_in           INTEGER CHECK (tokens_in >= 0),
  tokens_out          INTEGER CHECK (tokens_out >= 0),
  cost                REAL    CHECK (cost >= 0),
  created_at          INTEGER NOT NULL,
  -- Rule 3: an open run always has a deadline, and a closed run has none (engine.md section 4).
  CHECK ((state IN ('reserved', 'starting', 'running', 'unknown')) = (deadline_at IS NOT NULL)),
  -- Rule 4: a closed run has an end time, not before its start; an open run has none.
  CHECK ((state IN ('succeeded', 'failed', 'cancelled')) = (ended_at IS NOT NULL)),
  CHECK (ended_at IS NULL OR started_at IS NULL OR ended_at >= started_at),
  -- started_at is the time the start was sent; every open state after reserved has it.
  CHECK (state NOT IN ('starting', 'running', 'unknown') OR started_at IS NOT NULL)
) STRICT;

-- Rule 1: a card has at most one open run.
CREATE UNIQUE INDEX run_one_open_per_card ON run (card_id) WHERE state IN ('reserved', 'starting', 'running', 'unknown');
-- Rule 2: a launch key is used once.
CREATE UNIQUE INDEX run_launch_key ON run (launch_key);
CREATE UNIQUE INDEX run_attempt ON run (card_id, kind, attempt);
CREATE INDEX run_card ON run (card_id, id);
CREATE INDEX run_state_deadline ON run (state, deadline_at);

-- One row per agent run: a closed run never reopens, and a run never changes identity.
CREATE TRIGGER run_closed_is_final
BEFORE UPDATE OF state ON run
WHEN OLD.state IN ('succeeded', 'failed', 'cancelled') AND NEW.state IS NOT OLD.state
BEGIN
  SELECT RAISE(ABORT, 'a closed run does not change state');
END;

CREATE TRIGGER run_identity_fixed
BEFORE UPDATE OF card_id, kind, attempt, launch_key ON run
WHEN NEW.card_id IS NOT OLD.card_id OR NEW.kind IS NOT OLD.kind OR NEW.attempt IS NOT OLD.attempt
  OR NEW.launch_key IS NOT OLD.launch_key
BEGIN
  SELECT RAISE(ABORT, 'a run keeps its card, kind, attempt and launch key');
END;

CREATE TABLE run_transition (
  id         INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
  run_id     INTEGER NOT NULL REFERENCES run (id),
  from_state TEXT    CHECK (from_state IN ('reserved', 'starting', 'running', 'unknown', 'succeeded', 'failed', 'cancelled')),
  to_state   TEXT    NOT NULL
             CHECK (to_state IN ('reserved', 'starting', 'running', 'unknown', 'succeeded', 'failed', 'cancelled')),
  at         INTEGER NOT NULL,
  cause      TEXT    NOT NULL CHECK (cause <> ''),
  CHECK (from_state IS NULL OR from_state <> to_state)
) STRICT;

CREATE INDEX run_transition_run ON run_transition (run_id, id);

CREATE TABLE review_finding (
  id              INTEGER PRIMARY KEY CHECK (id > 0),
  run_id          INTEGER NOT NULL REFERENCES run (id),
  severity        TEXT    NOT NULL CHECK (severity IN ('blocker', 'major', 'minor', 'nit')),
  title           TEXT    NOT NULL CHECK (title <> ''),
  location        TEXT,
  fixed_by_run_id INTEGER REFERENCES run (id),
  created_at      INTEGER NOT NULL,
  CHECK (fixed_by_run_id IS NULL OR fixed_by_run_id <> run_id)
) STRICT;

CREATE INDEX review_finding_run ON review_finding (run_id);

CREATE TABLE stage_interval (
  id         INTEGER PRIMARY KEY CHECK (id > 0),
  card_id    INTEGER NOT NULL REFERENCES card (id),
  stage      TEXT    NOT NULL
             CHECK (stage IN ('up_next', 'working', 'review', 'fix', 'gate', 'merge', 'done', 'dropped')),
  waiting_on TEXT    NOT NULL
             CHECK (waiting_on IN ('agent', 'slot', 'dependency', 'owner', 'gate', 'merge', 'nothing')),
  entered_at INTEGER NOT NULL,
  left_at    INTEGER,
  created_at INTEGER NOT NULL,
  -- A duration is never negative.
  CHECK (left_at IS NULL OR left_at >= entered_at)
) STRICT;

-- Rule 13: at most one open stage interval per card. The writer of card.stage keeps exactly one.
CREATE UNIQUE INDEX stage_interval_open ON stage_interval (card_id) WHERE left_at IS NULL;
CREATE INDEX stage_interval_card ON stage_interval (card_id, entered_at);

CREATE TABLE slot_lease (
  id           INTEGER PRIMARY KEY CHECK (id > 0),
  host_slot_id INTEGER NOT NULL REFERENCES host_slot (id),
  run_id       INTEGER NOT NULL REFERENCES run (id),
  acquired_at  INTEGER NOT NULL,
  released_at  INTEGER,
  CHECK (released_at IS NULL OR released_at >= acquired_at)
) STRICT;

-- Rule 5: a slot holds at most one run; a run holds at most one slot.
CREATE UNIQUE INDEX slot_lease_open_slot ON slot_lease (host_slot_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX slot_lease_open_run ON slot_lease (run_id) WHERE released_at IS NULL;
CREATE INDEX slot_lease_run ON slot_lease (run_id);

-- Rule 6: capacity cannot drop below what is in use.
CREATE TRIGGER host_slot_retire_in_use
BEFORE UPDATE OF retired_at ON host_slot
WHEN NEW.retired_at IS NOT NULL
 AND EXISTS (SELECT 1 FROM slot_lease WHERE host_slot_id = NEW.id AND released_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'slot has an open lease and cannot be retired');
END;

CREATE TRIGGER slot_lease_retired_slot
BEFORE INSERT ON slot_lease
WHEN NEW.released_at IS NULL
 AND (SELECT retired_at FROM host_slot WHERE id = NEW.host_slot_id) IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'slot is retired');
END;

-- Retirement is final, and a lease only changes by being released once. Together with the two triggers above,
-- no update can reopen a lease on a retired slot or move a lease to another slot.
CREATE TRIGGER host_slot_retired_is_final
BEFORE UPDATE OF retired_at ON host_slot
WHEN OLD.retired_at IS NOT NULL AND NEW.retired_at IS NOT OLD.retired_at
BEGIN
  SELECT RAISE(ABORT, 'a retired slot stays retired');
END;

CREATE TRIGGER slot_lease_release_only
BEFORE UPDATE ON slot_lease
WHEN OLD.released_at IS NOT NULL
  OR NEW.host_slot_id IS NOT OLD.host_slot_id OR NEW.run_id IS NOT OLD.run_id
  OR NEW.acquired_at IS NOT OLD.acquired_at
BEGIN
  SELECT RAISE(ABORT, 'a lease can only be released, once');
END;

-- 3.4 Outside actions and people --------------------------------------------------------------------------

CREATE TABLE event (
  id      INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
  at      INTEGER NOT NULL,
  kind    TEXT    NOT NULL CHECK (kind <> ''),
  card_id INTEGER REFERENCES card (id),
  run_id  INTEGER REFERENCES run (id),
  actor   TEXT    NOT NULL CHECK (actor <> ''),
  data    TEXT    CHECK (json_valid(data))
) STRICT;

CREATE INDEX event_card ON event (card_id, id) WHERE card_id IS NOT NULL;

CREATE TABLE outbox (
  id              INTEGER PRIMARY KEY CHECK (id > 0),
  kind            TEXT    NOT NULL CHECK (kind IN ('launch', 'send', 'cancel', 'alert', 'comment', 'label', 'merge')),
  dedupe_key      TEXT    NOT NULL CHECK (dedupe_key <> ''),
  payload         TEXT    NOT NULL CHECK (json_valid(payload)),
  state           TEXT    NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending', 'sending', 'sent', 'unknown', 'failed', 'cancelled')),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER,
  run_id          INTEGER REFERENCES run (id),
  card_id         INTEGER REFERENCES card (id),
  sent_at         INTEGER,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  CHECK (state <> 'sent' OR sent_at IS NOT NULL)
) STRICT;

-- Rule 15: an outside action is recorded once.
CREATE UNIQUE INDEX outbox_dedupe ON outbox (dedupe_key);
CREATE INDEX outbox_due ON outbox (state, next_attempt_at);

CREATE TABLE needs_owner (
  id                 INTEGER PRIMARY KEY CHECK (id > 0),
  card_id            INTEGER REFERENCES card (id),
  batch_id           INTEGER REFERENCES batch (id),
  kind               TEXT    NOT NULL CHECK (kind <> ''),
  reason             TEXT    NOT NULL CHECK (reason <> ''),
  recommended_action TEXT,
  options            TEXT    CHECK (json_valid(options)),
  cause_event_id     INTEGER NOT NULL REFERENCES event (id),
  opened_at          INTEGER NOT NULL,
  resolved_at        INTEGER,
  resolution         TEXT,
  resolved_by        INTEGER REFERENCES user (id),
  created_at         INTEGER NOT NULL,
  -- Rule 16: an entry names a card or a batch, not both.
  CHECK ((card_id IS NULL) <> (batch_id IS NULL)),
  CHECK ((resolved_at IS NULL) = (resolution IS NULL)),
  CHECK (resolved_at IS NOT NULL OR resolved_by IS NULL),
  CHECK (resolved_at IS NULL OR resolved_at >= opened_at)
) STRICT;

-- Rule 16: one entry per cause, and one open entry per kind for a card or a batch.
CREATE UNIQUE INDEX needs_owner_cause ON needs_owner (cause_event_id);
CREATE UNIQUE INDEX needs_owner_open_card ON needs_owner (card_id, kind) WHERE resolved_at IS NULL AND card_id IS NOT NULL;
CREATE UNIQUE INDEX needs_owner_open_batch ON needs_owner (batch_id, kind) WHERE resolved_at IS NULL AND batch_id IS NOT NULL;
CREATE INDEX needs_owner_open ON needs_owner (resolved_at) WHERE resolved_at IS NULL;

CREATE TABLE owner_action (
  id             INTEGER PRIMARY KEY CHECK (id > 0),
  user_id        INTEGER NOT NULL REFERENCES user (id),
  kind           TEXT    NOT NULL CHECK (kind <> ''),
  card_id        INTEGER REFERENCES card (id),
  needs_owner_id INTEGER REFERENCES needs_owner (id),
  at             INTEGER NOT NULL,
  detail         TEXT    CHECK (json_valid(detail))
) STRICT;

CREATE INDEX owner_action_card ON owner_action (card_id) WHERE card_id IS NOT NULL;

-- 3.5 Settings -----------------------------------------------------------------------------------------------

CREATE TABLE setting (
  id         INTEGER PRIMARY KEY CHECK (id > 0),
  key        TEXT    NOT NULL UNIQUE CHECK (key <> ''),
  value      TEXT    NOT NULL CHECK (json_valid(value)),
  updated_at INTEGER NOT NULL,
  updated_by INTEGER REFERENCES user (id),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE secret (
  id          INTEGER PRIMARY KEY CHECK (id > 0),
  name        TEXT    NOT NULL UNIQUE CHECK (name <> ''),
  ciphertext  BLOB    NOT NULL,
  nonce       BLOB    NOT NULL,
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  updated_at  INTEGER NOT NULL,
  updated_by  INTEGER REFERENCES user (id),
  created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE audit (
  id      INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
  at      INTEGER NOT NULL,
  user_id INTEGER REFERENCES user (id),
  action  TEXT    NOT NULL CHECK (action <> ''),
  target  TEXT    NOT NULL CHECK (target <> ''),
  detail  TEXT    CHECK (json_valid(detail))
) STRICT;

-- Rule 14: log tables are never changed or deleted. The audit trail is kept the same way.
CREATE TRIGGER event_no_update BEFORE UPDATE ON event
BEGIN SELECT RAISE(ABORT, 'event is append-only'); END;
CREATE TRIGGER run_transition_no_update BEFORE UPDATE ON run_transition
BEGIN SELECT RAISE(ABORT, 'run_transition is append-only'); END;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit
BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;

-- Rule 14 for deletes, and every other table too: see the guards below.

${rowGuards}

-- The installation's own id, part of every launch key. A copy of the database is the same installation.
INSERT INTO setting (key, value, updated_at, updated_by, created_at)
VALUES (
  'installation_id',
  json_quote(lower(hex(randomblob(16)))),
  CAST(unixepoch('subsec') * 1000 AS INTEGER),
  NULL,
  CAST(unixepoch('subsec') * 1000 AS INTEGER)
);
`;
