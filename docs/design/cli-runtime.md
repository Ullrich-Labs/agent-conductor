# Claude Code and Codex over SSH

This checkout supplies the Slice 3 adapter and an OpenSSH transport. The trial
uses the existing `AgentRuntime` interface with a separate app, database and stub
runner. T3 Code retains production routing authority. The live runner and
second-person batch are outstanding.

## Runner contract

| Operation | Behavior |
| --- | --- |
| Start | The app binds the Settings server to its runner identity in SQLite before the first SSH dispatch. The runner journals the reference and launch key before any worktree or process side effect. A replay returns the original dispatch. |
| Lookup and recover | Lookup uses the persisted pin and the original dispatch evidence. On an unused server, lookup can save the pin after a crash between the outbox claim and the first dispatch. Start, recovery and lookup share the same journal lock. If lookup can prove absence, it commits a tombstone before replying. A later start, recovery or lookup of that key returns the kept refusal. Recover starts only a reservation known to be unsent. |
| Resume and remind | A fix gets a new launch key and uses the exact parent's saved worktree and CLI session. Capture the UUID from the CLI's structured session-start output and record it with the repository and worktree. Reject a missing or mismatched parent. Hold a per-session turn lock across fixes and reminders until worker stop is proved. Each reminder has its own dedupe key and scoped dispatch evidence. |
| Observe and cancel | Read the durable run record and occurrence revision. Keep ended records for as long as the app can retry them. Cancellation confirms the exact supervised workers, including accepted reminders. Detached processes remain unchecked. |
| Report | Read the accepted [ADR 0003](../adr/0003-agent-reports.md) report from the app. CLI output and exit status describe the worker. |

All definitive negative replies echo the original reference and reminder dedupe key
when applicable. A late or crossed reply, uncertain spawn, corrupt or missing
journal, or unproved stop leaves the run unresolved. An unavailable or changed
runner cannot accept a launch or reconcile the old key. A pin mismatch makes the
server unavailable in Settings and opens a Needs you entry for an affected run.
Restore the original journal or resolve the run through the existing owner
process. Do not repoint a registered server to a replacement ledger.

Keep supervision independent of the SSH connection so a disconnect leaves the
existing turn running. Return a definitive missing reminder only if the runner
can rule out accepted or in-flight delivery of that exact key.

Generate the identity from 32 random bytes at first journal creation and store the
lowercase hex value in the durable journal's metadata outside the checkout, under
the runner account's private state directory. A new journal gets a fresh identity.
The runner verifies that identity before accepting a mutation or asserting absence.

## SSH and permissions

The live transport must invoke OpenSSH without a shell. Use `-F none`, `-T`,
`BatchMode=yes`, `StrictHostKeyChecking=yes`, the inventory's named
`UserKnownHostsFile`, `GlobalKnownHostsFile=none`, `VerifyHostKeyDNS=no`,
`UpdateHostKeys=no`, and `ClearAllForwardings=yes`. Disable agent and X11
forwarding. Place `--` before the destination and run one fixed runner entry
point. Use an existing SSH agent or managed identity file. Follow the
[inventory policy](../operations/ssh-inventory.md) for validating the host key
out of band. Keep SSH and provider credentials outside Git and app configuration.
Handle application keys under [ADR 0002](../adr/0002-local-auth-and-keys.md).

The SSH process receives only `PATH=/usr/bin:/bin`, `HOME`, `SSH_AUTH_SOCK`,
and `LANG=C`. The app checks the deadline wrapper once as it configures the
transport and stops startup if the wrapper is missing or incompatible.
On the app host, `/usr/bin/timeout` by default enforces a five-second health deadline
and a ten-second deadline for runner exchanges, including start and cancel.
The local watchdog enforces the deadline even if the app exits. On app
shutdown or an aborted exchange it forwards termination, escalates after a
one-second grace period, and reaps the SSH client before shutdown returns.
A killed SSH connection leaves any remote worker to journal reconciliation.

Use one bounded UTF-8 JSON request and reply over stdin and stdout per exchange.
The request envelope contains `identity` and `request`, with `reporting` present
only for `enable-relay`. The fixed remote entry point is
`app-cli-runner`. Every reply includes the runner identity.
The prompt or reminder is limited to 128 KiB including report instructions. Cap
the full request at 1 MiB and cap stdout and stderr at 64 KiB each. Treat
oversized or malformed messages as unclear. Never log stdin, raw CLI output,
or reporting credentials.
Pass repository data and prompts as data, with the prompt on CLI stdin. Keep
checkouts in an allowlisted, case-insensitive repository map and validate Git
refs before using them. The live runner must also validate the resolved checkout
and base before creating its worktree.

