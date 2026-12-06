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
| Connections → Agent runtime: T3 Code | The bearer for the bridge health endpoints. Use a dedicated expiring T3 Code bearer with orchestration read and operate scopes for the v2 bridge. Test after the health endpoint is configured. | Yes |
| Projects | Add this repository as `owner/name` with default branch `main`. Set one agent in parallel and choose the fix-round limit. The standalone model picker offers `default` for work and review. Test repository issue access after adding the GitHub token. | No |
| Servers | Add named worker and separate reviewer servers, with one `worker` slot and one `reviewer` slot respectively. Enter the `gate` capacity you intend to reserve, or zero for this trial. Test each server after its health endpoint is configured. | No |

GitHub's project test checks issue reads. The write permission covers issue
comments and labels, and PR read access covers observing linked pull requests.
The Settings token needs no repository contents permissions. Agent Git and PR
access comes through the configured T3 Code workers.

## Wire the runtime before scheduling

Provide the bridge endpoint, T3 Code project ID for this repository on each
server, and provider-qualified work and review models. Map those in a trusted
local `createTransport(host)` factory named by `APP_T3CODE_TRANSPORT_MODULE`. The
factory needs access to its bearer, durable bridge storage and a private local
report directory. The write-only Settings bearer is used by health checks. The
factory gets its launch credential from its own private configuration.
Each report relay socket must be accessible on the host executing the agent's
report command. A remote T3 Code endpoint alone does not share that socket.

Set `APP_T3CODE_HEALTH_URL` and, for per-server tests,
`APP_T3CODE_SERVER_HEALTH_URL`, which receives the Settings server name in its
`server` query parameter. Configure a dedicated 32-byte
`APP_REPORT_SIGNING_KEY` and put the report origin reachable from the relay first
in `APP_ORIGINS`. Keep the listener private. See the
[runtime wiring notes](../design/runtime-notes.md#engine-and-http-wiring) and
[report intake ADR](../adr/0003-agent-reports.md). Confirm how to reconcile a cancel
if the factory has no run-specific worker-stop probe.
The bundled bridge launches new threads. Resuming the original worker thread
for a fix still needs transport support. Agree on how to handle review changes
before relying on a fix in the same thread.

## Run the batch

1. Once the project, both servers and runtime checks are ready, create the three
   [starter issues](first-batch-issues.md) with their GitHub labels. Confirm the
   imported cards show the expected sizes and low risk.
2. Arrange a draft batch for those three card IDs with parallelism one. Now
   controls existing batches. This revision has no create-batch screen or
   endpoint, so an approved offline provisioning step must create the draft
   first. The database layer exposes `insertBatch` and `addCardToBatch`.
3. In Now, verify the draft contains only the three selected cards, then start it.
   Check the first work report, PR and review before proceeding. Use Pause to
   stop new assignments, or Stop to request cancellation. Verify the run and
   worker stop before releasing a held slot.
4. Check each proposed PR at its reported head with `npm run check` and record
   the review outcome. The owner handles the merge decision for this slice.
