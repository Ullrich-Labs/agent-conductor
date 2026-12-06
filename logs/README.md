# Project logs

Keep [project records](project.jsonl) as JSON Lines, with one object per line. Each entry has a UTC ISO 8601 timestamp in `at`, an event name in `event` and a short description in `summary`. Add entries at the end. Record corrections in a new entry with a reference to the earlier one.

Call `appendLogEntry(file, entry)` from `scripts/dev/append-log.mjs` to append a record. `npm run check` checks that the staged log preserves its existing lines and that the working copy preserves the staged lines. CI checks proposed changes against the previous branch tip or pull request base.

Include only facts that can be published. Application audit events belong in SQLite. Keep private operating logs outside the repository.
