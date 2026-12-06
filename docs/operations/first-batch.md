# First batch runbook

## Start and reach the instance

Follow the [startup and offline admin bootstrap](../design/now-screen-notes.md#run-it).
Use a private data directory and separate private files for the password and master
key configuration. For this trial, run the built app in a dedicated systemd user
unit with its own environment and a free loopback port. Keep the credentials out
of the checkout, command arguments and logs.

Use the server-specific start script supplied with the instance to start its
transient unit. Stop it with `systemctl --user stop "$UNIT"` and follow its logs
with `journalctl --user -u "$UNIT" -f`. The start script recreates the unit with the
same database and configuration. See [database backup and restore](database-backup.md)
for snapshots and migration rollback.

From your workstation, forward the same port on both ends. Use the server access
details and port supplied with the instance.

```sh
ssh -N -L "127.0.0.1:${PORT}:127.0.0.1:${PORT}" "$SSH_TARGET"
```

Open `http://127.0.0.1:$PORT/` and sign in as the first admin. Confirm Now and
Settings load before adding any connections.

## Set up through Settings

| Section | Input | Requires a secret |
| --- | --- | --- |
| Connections → GitHub | A fine-grained token restricted to this repository, with **Issues: Read and write** and **Pull requests: Read-only**. GitHub includes Metadata read access. Test the connection. | Yes |
| Connections → Agent runtime: T3 Code | The scoped bearer created below. The bridge and Settings health checks share this stored key. | Yes |
| Projects | Add this repository as `owner/name` with default branch `main`. Set one agent in parallel and choose the fix-round limit. The standalone model picker offers `default` for work and review. Test repository issue access after adding the GitHub token. | No |
| Servers | Add two Settings entries using the configured worker and reviewer names. Set worker/reviewer/gate slots to 1/0/0 and 0/1/0 respectively. | No |

GitHub's project test checks issue reads. The write permission covers issue
comments and labels, and PR read access covers observing linked pull requests.
The Settings token needs no repository contents permissions. Agent Git and PR
access comes through the configured T3 Code workers.

### Issue the T3 Code bearer

Run this on the T3 Code host as the account running the server. Set
`T3_BASE_DIR` to that server's T3 Code data directory. Issue the bearer just
before setup so its 24-hour lifetime covers the first batch.

```sh
t3 auth session issue --base-dir "$T3_BASE_DIR" --ttl 24h \
  --scope orchestration:read --scope orchestration:operate --token-only
```

Paste the output into **Settings → Connections → Agent runtime: T3 Code →
Add access token**. Both server entries use this one bearer against the shared
loopback origin. T3 Code lists active sessions under **Settings → Sharing &
access** and `t3 auth session list`.

The trial bearer expires after 24 hours. Expiry can interrupt new starts, status
checks and cancellation or recovery calls while runs are still open. For a batch
that may outlast the token, issue a bearer with a longer approved lifetime or
schedule rotation before expiry. Replace it in Settings and repeat the connection
and server tests. The wrapper reads the replacement on its next operation.

## Configure the server mapping

The instance loads `config/first-batch-runtime.mjs` through
`APP_T3CODE_TRANSPORT_MODULE`. That path re-exports the example wiring in
`config/examples/` so existing start scripts can keep using it. Use the
[example JSON](../../config/examples/first-batch-runtime.json) as a reference
and keep actual values in the mode-0600 JSON file named by
`APP_FIRST_BATCH_RUNTIME_CONFIG`. It defines the `repository`, the local
`healthPort` and `healthSecret`, the durable `storeDirectory`, the private `reportDirectory`, and
a `servers` object keyed by the names used in Settings. Each server entry
supplies `endpoint` (HTTPS or loopback HTTP origin), `projectId` for this
repository, and `model` with `provider` (T3 Code provider instance ID),
`name`, and optional provider `options`. Apply the server mapping before
testing and scheduling. The Settings bearer must work on each mapped endpoint.
For this batch the two names reserve separate roles on one machine. Map both
to the same loopback origin and dedicated T3 Code project. Use a separate
checkout for that project and configure the model and options per role. The
factory reads the write-only Settings key for each operation, including after
replacement.

Before starting a build with authenticated health checks, add `healthSecret`
to the existing private JSON. Generate it with
`node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))'`
in a private shell and store it with the other private configuration.
Point `APP_T3CODE_HEALTH_URL` and `APP_T3CODE_SERVER_HEALTH_URL` at the loopback
HTTP listener's `/connection` and `/server` routes on `healthPort`. The latter
receives the Settings name in `server`. The wrapper adds the
`X-First-Batch-Health-Secret` header for Settings checks. The app's report URL is `/api/agent/reports` at the
first `APP_ORIGINS` origin. Use a separate 32-byte `APP_REPORT_SIGNING_KEY`,
keep the listener private, and confirm that the worker can access its private
report socket and that the relay can reach the report URL. See the
[runtime wiring notes](../design/runtime-notes.md#engine-and-http-wiring) and
[report intake ADR](../adr/0003-agent-reports.md). Confirm how to reconcile a cancel
if the factory has no run-specific worker-stop probe.
The bridge can send fixes to the original worker thread. A fresh launch uses
the mapped model if the request omits one. A resumed fix can inherit its
thread's model. The wrapper maps pending starts the same way as new starts and
forwards the recovery signal and blocked launch keys. Both recovery hooks
are required at startup. Relay recovery needs the original report directory,
signing key, and bridge stores.

## Accepted report credential risks

- The relay and agent share an OS user. Other processes under that user can reach the
  reporter socket or read the reporter's environment while it sends.
- The report credential with late-receipt scope has no expiry. If the run has no stored
  report, that credential can store one late report and its audit entry after closure.
- Revoking an issued report credential requires rotating `APP_REPORT_SIGNING_KEY`.
  Rotation invalidates credentials already issued to open runs as well.

See the [report intake ADR](../adr/0003-agent-reports.md) for the credential scopes.

## Run the batch

1. In **Settings → Connections**, use **Add token** for GitHub and
   **Add access token** for T3 Code. In **Servers → Add server**, add both
   configured names with the slot counts above. In **Projects → Add project**,
   enter this repository, branch `main`, one agent in parallel, and the default
   work and review models.
2. Press **Test** in this order, waiting for **Passed** after each click:
   **GitHub**, **Agent runtime: T3 Code**, the repository in **Projects**, then
   the worker and reviewer in **Servers**. A healthy setup shows both
   connections **Connected**, the repository test **Passed**, and both entries
   **Reachable** with one free slot each. The two server tests check their
   shared endpoint.
3. In this repository's GitHub **Issues** tab, choose **New issue** once for
   each [starter issue](first-batch-issues.md). Copy its title and body, apply
   exactly the specified size and risk labels in the label picker, and submit.
   Create the named labels first if they are missing. Record the three issue
   numbers. After the next issue poll, check that Now shows all three under
   **Up next** with low risk. The board displays XS and S as **S**. Check the
   exact size labels in GitHub.
4. [Provision the draft](#provision-the-draft) for those issue numbers. On Now,
   check the batch is **Draft** with three queued cards and no active runs.
   Choose **Start** on that batch. Expect **Running**, one card moving to
   **Working**, and the other two waiting. After a PR report, the first card
   should move to **Review** on the separate reviewer server.
5. Check each proposed PR at its reported head with `npm run check` and record
   the review outcome. The owner handles the merge decision for this slice.
   Use **Pause** to stop new assignments or **Stop** to request cancellation.
   Verify the run and worker stop before releasing a held slot.

### Provision the draft

Now controls existing batches. Create the draft offline from the checkout
using the production database helpers. Set `UNIT`, `START`, and `DB_FILE` to
the instance's unit, start script and database path. Set `REPO` to the Settings
repository and `ISSUE_1`, `ISSUE_2`, and `ISSUE_3` to the recorded numbers in
draft order. Stop the instance, run the command, then use `"$START"` to bring
it back before opening Now.

```sh
systemctl --user stop "$UNIT"
node --input-type=module - "$DB_FILE" "$REPO" "$ISSUE_1" "$ISSUE_2" "$ISSUE_3" <<'NODE'
import { addCardToBatch, findCardBySource, getOpenMembership, insertBatch,
  listProjects, openDatabase, transaction } from './dist/db/index.js';
const [file, repo, ...issues] = process.argv.slice(2);
if (issues.length !== 3 || new Set(issues).size !== 3 ||
    issues.some((id) => !/^[1-9][0-9]*$/.test(id))) throw new Error('Use three distinct issue numbers.');
const db = openDatabase(file);
try {
  const batch = transaction(db, () => {
    const project = listProjects(db).find((p) => p.enabled && p.repo === repo);
    if (!project) throw new Error('The project must exist and be enabled.');
    const cards = issues.map((id) => findCardBySource(db, project.id, id));
    if (cards.some((card, i) => !card || card.stage !== 'up_next' ||
        card.risk !== 'low' || card.size !== ['xs', 'xs', 's'][i] ||
        getOpenMembership(db, card.id))) throw new Error('Check the imported cards and labels in Now.');
    const at = Date.now();
    const id = insertBatch(db, { project_id: project.id, name: 'First batch', parallel_limit: 1 }, at);
    for (const card of cards) addCardToBatch(db, { batch_id: id, card_id: card.id }, at);
    return id;
  });
  console.log('Draft batch', batch);
} finally {
  db.close();
}
NODE
"$START"
```

## Deploy the fix-round bridge

Run this procedure on the owner's go. Main must contain both task 14 and the
instance wrapper with its recovery hooks. Use the instance checkout and the
same user unit. The agents' checkout is separate.

Set `INSTANCE_DIR`, `UNIT`, `START`, `DB_FILE`, and `PORT` to the live
instance's paths, unit, and port. Set `PRIVATE_DIR` to a separate mode-0700
directory for rollback configuration. Set `STORE_DIR` and `RELAY_DIR` from
`storeDirectory` and `reportDirectory` in its private runtime JSON. Set
`PREVIOUS_REF` to the commit that supplied the running build's static assets
and transport wrapper. Set `WIRING_REF` to the commit in main that integrates
the updated wrapper. Make Node and npm available on `PATH`.

Before the stop, record the running batch's state, members and holds in Now.
The first batch has a held card, issue #16. Its hold, stage and head must
survive. Use a window with zero open runs and no cards ready to dispatch so the
upgrade and a rollback preserve the same work.

```sh
set -eu
umask 077
test -z "$(git status --porcelain)"
git fetch origin
git merge-base --is-ancestor 70135aa origin/main
git merge-base --is-ancestor "$WIRING_REF" origin/main
git cat-file -e "$PREVIOUS_REF:config/first-batch-runtime.mjs"
BACKUP=$(mktemp -d "$INSTANCE_DIR/bridge-upgrade.XXXXXXXX")
cp -a dist "$BACKUP/dist"
PRIVATE_ROLLBACK=$(mktemp -d "$PRIVATE_DIR/bridge-upgrade.XXXXXXXX")
cp -a "$INSTANCE_DIR/config" "$PRIVATE_ROLLBACK/config"
cp -p "$START" "$PRIVATE_ROLLBACK/start"

backup_databases() {
  mkdir -p "$1/bridge"
  node --input-type=module - "$DB_FILE" "$STORE_DIR" "$1" <<'NODE'
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const [app, stores, target] = process.argv.slice(2);
function copy(source, destination) {
  const db = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try { db.prepare('VACUUM INTO ?').run(destination); }
  finally { db.close(); }
}
copy(app, join(target, 'app.db'));
for (const file of readdirSync(stores)) {
  if (/^host-\d+\.db$/.test(file)) copy(join(stores, file), join(target, 'bridge', file));
}
NODE
}

backup_databases "$BACKUP/before-stop"
systemctl --user stop "$UNIT"
backup_databases "$BACKUP/stopped"
git switch main
git merge --ff-only origin/main
npm ci
npm run build
"$START"
```

Give the app up to 35 seconds for startup and relay verification. Check the unit
and startup logs, then probe the loopback listener and the protected report route.

```sh
systemctl --user is-active "$UNIT"
journalctl --user -u "$UNIT" -n 30 --no-pager
ORIGIN="http://127.0.0.1:$PORT"
curl --fail --silent --show-error "$ORIGIN/sign-in" >/dev/null
test "$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --header 'Content-Type: application/json' --data '{}' "$ORIGIN/api/agent/reports")" = 401
find "$RELAY_DIR" -type s -print
```

Sign in through the existing tunnel. In **Now**, compare the batch state,
membership, active-run count and held #16 card with the baseline. At this
zero-open-run cutover, the relay socket listing should be empty. In **Settings**,
verify both connections and servers are healthy and the report relay recovery
warning is absent. The pre-existing cancellation-evidence notice can remain
on a server without a worker-stop probe.

### Roll back a failing deployment

Use the same shell variables and the stopped snapshot. Stop the replacement
before moving SQLite files. Preserve its database and sidecars separately
from the restored copy.

```sh
if systemctl --user is-active --quiet "$UNIT"; then systemctl --user stop "$UNIT"; fi
git switch --detach "$PREVIOUS_REF"
mkdir "$BACKUP/failed"
if [ -d dist ]; then mv dist "$BACKUP/failed/dist"; fi
cp -a "$BACKUP/dist" dist
for file in "$DB_FILE" "$DB_FILE-wal" "$DB_FILE-shm" "$DB_FILE-journal"; do
  if [ -e "$file" ]; then mv "$file" "$BACKUP/failed/"; fi
done
cp -p "$BACKUP/stopped/app.db" "$DB_FILE"
mv "$STORE_DIR" "$BACKUP/failed/bridge"
cp -a "$BACKUP/stopped/bridge" "$STORE_DIR"
mv "$INSTANCE_DIR/config" "$PRIVATE_ROLLBACK/failed-config"
cp -a "$PRIVATE_ROLLBACK/config" "$INSTANCE_DIR/config"
cp -p "$PRIVATE_ROLLBACK/start" "$START"
"$START"
```

Repeat the probes and compare Now and Settings with the recorded baseline.
