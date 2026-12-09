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

## Codex-first provider trial

Use the [owner trial plan](../operations/codex-trial-plan.md) to approve the
first Codex turn. Claude follows separately once its effective model and
effort can be attested.

**Login and request policy.** The proposal keeps the dedicated trial Codex
account's login under a private supervisor-side broker account.
Provider support and permission for this path are unverified. Keep access and refresh material out of worker mounts,
environment, arguments, procfs and replies. The worker has no usable login
of its own. Rehearse a pinned custom model provider with the Responses wire
API, WebSocket support off and OpenAI auth disabled in the worker. Its
loopback listener inside the worker namespace reaches the per-turn Unix socket. The
listener accepts one fixed operation. The host broker parses the worker's
request and re-originates it with the host's authorization and the approved
account scope. A native session that needs account-scoped login state inside
the worker blocks this design.

The offline fixture broker accepts only `POST /v1/responses` with the pinned
model, streaming enabled and one nonempty input string. Its fixed upstream
is IPv4 loopback with the Codex Responses route. It accepts one valid
admission and one in-flight request per turn, four sockets, an 8 KiB cap on
both the received body and the final serialized upstream request, 4 KiB of
input text and 32 KiB of upstream events. The fixture has a two-second body
deadline and an eight-second upstream deadline. The worker socket idle
timeout covers the body, refresh and upstream deadlines together. The
proposed live upstream deadline is 45 seconds. The fixture sets high effort,
`store: false` and a 512-token output request. The broker drops worker
headers, rebuilds the body and releases only projected text and completion
events after validation. It closes tunnels and upgrades and refuses
redirects. Native `exec resume` sends instructions, tools and history and
is expected to exceed the fixture cap. It also sends account headers the
fixture drops. Review the measured native request and event shapes, limits,
and account routing with the owner before authorizing any live allowance.

The fixture exercises fake refresh and explicit expiry. It records the
terminal audit outcome when a refresh is cancelled or expires, and holds
the slot until that refresh settles. The host broker below checks expiry
before listening and again before sending. Keep payloads, credentials,
account identifiers and raw upstream headers and errors out of audit logs.
JavaScript strings have no guaranteed erasure. The operator must settle
process isolation, swap and crash handling before accepting real tokens.

Tools in the same turn can use the socket to send their own text up to the
input cap and consume the single admission. They can include checkout data
and cause the approved subscription to process it. Use a disposable,
secret-free repository and record the owner's acceptance of that exposure.
Response projection blocks known literal credential echoes. The real
design still trusts the allowlisted upstream and the host broker.

**Exact proposed outbound allowlist.** The pinned executable identifies the
ChatGPT Codex backend and the OAuth endpoint. Native subscription traffic
has yet to confirm either route under the proposed policy.

| Name | Permitted operation |
| --- | --- |
| `chatgpt.com` | HTTPS on TCP 443, POST to `/backend-api/codex/responses` for the one model turn. |
| `auth.openai.com` | HTTPS on TCP 443, proposed POST to `/oauth/token` for host refresh with explicit approval. The worker socket cannot address it. |

No other names, ports, routes, redirects, upgrades, proxy settings, API-key
fallback, cloud or telemetry paths are included. Host-side DNS resolves only
the listed names through a trusted resolver. Validate returned addresses,
connect to the vetted public address without resolving it again, and preserve
the exact hostname in SNI, certificate verification and the HTTP host.
Use an owner-approved pinned trust bundle with an explicit rotation process.
The required certificate chain and native endpoint set remain live preflight
questions. The broker enforces host and route policy. Linux can also restrict
the broker UID's destinations and isolate the worker in a network namespace
with no external routes or DNS. IP filtering alone cannot prove a provider
hostname, and same-turn tool access to the socket remains possible.

### Approval 3 host broker

The local `launchLiveCodexTrial` host API stays outside the SSH exchange and
ordinary worker configuration. The operator derives the code tree from the
loaded runner and the verifier it will spawn. The approved entry point and
tree fingerprint must match those files. The launcher builds a read-only
GPT-6.2 Sol turn at high effort and standard speed with the fixed prompt and
a copy of the verified rollout. The broker checks owner approval and the
operator's one-use proof before invoking the mount plan. The plan receives
mount paths and identities for the broker, ledger, and report directories.
Credential access stays inside the broker.

The operator copies the executable and verified README into an owner-only
directory. It sets their modes to `0500` and `0400` and verifies the copied
bytes through the same read-only descriptors used for mounting. The
launcher passes the executable in child slot 4 and the other mount
descriptors starting at slot 5. `unshare` creates a private, recursively
non-propagating mount namespace. The verifier checks the README's pinned
identity and passes both inherited file descriptors directly to Bubblewrap.
It reopens and checks the other mount sources against their inherited
descriptors and checks aliases against the broker, ledger, and report
directories. Recursive sources and their ancestors need recognized native
filesystems. The broker needs its own persistent mount, and only its
`provider.sock` reaches the worker. The verifier and sandbox share a dedicated
process group with no controlling terminal. The launcher records that group in the locked ledger
directory before it opens the worker's startup gate. A private pipe stays
open through the turn. If the launcher dies, the verifier sees the pipe close
and kills the group. A later attempt refuses while the kernel still reports
that group or its status is unclear. The command requires host policy to
allow unprivileged user and mount namespaces. The bridge
preconnects to the Unix socket before the pinned Codex process starts. The
launcher returns a fixed reply with the attempt number and saved-session and
exit evidence to the host caller. Verify the launch and where that caller
writes its private report before the trial.

