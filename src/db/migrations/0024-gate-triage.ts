export const sql = `
CREATE TABLE gate_triage (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  gate_attempt_id INTEGER NOT NULL UNIQUE REFERENCES gate_attempt(id),
  evidence TEXT NOT NULL CHECK (json_valid(evidence) AND length(evidence) <= 16384),
  run_id INTEGER UNIQUE REFERENCES run(id)
) STRICT;

CREATE TRIGGER gate_triage_failed_attempt
AFTER INSERT ON gate_triage
WHEN NEW.run_id IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM gate_attempt g
  WHERE g.id = NEW.gate_attempt_id AND g.state = 'failed' AND g.invalidated_at IS NULL
)
BEGIN
  SELECT raise(ABORT, 'Triage evidence requires a current failed gate attempt');
END;

CREATE TRIGGER gate_triage_no_delete BEFORE DELETE ON gate_triage
BEGIN SELECT RAISE(ABORT, 'gate_triage: rows are never deleted or replaced'); END;

CREATE TRIGGER gate_triage_no_reused_id BEFORE INSERT ON gate_triage
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM gate_triage WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'gate_triage: rows are never deleted or replaced'); END;

CREATE TRIGGER gate_triage_fixed_evidence BEFORE UPDATE OF id, gate_attempt_id, evidence ON gate_triage
WHEN NEW.id IS NOT OLD.id OR NEW.gate_attempt_id IS NOT OLD.gate_attempt_id OR NEW.evidence IS NOT OLD.evidence
BEGIN SELECT RAISE(ABORT, 'gate_triage: rows are never deleted or replaced'); END;

CREATE TRIGGER gate_triage_run_matches_attempt
BEFORE UPDATE OF run_id ON gate_triage
WHEN OLD.run_id IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM gate_attempt g JOIN run r ON r.card_id = g.card_id
  WHERE g.id = NEW.gate_attempt_id AND g.state = 'failed' AND g.invalidated_at IS NULL
    AND r.id = NEW.run_id AND r.kind = 'triage' AND r.state = 'reserved' AND r.base_sha = g.head_sha
)
BEGIN
  SELECT raise(ABORT, 'Triage run must match its failed gate attempt');
END;
`;
