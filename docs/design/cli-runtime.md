# Claude Code and Codex over SSH

This checkout supplies the Slice 3 adapter, OpenSSH transport, and a Linux
runner. The isolated trial exercises the existing `AgentRuntime` interface
with fake provider executables, a separate app database, and a disposable Git
repository. T3 Code retains production routing authority.

## Runner contract

| Operation | Behavior |
| --- | --- |
| Start | The app binds the Settings server to its runner identity in SQLite before the first SSH dispatch. The runner journals the reference and launch key before any worktree or process side effect. A replay returns the original dispatch. |
| Lookup and recover | Lookup returns the original dispatch evidence and separate evidence for the current turn. The adapter uses the current turn's key when reopening a report relay. On an unused server, lookup can save the pin after a crash between the outbox claim and the first dispatch. Start, recovery and lookup share the same journal lock. If lookup can prove absence, it commits a tombstone before replying. A later start, recovery or lookup of that key returns the kept refusal. Recovery resubmits the original app request only against a durable, unclaimed start or reminder reservation. |
| Resume and remind | A fix gets a new launch key and uses the exact parent's saved worktree and CLI session. Record the session UUID attested by the trusted launch verifier with the repository and worktree. Reject a missing or mismatched parent. Hold a per-session turn lock across fixes and reminders until worker stop is proved. Each reminder has its own dedupe key and scoped dispatch evidence. |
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
refs before using them. The runner verifies the resolved checkout root and
peels the selected base to a commit before preparing an independent local Git
checkout. The worker has no mount of the source checkout or its Git metadata.

| Role | Claude Code | Codex |
| --- | --- | --- |
| Review | `--permission-mode plan` | `--sandbox read-only` |
| Work and fix | `--permission-mode acceptEdits` | `--sandbox workspace-write` |

Claude uses non-interactive print mode with permission prompts disabled. Codex
uses `exec --json` with approval requests disabled and workspace network access
off. Bubblewrap mounts the review checkout read-only and the work and fix
checkouts writable. Each session has private writable scratch space and the
worker gets a private temporary filesystem. System binaries and libraries are
mounted read-only. The worker gets a separate network namespace without
external routes. Its report socket reaches the trusted relay outside that
namespace.
Each turn starts in a fresh read-only CLI home with runner-generated config.
The checkout is exposed separately as an additional tool directory.
Claude runs in safe mode with local settings sources disabled, explicit
read-only settings, and strict MCP config with an empty server list. Codex
uses the read-only `CODEX_HOME`, marks both directories untrusted, and disables
hooks and repository rules. Files a worker puts in scratch or the checkout
do not become the CLI home or its startup configuration on a later turn.
The worker has a private PID namespace with no procfs mount, and worker
stdout and stderr are discarded.
The runner requests a local shallow fetch of the pinned commit with its own
20-second deadline. Fetch and checkout run outside the journal write transaction.
Host-side Git runs only in the trusted source or the fresh checkout before the
worker takes control. Any later trusted Git operation must rebuild the
worker-writable Git metadata or isolate it from repository config and hooks.
Work and fix publication needs a separately approved, repository-scoped path
outside the worker sandbox.

## Dispatch evidence and relay

Pass the pinned model and effort explicitly. Disable Claude Fast mode and
request Codex's standard tier. The health probe is advisory. Every start and
reminder must return evidence of the effective model, effort, speed and
permission mode for the exact dispatch. Only a runner-side verifier can
attest the resolved profile and selected session for the exact sealed
invocation. The seal covers the executable path and file metadata, argv,
environment, selected session and generated configuration bytes. A verifier
must use a trusted configuration-resolution source outside the worker and
bind its attestation to that seal. The runner rechecks the seal against an open
executable file descriptor and passes that descriptor to Bubblewrap for the
read-only bind. Operators must replace provider executables atomically when
upgrading them. Worker output cannot supply evidence. Bubblewrap reports
namespace readiness on a separate descriptor and the supervisor checks the namespace owner's identity before
recording acceptance. The readiness signal describes the sandbox. Required
native evidence that is unavailable stays unknown and withholds dispatch.

### Offline native verification and isolation

The host supervisor owns the checker input and evidence channel. Bubblewrap
gives the pinned CLI a separate network-denied namespace with private procfs,
a read-only sealed config and a fresh home or runner-owned native store.
The checker receives neither prompts nor login state. It limits output and
time, rejects duplicate or conflicting replies and rechecks the seal.

