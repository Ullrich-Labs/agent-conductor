const tables = ["gate_review", "gate_attempt", "merge_intent", "merge_observation", "core_wait"];

const rowGuards = tables.map((table) => `
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;
CREATE TRIGGER ${table}_no_reused_id BEFORE INSERT ON ${table}
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM ${table} WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;
CREATE TRIGGER ${table}_fixed_id BEFORE UPDATE OF id ON ${table}
WHEN NEW.id IS NOT OLD.id
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;`).join("\n");

export const eligibleMerge = `
  SELECT g.id AS gate_attempt_id, c.id AS card_id, c.project_id, m.batch_id
  FROM gate_attempt g
  JOIN card c ON c.id = g.card_id
  JOIN gate_review r ON r.card_id = c.id AND r.review_run_id = g.review_run_id AND r.invalidated_at IS NULL
  JOIN batch_card m ON m.card_id = c.id AND m.state IN ('queued', 'active')
  JOIN batch b ON b.id = m.batch_id AND b.state = 'running'
  WHERE g.state = 'passed' AND g.invalidated_at IS NULL AND c.stage = 'merge' AND c.hold = 'none'
    AND c.pr_number = g.pr_number AND c.head_sha = g.head_sha
    AND NOT EXISTS (SELECT 1 FROM batch_card earlier
      WHERE earlier.batch_id = m.batch_id AND earlier.position < m.position
        AND earlier.state IN ('queued', 'active'))
`;

