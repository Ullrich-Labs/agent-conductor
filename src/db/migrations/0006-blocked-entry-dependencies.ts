// Rule 21 on update (data-model.md): a "blocked" entry's dependency_ids name dependencies of its own card. Migration 5
// checked this on insert only; an update (also UPDATE OR REPLACE, which runs the same BEFORE UPDATE triggers) could
// move the entry to another card or change its kind while it kept the ids. The ids themselves stay fixed (migration 5).

export const sql = `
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
`;
