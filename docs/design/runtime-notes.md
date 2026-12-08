# Agent runtime implementation notes

## T3 Code surface

The installed T3 Code 0.1.14 CLI documents `thread start`, `thread send`, `thread list`, and
`thread show`, with JSON output. Start accepts a project, message, provider/model options, and a
worktree base. Send targets a thread. Show includes state and recent messages. The thread commands
lack a caller-supplied launch key, definitive lookup by key, and run cancellation. A title or
prompt marker would leave a race after a lost start response.

The workflow commands offer keyed workflow starts and workflow cancellation for configured
workflows. Thread and turn operations use a separate interface.
The agent-facing thread launch tool accepts a `clientRequestId` for replay after a lost reply.
The thread list can filter by title, and the reader uses an already known thread ID. The
published tool surface does not offer a definitive lookup by request ID or document retention
for deduplication. The v2 orchestration interface bundled with 0.1.14 accepts caller-assigned
thread and message IDs, reads a thread projection, and targets interruption by native run ID.
The bundled v2 `orchestration.dispatchCommand` API also supports `message.dispatch`
with `queue_after_active`, which starts a distinct turn and preserves the thread and worktree.

## D-012 bridge trial

Use a new temporary T3 Code base directory, a loopback server, and one empty Git project. Register
only that project and issue an expiring T3 Code bearer with orchestration read and operate scopes.
Use the normal subscription for the provider. Give `T3CodeBridge` a fresh SQLite file, a private
local directory for report sockets, and the isolated server endpoint and bearer. Use a throwaway
app database and pass its stable `getInstallationId(db)` to the bridge. Use a freshly generated
signing key and `createAgentReports(...).bridgeCredential(runId)` to issue a report credential
for one test run.

1. Prepare a valid test report and a script that appends to a temporary text file until
   interrupted, with a short time limit. Start once through `T3CodeRuntime` with an explicit
   launch key. In the caller, drop the successful launch RPC response before the bridge reads
   it. Open a fresh bridge against the same SQLite file, look up the key, and compare the native
   run ID with the discarded response. Check that T3 Code has one thread and one run.
2. In that run, submit the JSON through the appended local relay command. Start the writer only
   if submission returns 204. Capture `ps -eo args=` in the report handler while the reporter is
   still running. Save only the marker match count. Check the original prompt, T3 Code transcript
   and database, provider transcript, bridge database, and logs for the synthetic marker.
3. Cancel through the adapter while the writer is running. Read the same native run and provider
   turn. Verify the run is terminal, its writer PID is gone, and the file stops changing. Look up
   the key again after cancellation and verify it still returns the same handle. Stop the test
   server and remove the disposable workspace, T3 Code data, and provider transcript.

| Check | Result from one real run on T3 Code 0.1.14 |
| --- | --- |
| Lost start reply | PASS. A fresh bridge recovered the accepted native run. The ended lookup and replay returned the original handle. T3 Code retained one thread and one run. |
| Private report delivery | FAIL, incomplete live evidence. The writer ran after the relay returned 204. The saved prompt, command arguments, both transcripts, state files, and logs had zero matches for the run's bearer format. A model-options assertion exited before saving the live `ps` result. The regression test separately verified the exact synthetic bearer was absent from the reporter's live arguments during an authenticated submission. |
| Confirmed cancellation | PASS. T3 Code recorded the exact run and its provider turn as interrupted and cleared the active run. The writer PID was gone and the file stopped changing. |

The bridge reserves the launch key before validating the parent and uses the stable installation ID to derive
its logical reference and message ID. A fresh launch derives a thread ID from that reference.
A fix stores the existing worker's thread ID with a new launch key and message ID. The parent
handle must match this installation's stored launch and the request's project, and the projected
thread must still be available in that project. Archived and deleted threads are refused.
A completed worker turn remains a valid target while its thread is available.