export const sql = `
ALTER TABLE project ADD COLUMN pull_observation_sequence INTEGER NOT NULL DEFAULT 0 CHECK (pull_observation_sequence >= 0);
ALTER TABLE project ADD COLUMN task_validator_revision INTEGER NOT NULL DEFAULT 0 CHECK (task_validator_revision >= 0);
ALTER TABLE card ADD COLUMN pull_observation_sequence INTEGER NOT NULL DEFAULT 0 CHECK (pull_observation_sequence >= 0);

ALTER TABLE run ADD COLUMN review_pr_number INTEGER CHECK (kind = 'review' AND review_pr_number > 0 OR review_pr_number IS NULL);
CREATE TRIGGER run_review_pr_fixed
BEFORE UPDATE OF review_pr_number ON run
WHEN OLD.review_pr_number IS NOT NEW.review_pr_number
BEGIN SELECT RAISE(ABORT, 'review pull request is fixed at reservation'); END;

CREATE TABLE gate_review (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  card_id INTEGER NOT NULL REFERENCES card(id),
  review_run_id INTEGER NOT NULL UNIQUE REFERENCES run(id),
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  invalidated_at INTEGER
) STRICT;

CREATE UNIQUE INDEX gate_review_current ON gate_review(card_id) WHERE invalidated_at IS NULL;

CREATE TRIGGER gate_review_approved
AFTER INSERT ON gate_review
WHEN NEW.invalidated_at IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM card c JOIN run r ON r.card_id = c.id
  WHERE c.id = NEW.card_id AND c.stage = 'review'
    AND c.pr_number = NEW.pr_number AND c.head_sha = NEW.head_sha
    AND r.id = NEW.review_run_id AND r.kind = 'review' AND r.state = 'succeeded'
    AND r.error_class IS NULL AND r.review_pr_number = NEW.pr_number
    AND r.base_sha = NEW.head_sha AND r.head_sha = NEW.head_sha
    AND json_extract(r.result, '$.verdict') = 'approve'
)
BEGIN
  SELECT RAISE(ABORT, 'gate review must match a current approval');
END;

CREATE TRIGGER gate_review_invalidate_only
BEFORE UPDATE ON gate_review
WHEN OLD.invalidated_at IS NOT NULL OR NEW.invalidated_at IS NULL OR OLD.id IS NOT NEW.id
  OR OLD.card_id IS NOT NEW.card_id OR OLD.review_run_id IS NOT NEW.review_run_id
  OR OLD.pr_number IS NOT NEW.pr_number OR OLD.head_sha IS NOT NEW.head_sha
BEGIN
  SELECT RAISE(ABORT, 'gate review evidence is append-only except for invalidation');
END;

CREATE TABLE gate_attempt (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
  card_id INTEGER NOT NULL REFERENCES card(id),
  review_run_id INTEGER NOT NULL REFERENCES run(id),
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  target_branch TEXT NOT NULL CHECK (length(target_branch) > 0),
  base_sha TEXT NOT NULL CHECK (length(base_sha) = 40 AND base_sha NOT GLOB '*[^0-9a-f]*'),
  candidate_sha TEXT NOT NULL CHECK (length(candidate_sha) = 40 AND candidate_sha NOT GLOB '*[^0-9a-f]*'),
  started_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL CHECK (deadline_at > started_at),
  invalidated_at INTEGER,
  finished_at INTEGER,
  state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'passed', 'failed')),
  failure TEXT CHECK (failure IN ('failed', 'timed_out')),
  CHECK (
    (state = 'running' AND finished_at IS NULL AND failure IS NULL)
    OR (state = 'passed' AND finished_at IS NOT NULL AND finished_at >= started_at AND finished_at < deadline_at AND failure IS NULL)
    OR (state = 'failed' AND finished_at IS NOT NULL AND finished_at >= started_at AND failure IS NOT NULL
      AND (failure = 'timed_out') = (finished_at >= deadline_at))
  )
) STRICT;

CREATE UNIQUE INDEX gate_attempt_current ON gate_attempt(card_id) WHERE invalidated_at IS NULL;

CREATE TRIGGER gate_attempt_reviewed
AFTER INSERT ON gate_attempt
WHEN NEW.state <> 'running' OR NEW.invalidated_at IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM gate_review r JOIN card c ON c.id = r.card_id
  WHERE r.card_id = NEW.card_id AND r.review_run_id = NEW.review_run_id AND c.stage = 'gate'
    AND r.invalidated_at IS NULL
    AND r.pr_number = NEW.pr_number AND r.head_sha = NEW.head_sha
)
BEGIN
  SELECT RAISE(ABORT, 'gate attempt must start with current review');
END;

CREATE TRIGGER gate_attempt_evidence_fixed
BEFORE UPDATE ON gate_attempt
WHEN OLD.id IS NOT NEW.id OR OLD.card_id IS NOT NEW.card_id OR OLD.review_run_id IS NOT NEW.review_run_id
  OR OLD.pr_number IS NOT NEW.pr_number OR OLD.head_sha IS NOT NEW.head_sha
  OR OLD.target_branch IS NOT NEW.target_branch OR OLD.base_sha IS NOT NEW.base_sha
  OR OLD.candidate_sha IS NOT NEW.candidate_sha OR OLD.started_at IS NOT NEW.started_at
  OR OLD.deadline_at IS NOT NEW.deadline_at
  OR OLD.invalidated_at IS NOT NULL
  OR (OLD.state <> 'running' AND (OLD.state IS NOT NEW.state OR OLD.finished_at IS NOT NEW.finished_at
    OR OLD.failure IS NOT NEW.failure))
BEGIN
  SELECT RAISE(ABORT, 'gate attempt evidence is append-only except for its result and invalidation');
END;

CREATE TRIGGER gate_review_invalidate
AFTER UPDATE OF stage, pr_number, head_sha ON card
WHEN NEW.stage NOT IN ('gate', 'merge') OR NEW.pr_number IS NOT OLD.pr_number OR NEW.head_sha IS NOT OLD.head_sha
BEGIN
  UPDATE gate_review SET invalidated_at = NEW.stage_since
    WHERE card_id = NEW.id AND invalidated_at IS NULL;
  UPDATE gate_attempt SET invalidated_at = max(NEW.stage_since, started_at)
    WHERE card_id = NEW.id AND invalidated_at IS NULL;
END;

CREATE TABLE merge_intent (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  outbox_id INTEGER NOT NULL UNIQUE REFERENCES outbox(id),
  gate_attempt_id INTEGER NOT NULL UNIQUE REFERENCES gate_attempt(id),
  project_id INTEGER NOT NULL REFERENCES project(id),
  batch_id INTEGER NOT NULL REFERENCES batch(id),
  resolved_at INTEGER,
  resolution TEXT CHECK (resolution IN ('merged', 'external', 'changed', 'cancelled')),
  CHECK ((resolved_at IS NULL) = (resolution IS NULL))
) STRICT;

CREATE UNIQUE INDEX merge_one_in_flight ON merge_intent(project_id) WHERE resolved_at IS NULL;

CREATE TRIGGER merge_intent_gated
AFTER INSERT ON merge_intent
WHEN NEW.resolved_at IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM (${eligibleMerge}) e JOIN outbox o ON o.id = NEW.outbox_id AND o.card_id = e.card_id
  WHERE e.gate_attempt_id = NEW.gate_attempt_id AND e.project_id = NEW.project_id AND e.batch_id = NEW.batch_id
    AND o.kind = 'merge' AND o.state = 'pending'
)
BEGIN
  SELECT RAISE(ABORT, 'merge intent requires the current gated front card');
END;

CREATE TRIGGER merge_send_gated
BEFORE UPDATE OF state ON outbox
WHEN NEW.kind = 'merge' AND NEW.state = 'sending' AND (
  OLD.state <> 'pending' OR NOT EXISTS (
    SELECT 1 FROM merge_intent i JOIN (${eligibleMerge}) e ON e.gate_attempt_id = i.gate_attempt_id
    WHERE i.outbox_id = NEW.id AND i.resolved_at IS NULL AND e.batch_id = i.batch_id AND e.card_id = NEW.card_id
  )
)
BEGIN
  SELECT RAISE(ABORT, 'merge delivery requires a current eligible intent');
END;

CREATE TABLE merge_observation (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  card_id INTEGER NOT NULL REFERENCES card(id),
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  candidate_sha TEXT NOT NULL,
  outbox_id INTEGER UNIQUE REFERENCES merge_intent(outbox_id),
  gated INTEGER NOT NULL CHECK (gated IN (0, 1)),
  observed_at INTEGER NOT NULL,
  UNIQUE (card_id, pr_number),
  CHECK (gated = 0 OR outbox_id IS NOT NULL)
) STRICT;

CREATE TRIGGER merge_observation_exact
AFTER INSERT ON merge_observation
WHEN NEW.gated = 1 AND NOT EXISTS (
  SELECT 1 FROM merge_intent i JOIN gate_attempt g ON g.id = i.gate_attempt_id
  JOIN outbox o ON o.id = i.outbox_id
  WHERE i.outbox_id = NEW.outbox_id AND i.resolved_at IS NULL AND o.state IN ('sending', 'unknown')
    AND g.card_id = NEW.card_id AND g.state = 'passed'
    AND g.pr_number = NEW.pr_number AND g.head_sha = NEW.head_sha
    AND g.target_branch = NEW.target_branch AND g.base_sha = NEW.base_sha AND g.candidate_sha = NEW.candidate_sha
)
BEGIN
  SELECT RAISE(ABORT, 'merge confirmation must match the tested candidate');
END;

CREATE TRIGGER merge_observation_no_update BEFORE UPDATE ON merge_observation
BEGIN SELECT RAISE(ABORT, 'merge observation is append-only'); END;

CREATE TRIGGER merge_intent_resolve_once
BEFORE UPDATE ON merge_intent
WHEN OLD.resolved_at IS NOT NULL OR NEW.resolved_at IS NULL
  OR OLD.id IS NOT NEW.id OR OLD.outbox_id IS NOT NEW.outbox_id OR OLD.gate_attempt_id IS NOT NEW.gate_attempt_id
  OR OLD.project_id IS NOT NEW.project_id OR OLD.batch_id IS NOT NEW.batch_id
  OR (NEW.resolution IN ('merged', 'external') AND NOT EXISTS (
    SELECT 1 FROM merge_observation evidence WHERE evidence.outbox_id = NEW.outbox_id
      AND evidence.gated = (NEW.resolution = 'merged')
  ))
BEGIN
  SELECT RAISE(ABORT, 'merge intent is append-only except for settlement with matching evidence');
END;

CREATE TABLE core_wait (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  card_id INTEGER NOT NULL UNIQUE REFERENCES card(id),
  cause TEXT NOT NULL,
  deadline_at INTEGER,
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
  surfaced INTEGER NOT NULL DEFAULT 0 CHECK (surfaced IN (0, 1)),
  gate_restart_after_id INTEGER REFERENCES gate_attempt(id)
) STRICT;

CREATE TRIGGER core_candidate_wait_invalidate
AFTER UPDATE OF stage, pr_number, head_sha ON card
WHEN NEW.stage NOT IN ('gate', 'merge') OR NEW.pr_number IS NOT OLD.pr_number OR NEW.head_sha IS NOT OLD.head_sha
BEGIN
  UPDATE core_wait SET deadline_at = NULL, surfaced = 0
    WHERE card_id = NEW.id AND cause = 'candidate' AND deadline_at IS NOT NULL;
END;

${rowGuards}
`;