| Role | Claude Code | Codex |
| --- | --- | --- |
| Review | `--permission-mode plan` | `--sandbox read-only` |
| Work and fix | `--permission-mode acceptEdits` | `--sandbox workspace-write` |

Claude uses non-interactive print mode with permission prompts disabled. Codex
uses `exec --json` with approval requests disabled and workspace network access
off. The runner must separately enforce read-only mounts for review and limit
work/fix writes to the worktree and private scratch space. Deny arbitrary
worker egress. The CLI needs its approved provider endpoints, and the trusted
reporter needs the app's HTTPS origin. The runner may fetch the approved
repository as part of worktree preparation. Work/fix publication needs a
separately approved, repository-scoped path outside the worker sandbox.

## Dispatch evidence and relay

Pass the pinned model and effort explicitly. Disable Claude Fast mode and
request Codex's standard tier. The health probe is advisory. Every start and
reminder must return evidence of the effective model, effort, speed and
permission mode for the exact dispatch. The evidence comes from resolved
runtime metadata. A mismatch stops the supervised run and cannot enable a
relay. Missing evidence during startup keeps acceptance unresolved. Exact flags
and evidence sources for the pinned CLI versions must be verified on the
approved host before live use. [Claude Code project](https://github.com/anthropics/claude-code), [Codex CLI options](https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs).

Failure to open the relay or confirm a stop after dispatch acceptance leaves
the original launch unresolved. The app reconciles that key before allowing
another attempt.

After checking the evidence, the app sends the run-scoped bridge credential in
a separate private exchange for that dispatch. The trusted reporter keeps it
only in memory. The supervisor exposes an opaque local relay to the CLI and
allows submissions while the verified turn is active. The reporter POSTs the
bounded ADR 0003 body over TLS to the first `APP_ORIGINS` entry, which must
resolve and be reachable from the runner. It refuses new submissions after the
turn ends or is cancelled. The app also rejects submissions after the app run
closes. Relay loss on runner restart is recovered by looking up the exact
active turn and reissuing the same scoped credential from the app signing key.
Keep credentials out of prompts, CLI environments, arguments, journals and
logs. The relay has the same OS-user trust limit as the T3 bridge.

## Trial configuration and remaining work

`APP_CLI_SSH_INVENTORY` points to a private JSON file with a `hosts` array.
Each entry provides the Settings `name`, SSH `host`, `user`, optional `port`,
absolute `knownHosts` file, journal `identity`, repository `projects` map,
and a `profile` with `provider` (`claude` or `codex`), exact `model` and
`effort`. `APP_CLI_SSH_TRANSPORT_MODULE` names a trusted module exporting
`createCliSshTransport()`, such as the built `dist/runtime/openssh-transport.js`.
The executable loads this configuration and rejects mixing it with T3 Code.
Settings can test configured server names.

`npm run check` exercises the transport with a fake SSH executable and stub
CLIs. A second person using macOS or BSD must have a coreutils-compatible
deadline wrapper, such as `gtimeout`. Configure its absolute path as the
second argument to the built-in `createCliSshTransport` from a trusted
transport module, using `undefined` as the first argument for the default SSH
executable. On a Linux machine with OpenSSH client and server installed, run
`APP_TEST_OPENSSH=1 node --test test/cli-openssh.test.ts` to also use a temporary
loopback-only SSH server. The trial pins its host public key and verifies
rejection of a different key. It uses a throwaway Git repository, a separate
SQLite journal and app database, and a loopback HTTP report listener. Both paths
cover a lost start reply, app restart and lookup of the original worker, the
stub-observed profiles, private reporting, and cancellation of that worker
while another remains active.

The fixture covers the initial start and recovery path. Before a second-person
batch, the live runner needs session resume and reminder handling, recovery
after a runner restart, OS-enforced mounts and egress controls, an approved
checkout and publication path, and reachability to the isolated app over HTTPS.
On the approved account, verify effective model, effort, speed and permissions
from each pinned CLI's real dispatch metadata.
