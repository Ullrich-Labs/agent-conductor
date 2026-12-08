const evidenceTables = ["routing_run_context", "routing_run_settings", "routing_defect_followup"];

export const sql = `
ALTER TABLE card ADD COLUMN task_type TEXT CHECK (task_type IN ('bug', 'feature', 'refactor', 'docs', 'test', 'chore'));
ALTER TABLE card ADD COLUMN source_merged_at INTEGER CHECK (
  source_merged_at IS NULL OR (stage = 'done' AND closed_at IS NOT NULL AND source_merged_at BETWEEN 0 AND closed_at));

CREATE TABLE routing_run_context (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  run_id INTEGER NOT NULL UNIQUE REFERENCES run(id),
  task_type TEXT CHECK (task_type IN ('bug', 'feature', 'refactor', 'docs', 'test', 'chore')),
  risk TEXT CHECK (risk IN ('low', 'medium', 'high')),
  size TEXT CHECK (size IN ('xs', 's', 'm', 'l', 'xl')),
  acceptance TEXT NOT NULL CHECK (json_valid(acceptance) AND json_type(acceptance) = 'object'),
  host_load TEXT NOT NULL CHECK (json_valid(host_load) AND json_type(host_load) = 'array')
) STRICT;

CREATE TABLE routing_run_settings (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  run_id INTEGER NOT NULL REFERENCES run(id),
  runtime TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  speed TEXT,
  provider TEXT,
  conflicting INTEGER NOT NULL DEFAULT 0 CHECK (conflicting IN (0, 1)),
  observed_at INTEGER NOT NULL,
  event_id INTEGER NOT NULL UNIQUE REFERENCES event(id),
  CHECK (conflicting = 1 OR (model IS NOT NULL AND effort IS NOT NULL AND speed IS NOT NULL AND provider IS NULL))
) STRICT;

CREATE UNIQUE INDEX routing_run_settings_distinct ON routing_run_settings
  (run_id, runtime, coalesce(model, ''), coalesce(effort, ''), coalesce(speed, ''), coalesce(provider, ''), conflicting);

CREATE TABLE routing_defect_followup (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  card_id INTEGER NOT NULL REFERENCES card(id),
  window_start INTEGER NOT NULL,
  window_end INTEGER NOT NULL CHECK (window_end = window_start + 604800000),
  confirmed_at INTEGER NOT NULL CHECK (confirmed_at >= window_end),
  confirmed_by INTEGER NOT NULL REFERENCES user(id),
  defects TEXT NOT NULL CHECK (json_valid(defects) AND json_type(defects) = 'array'),
  CHECK (json_array_length(defects) <= 100),
  UNIQUE (card_id, window_start)
) STRICT;

CREATE TRIGGER routing_run_context_matches_reservation AFTER INSERT ON routing_run_context
WHEN NOT EXISTS (SELECT 1 FROM run r JOIN card c ON c.id = r.card_id
  WHERE r.id = NEW.run_id AND r.kind IN ('work', 'review', 'fix') AND r.state = 'reserved'
    AND NEW.task_type IS c.task_type AND NEW.risk IS c.risk AND NEW.size IS c.size)
BEGIN SELECT RAISE(ABORT, 'Routing context must match its reservation'); END;

CREATE TRIGGER routing_run_settings_matches_dispatch AFTER INSERT ON routing_run_settings
WHEN NOT EXISTS (SELECT 1 FROM run r JOIN routing_run_context c ON c.run_id = r.id JOIN event e ON e.id = NEW.event_id
  WHERE r.id = NEW.run_id AND r.state <> 'reserved' AND r.started_at <= NEW.observed_at
    AND e.kind = CASE NEW.conflicting WHEN 1 THEN 'RunSettingsConflicted' ELSE 'RunSettingsObserved' END
    AND e.run_id = r.id AND e.card_id = r.card_id AND e.at = NEW.observed_at
    AND json_extract(e.data, '$.outcome') = 'applied' AND json_extract(e.data, '$.fact.external_ref') = r.external_ref
    AND json_extract(e.data, '$.fact.effective.runtime') = NEW.runtime AND json_extract(e.data, '$.fact.effective.model') IS NEW.model
    AND json_extract(e.data, '$.fact.effective.effort') IS NEW.effort AND json_extract(e.data, '$.fact.effective.speed') IS NEW.speed
    AND json_extract(e.data, '$.fact.effective.provider') IS NEW.provider)
BEGIN SELECT RAISE(ABORT, 'Effective settings require a dispatched routing run'); END;

CREATE TRIGGER routing_defect_followup_matches_card AFTER INSERT ON routing_defect_followup
WHEN NOT EXISTS (SELECT 1 FROM card c WHERE c.id = NEW.card_id AND c.stage = 'done' AND c.source_merged_at = NEW.window_start)
  OR EXISTS (SELECT 1 FROM json_each(NEW.defects) AS d WHERE d.type <> 'object' OR
    coalesce(json_type(d.value, '$.id'), '') <> 'text' OR length(json_extract(d.value, '$.id')) NOT BETWEEN 1 AND 120 OR
    coalesce(json_extract(d.value, '$.severity'), '') NOT IN ('blocker', 'major', 'minor', 'nit') OR
    coalesce(json_type(d.value, '$.foundAt'), '') <> 'integer' OR
    json_extract(d.value, '$.foundAt') < NEW.window_start OR json_extract(d.value, '$.foundAt') >= NEW.window_end)
  OR json_array_length(NEW.defects) <> (SELECT count(DISTINCT json_extract(value, '$.id')) FROM json_each(NEW.defects))
BEGIN SELECT RAISE(ABORT, 'Defect follow-up must match the completed card and observation window'); END;

${evidenceTables.map((table) => `
CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table}: evidence is append-only'); END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;
CREATE TRIGGER ${table}_no_reused_id BEFORE INSERT ON ${table}
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM ${table} WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;`).join("\n")}
`;