| CLI | Verified offline | Unverified or dependent on runtime |
| --- | --- | --- |
| Claude Code 2.1.339 | The diagnostic SDK `initialize` reports current permission mode, Fast mode and the selected fresh UUID. | The SDK reply omits the selected model and effort. Stock supervision skips the diagnostic and withholds launch. Saved session lookup needs a trusted store. |
| Codex 0.174.0 | Local app-server `config/read` and `thread/resume` agree on model, effort, service tier and sandbox mode. The checker translates the sealed effort override into the native resume config. `thread/read` and `thread/resume` select the exact same stored UUID. | The actual `exec resume` worker with the isolated native store, absent worker procfs, and subscription authentication still needs verification. Service acceptance and billing require provider access. |

The offline Codex provisioner uses `thread/start` and `thread/name/set` to
persist an empty session without a model turn. It records the run and turn
IDs, UUID, canonical store path, device, inode and contents digest in a
supervisor-owned slot outside worker mounts. The retained store allows one
rollout and an empty `config.toml` mount point. Codex may write
`skills/.system`, SQLite files, an installation ID, and an empty read-only
config stub during probes. Probe directories are disposable. A second
app-server reads and resumes the UUID from a private copy before the
provisioner returns the sealed `exec resume` invocation and attestation.

The offline worker fixture resumes the exact rollout from a read-only bind.
Its working directory is `/work`, with `CODEX_HOME` at `/cli-home`. Stock
SSH dispatch still withholds native launches and returns
`codex-session-provisioner-required` for fresh Codex starts. A writable store
handoff, continued history verification, and native worker resume remain open.
Bubblewrap mounts config and store by path after the seal check. A same-user
host process could replace them in that interval. This trial accepts that
host-side check-to-bind race.
[Bubblewrap source](https://github.com/containers/bubblewrap/blob/v0.11.1/bubblewrap.c), [Codex CLI options](https://github.com/openai/codex/blob/main/codex-rs/exec/src/cli.rs).

The worker network namespace has no external routes. In the fixture, the
supervisor opens a per-turn Unix socket for a fixed POST route at one host
loopback port. It injects a synthetic bearer held on the host, discards
upstream response headers and body, and rejects redirects, Connect tunnels,
upgrades and arbitrary destinations. It accepts JSON bodies up to 4 KiB and
one in-flight submission. Same-turn tools can send up to four 2 KiB `input`
strings to the configured receiver. The socket closes at turn end. Stock
workers get no provider socket. Both relays use direct outbound connections
independent of inherited proxy settings. Real egress needs a provider-compatible transport and a
managed forwarder with hostname, TLS and route policy. Host firewall owner
rules alone cannot distinguish the CLI and its tools when both share a UID.

Keep real subscription login state and refresh on the host. Read-only
credential mounts would still expose the credentials to same-user tools.
A provider-supported broker would need to present only a scoped operation
to the worker, preserve the fresh per-turn home and handle refresh and
revocation on the host. Subscription resume still needs validation of
`account_scoped`, the `vscode` source, and the `offline-verifier` originator
on provisioned session metadata.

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
Each turn allows up to four open report connections, one in-flight
submission, and four admitted submissions. Overload returns HTTP 429 when
the server can accept the connection. Cancellation stops admitting reports
and aborts any upstream report request.

## Trial configuration and remaining work

`APP_CLI_SSH_INVENTORY` points to a private JSON file with a `hosts` array.
Each entry provides the Settings `name`, SSH `host`, `user`, optional `port`,
absolute `knownHosts` file, journal `identity`, repository `projects` map,
and a `profile` with `provider` (`claude` or `codex`), exact `model` and
`effort`. `APP_CLI_SSH_TRANSPORT_MODULE` names a trusted module exporting
`createCliSshTransport()`, such as the built `dist/runtime/openssh-transport.js`.
The executable loads this configuration and rejects mixing it with T3 Code.
Settings can test configured server names.

The Linux runner requires Bubblewrap with user, PID, mount and network
namespaces and support for `--ro-bind-fd`. On Ubuntu 24.04, verify the AppArmor
policy grants Bubblewrap the unprivileged user namespace permissions it needs.
Keep the host's restrictions enabled. The SSH account's detached supervisor
must survive logout. On hosts
using systemd-logind, exclude that account from `KillUserProcesses` or run the
supervisor outside the SSH session scope under a linger-enabled user manager.
When installed, `prlimit` sets per-process CPU limits of 120 soft and 125 hard
seconds, 256 open files and a 128 MiB maximum file size. It disables core
dumps. The runner applies no explicit process resource limits without
`prlimit`. Aggregate sandbox memory and process-count limits are not enforced.

Create a private state directory outside Git and outside any directory the
worker sandbox mounts from the host, including `/usr` and `/usr/local`.
Use an absolute path short enough for the Unix sockets. Supply an owner-only JSON configuration file
with `state`, the local `projects` allowlist, the pinned `profile`, and the
absolute sandbox-ready CLI `executable`. `reportOrigin` names the app HTTPS
origin. A disposable app may use HTTP on IPv4 loopback.
`startupTimeoutMs` bounds verification, sandbox startup and recording startup
acceptance in the journal. It defaults to
30,000 milliseconds and accepts integers from 1,000 through 120,000. An SSH
exchange may expire while that supervised start is still pending. Initialize once with
`node dist/runtime/runner/main.js init "$RUNNER_CONFIG"` and pin the returned
identity in inventory. Configure the fixed SSH entry point `app-cli-runner` to
execute the built runner with `exchange` and the trusted absolute config path.
The SSH request provides neither the config path nor the executable.

Each exchange opens the same private SQLite journal. One write transaction
orders lookup tombstones, launch reservations and session locks. A detached
supervisor claims exactly one reservation and owns that CLI turn, its stop
confirmation and its relay. An SSH command or app restart leaves that
supervisor reachable through a private Unix socket. A new exchange reconnects
to the exact supervisor and can reissue the relay capability. The journal
records the owner's boot ID, PID namespace and process start time so a stale process ID
cannot establish ownership. A changed boot ID proves the old worker stopped.
On the same boot, if a starting or running turn loses its supervisor and has
no durable stop record, reconciliation returns unclear and preserves the
session lock. The sandbox has parent-death termination. Normal cancellation
records a confirmed stop after the owning supervisor observes the sandbox
process exit. Journal writes retry transient contention without holding a
lock across Git. If the supervisor cannot record acceptance before the startup
deadline or the evidence write retry budget expires, it terminates the
sandbox. The turn is unclear until the journal can confirm the stop.

The runner account can clear an orphaned turn explicitly with
`node dist/runtime/runner/main.js clear-stale "$RUNNER_CONFIG" "$REFERENCE" "$TURN_KEY"`.
The command requires the exact reference and turn key. On the same boot, the
operator's PID namespace must match the recorded supervisor's namespace
before checking that the supervisor is dead. If sandbox launch was issued, its
recorded PID namespace owner must also be proven dead. A missing process stamp
or inaccessible process is insufficient. A different boot ID is independent
stop evidence. Clearing releases the session lock and records its proof,
previous revision, operator UID and time in the private journal's
`stale_lock_audit` table. The SSH exchange exposes no lock-clearing operation.

`npm run check` exercises the transport with a fake SSH executable and stub
CLIs. A second person using macOS or BSD must have a coreutils-compatible
deadline wrapper, such as `gtimeout`. Configure its absolute path as the
second argument to the built-in `createCliSshTransport` from a trusted
transport module, using `undefined` as the first argument for the default SSH
executable. On a Linux machine with OpenSSH client, server and Bubblewrap installed, run
`APP_TEST_OPENSSH=1 node --test test/cli-openssh.test.ts test/cli-runner.test.ts`
to also use a temporary loopback-only SSH server. The trial pins its host public key and verifies
rejection of a different key. It uses a throwaway Git repository, a separate
SQLite journal and app database, and a loopback HTTP report listener. Both paths
cover a lost start reply, app restart and lookup of the original worker, the
stub-observed profiles, private reporting, and cancellation of that worker
while another remains active. The runner checks also exercise delayed launch
refusals and reminder deduplication. Only the Claude fixture tests binding a
new session through native CLI arguments and resuming it later. The Codex
fixture tests refusal of a fresh start and resume of pre-seeded, host-attested
fixture state.

A provider-backed trial needs the restricted network and subscription
mechanisms above, the missing Claude evidence, and proof that the Codex
worker reuses the provisioned session. A second-person batch also needs an
approved publication path and reachability to the isolated app over HTTPS.