Lookup matches the message ID to a native run in that thread. Pending validation, a lost reply,
and an acknowledged dispatch with a missing run record all return an unclear outcome. The engine
opens its start-unclear entry at the existing deadline and can continue looking up the original key.
The outbox can replay a reservation before the bridge crosses its durable WebSocket send boundary.
The replay uses the original command and message IDs. After that boundary, recovery uses lookup
through the original message ID. The bridge retains definite pre-send and API refusals on the
original key. A confirmed missing or archived thread produces a gone observation for its
active run. A visible queued run has an explicit queued observation. The loop uses its existing
running deadline and opens the overdue entry if the turn stays queued.

A reminder for a missing report sends a keyed turn into the same thread. It keeps the
original app run and uses a new socket scoped to the reminder turn. Status follows it once
acceptance is verified. Cancellation interrupts the parent and each dispatched reminder by its own turn ID.
The worker slot stays occupied until the parent and every dispatched reminder have stop evidence.
An invisible reminder stays unresolved through the existing capped retries and audited owner decision.
A refusal or exhausted retry budget offers Cancel and retry and Cancel and
hold, replacing any existing Wait longer entry. If the run closes during dispatch, the
report transaction rejects any late relay submission.

Only periodic status checks count toward absence. Two matching observations of a thread 404 or
archive must be at least one configured safety interval apart and within three intervals, with
a healthy host probe or known thread read between them. A successful post-sweep health check
verifies the pair, and the next status check can consume it for three intervals after the
second observation. Provisional evidence survives restart. An available turn clears its
thread's absence evidence.

Operators use **Pair environment** or **Pair again** in Settings. The app records the environment
identity in the same transaction as the successful test. The request retains the first observed
identity so recovery cannot pair a different one. The bridge uses the committed pin and retains
existing pins as confirmed until an operator replaces them.
Matching identity is required to verify and consume absence.
An identity change or concurrent 404s across threads makes the host unavailable and opens
one informational Needs you entry when there is an affected run. A healthy check closes the
entry. An archived thread with stale active work cannot confirm cancellation. The owner can
use the audited Treat as gone decision after independently confirming the worker stopped.

The reporter subprocess gets `APP_REPORT_URL` and `APP_REPORT_TOKEN` in its environment. The
agent submits JSON through an owner-only local socket and receives an HTTP status. A hostile
agent running as the same OS user could read the reporter's environment during submission. The
credential is scoped to one run and one stored report. It becomes unusable once the app closes
the run. Each newly reserved launch records a one-way credential digest to reject reuse across
launches. A fix opens its own relay for its own credential. The owning bridge retires the relay
when a terminal runtime observation is recorded, including when a different bridge recorded it.
The app re-derives credentials for open runs at startup and waits up to 250 ms for recovery
before continuing startup. Each bridge verifies up to four native turns at a time. A socket
stays closed while its turn is unverified. The bridge retries with exponential backoff for
up to 30 seconds and reopens the socket after observing an active turn whose ID matches any
recorded native ID. It records terminal observations and logs once for those turns. Once the
verification deadline passes, it logs once and Settings shows a server health warning while
an affected run remains open in the app. A credential that cannot be verified against the stored
digest also leaves the socket closed, logs a fixed error, and raises the same warning. Recovery
requires the same report directory and signing key.
Earlier bridge versions issued temporary socket paths. Running the reporter as a separate OS user
is a later hardening option.

The bridge checks that the exact T3 run has a terminal state and completion timestamp. The T3 projection
has no worker PID or heartbeat. The bridge reports `workerProcess: "stopped"` only when a trusted
run-specific probe confirms the worker stopped and identifies that exact thread and run. A probe that
still sees the worker leaves the stop unclear. Thread-level or unavailable evidence produces
`workerProcess: "unchecked"`, which keeps the
slot held. Processes started in the background by the agent are unchecked. The original live trial verified
its writer separately.

### Disposable fix-round trial checklist

The bridge stub covers these paths locally. Repeat them on an isolated T3 Code instance after owner approval.

1. Queue a fix behind an active turn. Confirm the queued native run appears under the bridge's
   message ID before it starts and that a stalled queue reaches the overdue entry.
