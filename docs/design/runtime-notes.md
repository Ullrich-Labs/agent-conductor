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
for deduplication. The bundled client also contains orchestration RPCs. This investigation used
CLI help, installed artifacts, and tool declarations without exercising live thread operations.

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
  revision. Retain a stable tombstone when a run is gone. The app maps runtime `running` to
  engine `RunObserved` status `active`.
- Send instructions to the logical run once per outbox dedupe key. Keep acceptance queryable
  by run and key across retries and after the run ends. Return false only when the bridge
  can rule out an accepted or still-pending send. Scope sends to the intended turn when
  threads are reused.
- Confirm cancellation when the targeted run can no longer execute. Keep the run reference
  and confirmation scoped to its own turn when a later run reuses the thread.
- Check availability and classify failures. A definite refusal guarantees that the operation
  took no effect and may be transient. A permanent failure also guarantees no effect and needs a
  changed target or configuration. Timeouts, lost connections, and unclassified failures stay
  unclear. The adapter exposes fixed diagnostic messages.
- Deliver the run's report URL and scoped credential privately to its report command. Keep it out
  of the prompt, command arguments, persisted delivery payload, and diagnostics. Only opaque,
  non-secret identifiers are returned from the transport. The adapter reads results from the app's
  accepted reports.

## Engine and HTTP wiring

Mount `createAgentReports(...).route` as the `bearerPost` option of the authenticated HTTP
listener. The sample server serves sample app data. The runtime's result reader can use
`createAgentReports(...).result` directly.

Report intake records the receipt and payload in the run row and returns HTTP 204 once that
transaction commits. The loop must read `createAgentReports(...).pending()` across all run
states. In one transaction, load the current view, pass `reportedFact(report)` to `apply`,
record the engine outcome, and call `markApplied(report.report_id)`. A cancellation can close
the run between receipt and consumption. Still pass the report to `apply` and follow the
engine's late-event rule. The outcome is `late` with no card or run state changes. Record the
late audit if intake did not already record it, then mark the report consumed. An engine
transaction that rolls back leaves the report pending.

Intake on an already closed run stores the payload as `late_report_result` and audits the
late delivery. For a report received while the run is open, intake stores review findings
with the receipt. The converter tells the engine those findings are already present. A
blocked report for an open run uses the engine's run-failure handling. Findings from stale
reviews stay in history. Fix runs receive only findings from reviews that counted.

The live engine loop and the run transport remain integration work. The startup Settings consumer
uses the health operation of the T3 Code adapter with a configured bridge health URL. The report
route is mounted when a dedicated report signing key is configured.