This boundary assumes the broker account and host administrator are trusted.
A process running as the broker user can read the private login directly and
can change the permissions or contents of files it owns, including the
temporary copies. The private copies and pinned descriptors protect the
handoff from changes to the original files and from path replacement by the
worker. In-place modification by a process with the broker user's privileges
remains a host-account risk.

The config lives in a private directory outside Git and all worker mounts.
Use an absolute path with no directory symlinks. Ancestors must be owned by
root or the broker user and have no group or world write permission. The
broker opens the directory by walking that verified ancestry. It resolves
the configuration, approval, trust bundle, login, spent marker and socket
relative to the open directory descriptor.

The private configuration supplies `live: true`, the expected subscription
`account`, a `responses` route with `host`, `path` and `addresses` fields,
an `attemptLimit` integer from 1 through 3, an `attemptState` record and
`caSha256` containing the
lowercase SHA-256 digest of the exact
`provider-ca.pem` bytes to use for TLS. The addresses are owner-approved
public IPv4 pins. The separately created, owner-only `owner-approval`
file contains the lowercase SHA-256 digest of the canonical directory
path, a NUL byte, and the exact UTF-8 configuration bytes, in that order.
The broker verifies the trust bundle against the approved digest and
passes the same bytes to TLS.

Use an independently retained, owner-only directory on persistent storage for
the trial ledger, outside the broker directory and worker mounts. The
`attemptState` config contains the absolute ledger file `path`, a fresh
UUID `id`, each directory's decimal `device:inode` pair in `brokerIdentity`
and `stateIdentity`, and the SHA-256 of the exact initial ledger bytes in
`initialSha256`. The owner provisions the `0600` ledger with keys `id`,
`spent` set to zero, and `refreshPending` set to false. The approval digest
covers those pins and the initial ledger digest.

The launcher locks the ledger directory through worker and broker cleanup.
Each reservation syncs the increased count there first, then syncs a marker
in the broker directory before reading the login or resolving a provider
name. Retain `approval-spent`, `approval-spent-2` and `approval-spent-3` as
each attempt is reserved. Both copies must agree. A missing ledger, changed
directory identity, or disagreement blocks the trial, including after a
crash between writes. Keep the ledger out of broker-directory restores.
Among trial participants, only the owner's own host account can reset both
records and approvals. The worker has access to neither record.

The broker reads `auth.json` through a read-only descriptor. It checks
the subscription mode, expected account, and expiry from the access
token claims. It refuses startup below 60 seconds and checks again at
admission. It re-originates the validated D-021 body with its host-owned
bearer and drops every worker header. It opens HTTPS on TCP 443 to a
pinned address in the broker's answer for the configured name. Any answer
outside that name's public pins fails closed. The TLS name and HTTP host
stay set to the approved hostname. The HTTPS client uses the explicit
trust bundle and connects to the pinned address directly. Startup rejects
proxy environment settings and Node's proxy switch. It refuses redirects,
upgrades and retries. Only the configured model and optional
refresh names are queried through the host's trusted resolver. Before
activation, verify the host egress rules for the resolver and provider pins.

A broker that reaches the model sends one request, limited to 65,536 bytes
before and after validation. It accepts a bounded event stream only when the
terminal result is the fixed `READY` reply. The worker receives rebuilt
local events. Raw provider content, headers and errors stay on the host.
Cancellation closes the bridge and aborts the model request.

Refresh defaults to off. An `allowRefresh: true` flag and a distinct `refresh`
route containing its own `host`, `path`, `addresses` and `clientId` must be in
the same owner-approved configuration. The approval digest covers both the
flag and the route. A startup lease that becomes too short while waiting for
the request may trigger one host-side refresh. The broker syncs a pending
flag in the ledger before sending the grant. An in-flight refresh has its own
deadline and continues through host-side write-back if the worker disconnects.
The broker saves a valid rotated refresh token in the private `0600` login
before validating the access token. If the response omits a new refresh
token, it retains the old one. It clears the flag only after it validates the
renewed account and saves the full login. A pending flag after interruption,
an ambiguous response or a write failure blocks later attempts with a fixed
owner re-login or reconciliation error. Under the ledger lock, recovery
removes interrupted write files after checking that each is a private,
owner-only regular file. It leaves the pending flag in place. The owner
resolves the dedicated login and reconciles the flag while preserving the
spent count. The sandbox receives only the local fixed response.

### Later milestone for a second operator

The Mac can run the app and OpenSSH transport with an absolute GNU
`gtimeout` path. The operator uses their own SSH key and pins the target
host key out of band. Use an independently controlled
Linux SSH target with Bubblewrap and user and network namespaces for the
worker. A Linux VM on the operator's Mac is a realistic route once those
features and private HTTPS report reachability pass. Keep runtime
configuration and credentials outside Git. macOS has no Bubblewrap or
Linux network namespaces. A native `sandbox-exec` replacement would need
its own isolation and egress proof. In T3 mode, the app on the Mac drives a
local T3 Code service through the existing bridge. That can exercise the
operator workflow and leaves the native CLI runner exit open.

The operator sets up and completes a separately approved two-card disposable
batch, with accepted reports, independent acceptance of the exact heads for
code changes, and confirmed cleanup. A shared Linux target demonstrates Mac
app operation only.