2. Drop an accepted dispatch reply. Recover the same queued or running native run by launch key
   and verify T3 Code received one message. Interrupt a bridge before dispatch in a separate
   attempt and verify recovery sends the original command ID once.
3. Cancel the queued fix while the other turn runs. Verify only the targeted run changes state
   and the other turn keeps writing its heartbeat. Once a fix is executing, interrupt it and
   verify the probe identifies the exact provider turn and its stopped worker. Check that
   thread-level evidence keeps the slot held.
4. Try the configured model or provider change while the thread is busy. Verify T3 Code's reply
   and the bridge's classification. Also verify a fix sent after the worker finishes starts in
   the same worktree with the existing branch and files.
5. Submit reports from two fix turns through their own sockets. Verify distinct scoped credentials
   and check the prompt, process arguments, and logs for bearer leakage. Restart the bridge during
   an open fix and submit through the original socket. Verify the ended turn's relay is retired.
6. Acknowledge a fix dispatch and keep its native record invisible through the start deadline.
   Verify the owner sees the start-unclear entry. Reveal the record and confirm recovery of the
   same turn with one dispatched message.
7. Delete the target thread before the fix send. Verify the refusal reaches the owner.
   Select **Retry** and confirm that the new worker receives the findings and starts from the
   current pull request head in a fresh worktree.

### Fix-round trial on `a989b2a`

T3 Code 0.1.14 and the installed Codex app server ran in disposable home directories with
an empty Git project and a local scripted Responses endpoint. The provider created real local
shell workers. The endpoint supplied deterministic model responses with synthetic credentials.
The trial covers the orchestration, worktree, relay, and process behavior of this setup.

| Check | Result | Evidence |
| --- | --- | --- |
| Queued visibility and deadline | PASS | The fix appeared as queued under its message ID before a provider attempt started. The isolated engine opened an overdue entry while the turn was still queued. |
| Lost replies and pre-dispatch recovery | PASS | Both the initial launch and the queued fix recovered after their successful replies were dropped. The fix had one matching native run and one dispatch. A separate attempt recorded zero sends before interruption and one send with the original command ID after recovery. |
| Queued cancellation and slot | PASS | The targeted queued run became cancelled and the first turn's heartbeat advanced. Thread-level evidence returned unchecked. The isolated engine kept the slot and opened a cancellation entry. |
| Executing fix cancellation | PASS | T3 Code marked the exact native run and its linked provider turn interrupted. The stop probe matched both thread and run, the worker PID exited, and its heartbeat stopped. An unrelated turn on the same isolated server kept writing. |
| Busy model and provider changes | OBSERVED | A dispatch with a different model or an enabled alternate provider returned success and queued. An explicit provider switch returned `OrchestrationV2DispatchCommandError` citing the active turn. Dispatch to a disabled provider returned that error citing the disabled provider, and the bridge classified it as permanent. |
| Fix after worker completion | PASS | The worker reached completed and its relay retired. The fix ran in the same worktree, with the existing branch and marker file. The worktree HEAD reflog showed zero checkout transitions. |
| Report credentials and relay isolation | PASS | The worker and two fixes submitted scoped reports with HTTP 204. The queued fix socket returned HTTP 403 for the worker's report. For all three synthetic report bearers, the live reporter arguments, prompts, projected history, saved history, state, logs, and temporary files contained zero matches. The fix scans covered 18 history files, 358 state files, and over 5,900 temporary files. The harness saved the counts before evaluating them. |
| Relay restart | PASS | The active fix socket returned `ENOENT` during an injected 503. Recovery retried and the original socket returned HTTP 204. When the fix finished while the bridge was down, restart recorded it as idle and the retired socket still returned `ENOENT`. |
| Acknowledged but invisible fix | PASS | T3 Code acknowledged one dispatch. Hiding its run from the bridge through the start deadline produced a start-unclear entry. Revealing it recovered the same queued run, cleared the start issue, and let the run deadline produce the overdue entry. |
| Thread deletion | PASS, live | Deleting the active target returned success and reads returned 404. The bridge reported gone and refused a subsequent resume as unavailable. |
| Retry from the pull request head | PASS, engine stub | Owner Retry launched from the current pull request head with the original findings. |

