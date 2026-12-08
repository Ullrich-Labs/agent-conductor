export const sql = `
CREATE TABLE batch_forecast (
  id                       INTEGER PRIMARY KEY CHECK (id > 0),
  batch_id                 INTEGER NOT NULL UNIQUE REFERENCES batch (id),
  issued_at                INTEGER NOT NULL,
  sample_size              INTEGER NOT NULL CHECK (sample_size >= 0),
  typical_finish_at        REAL CHECK (typical_finish_at >= issued_at),
  historical_p80_finish_at INTEGER CHECK (historical_p80_finish_at >= typical_finish_at),
  CHECK ((typical_finish_at IS NULL) = (historical_p80_finish_at IS NULL)),
  CHECK (typical_finish_at IS NULL OR sample_size > 0)
) STRICT;

CREATE TRIGGER batch_forecast_no_delete BEFORE DELETE ON batch_forecast
BEGIN SELECT RAISE(ABORT, 'batch_forecast: rows are never deleted or replaced'); END;
CREATE TRIGGER batch_forecast_no_reused_id BEFORE INSERT ON batch_forecast
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM batch_forecast WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'batch_forecast: rows are never deleted or replaced'); END;
CREATE TRIGGER batch_forecast_no_update BEFORE UPDATE ON batch_forecast
BEGIN SELECT RAISE(ABORT, 'batch_forecast: rows are append-only'); END;

CREATE INDEX batch_forecast_history ON batch (project_id, finished_at) WHERE state = 'done';
`;
