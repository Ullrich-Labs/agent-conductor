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
- Send instructions to the logical run and confirm when cancellation prevents further
  execution. A queued interrupt by itself is insufficient. Scope sends and cancels to the
  intended turn when threads are reused.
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

Report intake records the result, receipt and findings. The engine loop can turn the accepted
report into `RunReported` using `reportedFact` and let `apply` decide state, stage and lease
changes. Process accepted reports for open runs before later runtime observations can close
those runs. This can happen in the transaction that receives the report when the loop is wired.
The converter tells the engine the findings are already present. A blocked report closes the
run as an agent-reported failure and uses the engine's run-failure handling. Findings from stale
reports stay with the review that produced them. Fix runs receive only findings from reviews that
counted. The report reader uses run rows. The event row is for auditing accepted deliveries.

The live engine loop and transport remain integration work. The adapter and intake were verified
through the in-memory transport and authenticated request handler.