### Second disposable run

On fixed head `4a716bf`, one new isolated T3 Code 0.1.14 thread submitted a synthetic report
and started a foreground heartbeat writer and a bounded detached sleeper. The report handler
captured full host command lines with `ps -eww -o pid=,ppid=,args=` while the reporter was alive.
It read accessible environments for the disposable process tree through `/proc`. The harness
searched for the exact bearer in memory and wrote only counts before evaluating the results.
It scanned the temporary tree during submission and again after cancellation.

| Check | Result |
| --- | --- |
| Authenticated report | PASS. One HTTP 204 and one valid receipt for the expected run. The harness flagged a difference from the prepared report body. A read-only check confirmed that the agent's valid replacement payload was stored for the same run. |
| Full process arguments | PASS. Zero matches while the reporter was sending. |
| Process environment visibility | PASS. One match in the reporter's environment, readable by the same OS user. Zero matches in the other nine readable disposable process environments. One environment was unavailable. |
| Prompt and saved history | PASS. Zero matches in the original prompt, T3 thread snapshot and transcript, and the disposable provider transcript. |
| State, logs, and temporary files | PASS. Zero matches across nine state files and eight log files in each scan. The whole temporary tree also had zero matches across 77 files during submission and 85 afterward. |
| Foreground cancellation | PASS. The same T3 run and provider turn were interrupted. The configured worker check confirmed the foreground process stopped, and its heartbeat file stopped changing. |
| Background-process probe | Observed. The detached sleeper was still alive after confirmed cancellation. Cleanup terminated it and removed the disposable transcript, project, and server data. |

## Transport contract

`T3CodeRuntime` maps a `T3CodeTransport` bridge into the app's runtime interface. A faithful
in-memory transport exercises the adapter. A live transport needs to provide the following.

- Atomically start or recover a logical run by the app's caller-supplied launch key. Persist the
  association across caller and server restarts, concurrent starts, cancellation, and lost
  responses. Keep it for as long as the app can retry that key. The same key returns the same
  opaque reference even if a run has ended. Starting a new logical run in an existing thread
  uses a new key and reference. Establish the key with the runtime before side effects can be
  accepted, or use the runtime's own atomic deduplication primitive.
- Look up the exact key, including ended runs, from an authoritative index. Return absence only
  when the bridge can rule out prior or still-pending acceptance. Otherwise return an unclear
  outcome. The app's outbox can then check before retrying an ambiguous action.
- Read the current phase and a durable occurrence revision. Repeated current-state reads and
  corresponding push events reuse the revision. A later visit to the same phase uses a new
  revision. Retain a stable tombstone when a run is gone. The app maps runtime `queued` and `running` to
  engine `RunObserved` status `active`.
- Send instructions to the logical run once per outbox dedupe key. Keep acceptance queryable
  by run and key across retries and after the run ends. Return false only when the bridge
  can rule out an accepted or still-pending send. Scope sends to the intended turn when
  threads are reused.
- Confirm runtime termination for the targeted turn. Report whether run-specific evidence confirms that the
  worker stopped. The loop releases the slot on worker-stop confirmation or an audited owner release.
- Check availability and classify failures. A definite refusal guarantees that the operation
  took no effect and may be transient. A permanent failure also guarantees no effect and needs a
  changed target or configuration. Timeouts, lost connections, and unclassified failures stay
  unclear. The adapter exposes fixed diagnostic messages.
- Deliver the run's report URL and scoped credential privately to its report command. Keep it out
  of the prompt, command arguments, persisted delivery payload, and diagnostics. Only opaque,
  non-secret identifiers are returned from the transport. The adapter reads results from the app's
  accepted reports.

## Engine and HTTP wiring

