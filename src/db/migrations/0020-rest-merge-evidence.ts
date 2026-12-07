export const sql = `
ALTER TABLE merge_intent ADD COLUMN rest_accepted_sha TEXT CHECK (
  rest_accepted_sha IS NULL OR rest_accepted_sha = ''
  OR (length(rest_accepted_sha) = 40 AND rest_accepted_sha NOT GLOB '*[^a-f0-9]*')
);
CREATE TRIGGER merge_intent_no_initial_rest_reply BEFORE INSERT ON merge_intent
WHEN NEW.rest_accepted_sha IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'REST merge reply requires an in-flight intent'); END;

DROP TRIGGER merge_intent_resolve_once;
CREATE TRIGGER merge_intent_resolve_once
BEFORE UPDATE ON merge_intent
WHEN OLD.resolved_at IS NOT NULL
  OR OLD.id IS NOT NEW.id OR OLD.outbox_id IS NOT NEW.outbox_id OR OLD.gate_attempt_id IS NOT NEW.gate_attempt_id
  OR OLD.project_id IS NOT NEW.project_id OR OLD.batch_id IS NOT NEW.batch_id
  OR (NEW.resolved_at IS NULL AND (
    OLD.rest_accepted_sha IS NOT NULL OR NEW.rest_accepted_sha IS NULL
    OR NOT EXISTS (SELECT 1 FROM outbox WHERE id = OLD.outbox_id AND state = 'sending')
  ))
  OR (NEW.resolved_at IS NOT NULL AND NEW.rest_accepted_sha IS NOT OLD.rest_accepted_sha)
  OR (NEW.resolution IN ('merged', 'external') AND NOT EXISTS (
    SELECT 1 FROM merge_observation evidence WHERE evidence.outbox_id = NEW.outbox_id
      AND evidence.gated = (NEW.resolution = 'merged')
  ))
BEGIN
  SELECT RAISE(ABORT, 'merge intent is append-only except for a REST reply or settlement with matching evidence');
END;

ALTER TABLE merge_observation ADD COLUMN rest_intent_key TEXT CHECK (rest_intent_key IS NULL OR gated = 1);

DROP TRIGGER merge_observation_exact;
CREATE TRIGGER merge_observation_exact
AFTER INSERT ON merge_observation
WHEN NEW.gated = 1 AND NOT EXISTS (
  SELECT 1 FROM merge_intent i JOIN gate_attempt g ON g.id = i.gate_attempt_id
  JOIN outbox o ON o.id = i.outbox_id
  WHERE i.outbox_id = NEW.outbox_id AND i.resolved_at IS NULL AND o.state IN ('sending', 'unknown')
    AND g.card_id = NEW.card_id AND g.state = 'passed'
    AND g.pr_number = NEW.pr_number AND g.head_sha = NEW.head_sha
    AND g.target_branch = NEW.target_branch AND g.base_sha = NEW.base_sha
    AND (i.rest_accepted_sha IS NULL OR i.rest_accepted_sha = NEW.candidate_sha)
    AND CASE WHEN NEW.rest_intent_key IS NULL THEN g.candidate_sha = NEW.candidate_sha
      ELSE o.dedupe_key IS NEW.rest_intent_key END
)
BEGIN
  SELECT RAISE(ABORT, 'merge confirmation must match the tested candidate or REST intent');
END;
`;
