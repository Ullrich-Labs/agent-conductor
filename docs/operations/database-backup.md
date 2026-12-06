# SQLite backup and restore

Keep the database and snapshots in a private directory. Store the versioned master
keys, report signing key and private runtime configuration separately from the database
backups, with access limited to operators. Restoring encrypted Settings values requires
the original master key versions. Recovering open report relays also requires the report
signing key and the matching bridge stores and report directory.

## Take a backup

Before applying pending migrations, startup writes one consistent SQLite snapshot in
the `<database>.migration-backups` directory beside `APP_DB_FILE`. Its name ends in
`.pre-migration-<UTC timestamp>-<id>.db` and its mode is `0600`. Startup retains three automatic snapshots. Set
`APP_DB_MIGRATION_BACKUP_KEEP` to a positive integer to change the count. A start with
no pending migration leaves snapshots alone. If the snapshot cannot be written, startup
stops before applying any migration. The pending migrations commit together. Check
permissions and free space in the database directory before retrying. If pruning old
snapshots fails, startup logs a warning and applies the migration with the new snapshot intact.
Startup also logs a warning when it encounters legacy staging directories or
unrecognized files in the backup directory. Those files are preserved.

For a regular backup, set `DB_FILE` to the database file and `SNAPSHOT` to a new path
in a private backup directory. Run the command as the app's OS user. SQLite includes
committed WAL data in the snapshot. For a backup that also covers T3 bridge databases
and relay state, quiesce dispatch and stop the instance before capturing those files
and the app database as one set. See the [first-batch runbook](first-batch.md).

```sh
umask 077
test ! -e "$SNAPSHOT" && node --input-type=module - "$DB_FILE" "$SNAPSHOT" <<'NODE'
import { DatabaseSync } from 'node:sqlite';
const [source, target] = process.argv.slice(2);
const db = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
try { db.prepare('VACUUM INTO ?').run(target); }
finally { db.close(); }
NODE
```

## Restore or roll back a migration

1. Stop the app and any other database writers. Pick a snapshot whose schema matches
   the build you plan to start. For a migration rollback, use the snapshot taken
   immediately before that upgrade and return to the previous build before starting.
   State written after the snapshot will be absent.
2. Move the current database and any matching `-wal`, `-shm`, and `-journal` files to
   a separate private recovery directory. Keep them together for investigation.
3. Copy the chosen snapshot to the original database path. Set its owner to the app's
   OS user and its mode to `0600`. Restore any matching bridge state and separately held
   keys needed by that instance.
4. Run SQLite `PRAGMA integrity_check` against the restored file and verify it returns
   `ok`. Start the matching build, sign in, and compare the active batch, open runs
   and Settings checks with the expected restored state.