A work run pushes its commit to the work branch used for the pull request. A fix run pushes its
commit to the head branch of the card's pull request. Both report the full pushed commit SHA as
`head_sha` and report blocked if they cannot publish. The report records what the worker claims.
The task source confirms the PR head independently before review can start. For work reports it compares the
reported commit against the observed PR head, using the exact SHAs so an intervening push cannot change the
comparison. Each compare runs for at most two seconds and leaves time to return the other fetched observations
before the poll deadline. The source arms a 10-minute backoff before the compare and commits it with the
observations on failure. Two consecutive committed misses are required to invalidate an attached PR. For
reviews, a report must name the exact commit the core assigned.

Mount `createAgentReports(...).route` as the `bearerPost` option of the authenticated HTTP
listener. The sample server serves sample app data. The runtime's result reader can use
`createAgentReports(...).result` directly.

Report intake records the receipt and payload in the run row and returns HTTP 204 once that
transaction commits. The loop reads pending receipts across all run states.
In one transaction it loads the current view, passes `reportedFact(report)` to `apply`,
records the engine outcome, and sets `report_applied_at`. A cancellation can close
the run between receipt and consumption. Still pass the report to `apply` and follow the
engine's late-event rule. The outcome is `late` with no card or run state changes. Record the
late audit if intake did not already record it, then mark the report consumed. An engine
transaction that rolls back leaves the report pending.

The original report credential allows intake on an already closed run. The app stores the
payload as `late_report_result` and audits the late delivery. For a report received while the run is open, intake stores review findings
with the receipt. The converter tells the engine those findings are already present. A
blocked report for an open run uses the engine's run-failure handling. Findings from stale
reviews stay in history. Fix runs receive only findings from reviews that counted.

The server starts the engine when `APP_T3CODE_TRANSPORT_MODULE` names a trusted local
module exporting `createTransport(host)`. The factory receives the selected host row and
returns a `T3CodeTransport` that satisfies the durable lookup and delivery contract above.
The T3 Code CLI commands listed earlier do not supply that contract. Each configured host
gets its own adapter. A transport with sockets, timers, or other owned resources releases
or unreferences them in its shutdown `close()` hook. The transport factory is responsible for matching
the runtime start request's repository to its T3 Code project. A fresh thread requires a
provider-qualified model name such as `provider/model`. The factory can supply one when the
engine's routing has no explicit model. A fix send can inherit the thread's model selection.

To enable automatic cancellation confirmation, the factory supplies `workerHasStopped({ threadId, runId })`
to `T3CodeBridge`. Bind the probe to the worker for that exact run. Return its observed
`{ threadId, runId, stopped }` or `undefined` when evidence is unavailable. If the factory omits
the probe, runtime health reports `cancelConfirmation: "unchecked"` and Settings shows **Cancel cannot be
confirmed automatically** on that server.

When the transport is configured, set `APP_REPORT_SIGNING_KEY` and put the origin reachable
by agents first in `APP_ORIGINS`. The server gives the bridge the report URL and bridge-scoped run credential
in the private reporting field of the start request. The same signing key also enables intake
when the server runs without a transport. The Settings health check keeps its own configured
bridge health URL.

A factory wrapping the bridge forwards `restoreReportRelays(recover, signal)` and
`recoverPendingStart(request, signal)` along with the other transport methods. The app validates
both hooks for each registered server before starting the engine. Relay recovery uses the
local app's scoped credential resolver and an authenticated T3 Code lookup. The wrapper
returns the blocked launch keys reported by the bridge so the app can publish the health warning.


### Gate triage workspace

For a triage start, the T3 Code bridge uses the existing `existing_worktree` launch option to bind a
fresh thread to an empty, owner-only directory under the host-local report directory. The name is derived
from the launch key so recovery can find it again. The bridge checks that the directory is empty before
dispatch and uses T3 Code's approval-required mode. The prompt carries the redacted evidence and the
scoped report command, which reads JSON from stdin. The workspace contains no checkout or shared Git
metadata. The bridge removes the directory once it sees the run end, if it is still empty.

This launch option selects the agent's working directory. Enforcement of access to other absolute paths
depends on the provider's sandbox. The agent is instructed to use only the supplied packet and the report
relay.
