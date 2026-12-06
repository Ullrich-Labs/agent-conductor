# Engine loop and outbox notes

- The loop acquires a SQLite owner lease and recovers abandoned claims in one write transaction. The 30-second lease renews every 10 seconds by default. A second process can start after release or expiry. The previous owner can no longer claim or settle work after takeover.
- A reserved run and its lease, launch row and audit commit together. The sender commits `StartSending` and its claim together. File databases use full WAL synchronization before a delivery can leave the process.
- The outbox stores unclear delivery as `unknown`, the existing schema value. Non-start deliveries default to four attempts and exponential backoff from one second. A start failure uses the engine's attempt limit and a new run and launch key.
- Inconclusive lookups recur at the five-minute safety interval. Non-start actions have a separate limit of four inconclusive lookups by default. Exhaustion fails the action and asks the owner where the action has a card, except alerts already linked to an entry. An unresolved start keeps polling while the run is open. A valid report settles it and releases the slot. Authoritative absence can enable an automatic replacement start.
- A definite refusal can arrive after the start deadline moved the run to `unknown`. The engine preserves the refusal class so a permanent refusal still goes to the owner.
- The safety check uses the existing task-source cursor and replacement-PR query. Task access facts now open or resolve an entry through the pure engine, since the task source already emits those facts.
- Settings producers pass `HostChanged` for newly eligible capacity and call `wake()` after other committed changes. Routing and deadline overrides can be supplied through the policy reader.
- Run and alert keys come from the stored installation and row IDs. The runtime supplies stable observation IDs and an authoritative lookup by launch key, including ended runs.
- Slice 1 enqueues issue comments and labels through `enqueueStatus`. The caller supplies the text or label and a stable action key. A newer label intent supersedes older pending writes for that issue and label. If an older delivery is unclear, the sender reconciles it first. Merge delivery belongs to slice 2.
- The loop bounds each port call to 30 seconds by default and sends an abort signal on timeout or shutdown. Delivery timeouts are recorded as unclear. GitHub comment retries reuse the existing marker and depend on the provider exposing accepted comments to lookup.

- A fix starts a new logical run with the parent handle as its resume target. Report reminders reuse their outbox dedupe key and reconcile with the runtime's delivery check. An unavailable lookup leaves the run in the engine's owner-review path.
- The run row is the report inbox. Receipt consumption, engine changes, and the applied marker commit together. Closed runs retain their state when a report is consumed.
- Settings test actions use their existing worker. Lease recovery and due-action selection leave those rows alone.
