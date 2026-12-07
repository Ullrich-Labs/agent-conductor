/** Persist overdue observations independently of the work they monitor. */
export const sql = `
CREATE TABLE needs_owner_with_waits (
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
  acknowledged_at  INTEGER CHECK (acknowledged_at IS NULL OR kind = 'task_issue_access'),
  dependency_ids TEXT CHECK (dependency_ids IS NULL OR (json_valid(dependency_ids) AND json_type(dependency_ids) = 'array')),
  run_id         INTEGER REFERENCES run (id),
  outbox_id      INTEGER REFERENCES outbox (id)
    CHECK ((outbox_id IS NOT NULL) = (kind = 'label_delivery_unclear'))
    CHECK (outbox_id IS NULL OR card_id IS NOT NULL),
  CHECK ((card_id IS NULL) <> (batch_id IS NULL) OR
    (kind = 'wait_overdue' AND card_id IS NULL AND batch_id IS NULL)),
  CHECK ((resolved_at IS NULL) = (resolution IS NULL)),
  CHECK (resolved_at IS NOT NULL OR resolved_by IS NULL),
  CHECK (resolved_at IS NULL OR resolved_at >= opened_at)
) STRICT;


INSERT INTO needs_owner_with_waits (
  id, card_id, batch_id, kind, reason, recommended_action, options, cause_event_id, opened_at, resolved_at,
  resolution, resolved_by, created_at, dependency_ids, run_id, outbox_id
) SELECT id, card_id, batch_id, kind, reason, recommended_action, options, cause_event_id, opened_at, resolved_at,
  resolution, resolved_by, created_at, dependency_ids, run_id, outbox_id FROM needs_owner;
DROP TABLE needs_owner;
ALTER TABLE needs_owner_with_waits RENAME TO needs_owner;

-- Advisory waits use their own keys, so a card may have multiple independent delays.
CREATE UNIQUE INDEX needs_owner_cause ON needs_owner (cause_event_id);
CREATE UNIQUE INDEX needs_owner_open_card ON needs_owner (card_id, kind) WHERE resolved_at IS NULL AND card_id IS NOT NULL AND kind NOT IN ('report_application_failed', 'wait_overdue');
CREATE UNIQUE INDEX needs_owner_open_batch ON needs_owner (batch_id, kind) WHERE resolved_at IS NULL AND batch_id IS NOT NULL AND kind <> 'wait_overdue';
CREATE INDEX needs_owner_open ON needs_owner (resolved_at) WHERE resolved_at IS NULL;

-- Keep the decision history while allowing a fresh review if reconciliation fails again.
CREATE UNIQUE INDEX needs_owner_outbox ON needs_owner (outbox_id)
  WHERE outbox_id IS NOT NULL AND resolved_at IS NULL;
CREATE UNIQUE INDEX needs_owner_report_failure ON needs_owner (run_id) WHERE kind = 'report_application_failed';

CREATE TRIGGER needs_owner_dependencies_of_card
BEFORE INSERT ON needs_owner
WHEN NEW.dependency_ids IS NOT NULL
  AND (NEW.kind <> 'blocked' OR NEW.card_id IS NULL OR EXISTS (
    SELECT 1 FROM json_each(NEW.dependency_ids) AS j
    WHERE j.type <> 'integer' OR NOT EXISTS (
      SELECT 1 FROM card_dependency AS d WHERE d.card_id = NEW.card_id AND d.depends_on_card_id = j.value)))
BEGIN
  SELECT RAISE(ABORT, 'a blocked entry names dependencies of its own card');
END;

CREATE TRIGGER needs_owner_dependencies_fixed
BEFORE UPDATE OF dependency_ids ON needs_owner
WHEN NEW.dependency_ids IS NOT OLD.dependency_ids
BEGIN
  SELECT RAISE(ABORT, 'an entry keeps its dependencies');
END;

CREATE TRIGGER needs_owner_run_same_card
BEFORE INSERT ON needs_owner
WHEN NEW.run_id IS NOT NULL
  AND (NEW.card_id IS NULL OR NOT EXISTS (SELECT 1 FROM run WHERE id = NEW.run_id AND card_id = NEW.card_id))
BEGIN
  SELECT RAISE(ABORT, 'an entry names a run of its own card');
END;

CREATE TRIGGER needs_owner_run_same_card_on_update
BEFORE UPDATE OF card_id, run_id ON needs_owner
WHEN NEW.run_id IS NOT NULL
  AND (NEW.card_id IS NULL OR NOT EXISTS (SELECT 1 FROM run WHERE id = NEW.run_id AND card_id = NEW.card_id))
BEGIN
  SELECT RAISE(ABORT, 'an entry names a run of its own card');
END;

CREATE TRIGGER needs_owner_run_fixed
BEFORE UPDATE OF run_id ON needs_owner
WHEN NEW.run_id IS NOT OLD.run_id
BEGIN
  SELECT RAISE(ABORT, 'an entry keeps its run');
END;

CREATE TRIGGER needs_owner_dependencies_of_card_on_update
BEFORE UPDATE OF card_id, kind, dependency_ids ON needs_owner
WHEN NEW.dependency_ids IS NOT NULL
  AND (NEW.kind <> 'blocked' OR NEW.card_id IS NULL OR EXISTS (
    SELECT 1 FROM json_each(NEW.dependency_ids) AS j
    WHERE j.type <> 'integer' OR NOT EXISTS (
      SELECT 1 FROM card_dependency AS d WHERE d.card_id = NEW.card_id AND d.depends_on_card_id = j.value)))
BEGIN
  SELECT RAISE(ABORT, 'a blocked entry names dependencies of its own card');
END;
CREATE TRIGGER needs_owner_no_delete BEFORE DELETE ON needs_owner
BEGIN SELECT RAISE(ABORT, 'needs_owner: rows are never deleted or replaced'); END;
CREATE TRIGGER needs_owner_no_reused_id BEFORE INSERT ON needs_owner
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM needs_owner WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'needs_owner: rows are never deleted or replaced'); END;

-- Recover the expired deadline that older versions cleared when they opened a publication entry.
UPDATE card SET publication_deadline_at = (
  SELECT max(n.opened_at) FROM needs_owner n WHERE n.card_id = card.id AND n.run_id = card.publication_run_id
    AND n.kind IN ('pr_not_observed', 'fix_not_published')
) WHERE publication_run_id IS NOT NULL AND publication_deadline_at IS NULL AND owner_held = 0;

CREATE TABLE wait_deadline (
  id           INTEGER PRIMARY KEY CHECK (id > 0),
  key          TEXT NOT NULL UNIQUE CHECK (key <> ''),
  deadline_at  INTEGER,
  need_id      INTEGER UNIQUE REFERENCES needs_owner (id),
  card_id      INTEGER REFERENCES card (id),
  batch_id     INTEGER REFERENCES batch (id),
  detail       TEXT CHECK (detail IS NULL OR json_valid(detail)),
  cause        TEXT NOT NULL,
  repeat_ms    INTEGER NOT NULL CHECK (repeat_ms > 0),
  dismiss_until INTEGER NOT NULL DEFAULT 0,
  acknowledge_until INTEGER NOT NULL DEFAULT 0,
  CHECK (card_id IS NULL OR batch_id IS NULL),
  CHECK (deadline_at IS NOT NULL OR (need_id IS NULL AND detail IS NULL))
) STRICT;

CREATE INDEX wait_deadline_due ON wait_deadline (deadline_at) WHERE deadline_at IS NOT NULL;

CREATE TRIGGER wait_deadline_no_delete BEFORE DELETE ON wait_deadline
BEGIN SELECT RAISE(ABORT, 'wait_deadline: rows are never deleted or replaced'); END;
CREATE TRIGGER wait_deadline_no_reused_id BEFORE INSERT ON wait_deadline
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM wait_deadline WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'wait_deadline: rows are never deleted or replaced'); END;
`;
