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
same database and configuration.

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
| Connections → Agent runtime: T3 Code | A dedicated expiring T3 Code bearer accepted by the configured endpoints, with orchestration read and operate scopes for the v2 bridge. The bridge and Settings health checks use the same stored key. | Yes |
| Projects | Add this repository as `owner/name` with default branch `main`. Set one agent in parallel and choose the fix-round limit. The standalone model picker offers `default` for work and review. Test repository issue access after adding the GitHub token. | No |
| Servers | Add named worker and separate reviewer servers, with one `worker` slot and one `reviewer` slot respectively. Enter the `gate` capacity you intend to reserve, or zero for this trial. Test each server after its health endpoint is configured. | No |

GitHub's project test checks issue reads. The write permission covers issue
comments and labels, and PR read access covers observing linked pull requests.
The Settings token needs no repository contents permissions. Agent Git and PR
access comes through the configured T3 Code workers.

## Configure the server mapping

The instance loads `config/first-batch-runtime.mjs` through
`APP_T3CODE_TRANSPORT_MODULE`. The private JSON file named by
`APP_FIRST_BATCH_RUNTIME_CONFIG` defines the `repository`, the local
`healthPort`, the durable `storeDirectory`, the private `reportDirectory`, and
a `servers` object keyed by the names used in Settings. Each server entry
supplies `endpoint` (HTTPS or loopback HTTP origin), `projectId` for this
repository, and `model` with `provider` (T3 Code provider instance ID),
`name`, and optional provider `options`. Apply the server mapping before
testing and scheduling. The Settings bearer must work on each mapped endpoint.
Keep the bearer in Settings. The factory reads that write-only key for each
operation, including after replacement.

Point `APP_T3CODE_HEALTH_URL` and `APP_T3CODE_SERVER_HEALTH_URL` at the local
health listener's `/connection` and `/server` routes. The latter receives the
Settings name in `server`. The app's report URL is `/api/agent/reports` at the
first `APP_ORIGINS` origin. Use a separate 32-byte `APP_REPORT_SIGNING_KEY`,
keep the listener private, and confirm that the worker can access its private
report socket and that the relay can reach the report URL. See the
[runtime wiring notes](../design/runtime-notes.md#engine-and-http-wiring) and
[report intake ADR](../adr/0003-agent-reports.md). Confirm how to reconcile a cancel
if the factory has no run-specific worker-stop probe.
The bundled bridge launches new threads. Resuming the original worker thread
for a fix still needs transport support. Agree on how to handle review changes
before relying on a fix in the same thread.

## Run the batch

1. While waiting for credentials, both entries in **Settings → Connections**
   say **Not set up** and their **Test** buttons are disabled. Enter both keys
   there. Press **Test** beside **GitHub**, then **Test** beside **Agent runtime:
   T3 Code**. Wait for **Passed** on both.
2. In **Settings → Projects**, add this repository with branch `main` and one
   agent in parallel. Press the project's **Test**. In **Settings → Servers**,
   add the two mapped names with one worker slot on one server and one reviewer
   slot on the other. Press **Test** on each server. Wait for all three tests
   to pass before proceeding.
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
