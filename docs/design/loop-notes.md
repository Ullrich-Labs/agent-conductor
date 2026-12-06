# Engine loop and outbox notes

- One running loop owns the database, following the single-process design. Stop the old process before replacing it so restart recovery only sees abandoned claims.
- A reserved run and its lease, launch row and audit commit together. The sender commits `StartSending` and its claim together. File databases use full WAL synchronization before a delivery can leave the process.
- The outbox stores unclear delivery as `unknown`, the existing schema value. Non-start deliveries default to four attempts and exponential backoff from one second. A start failure uses the engine's attempt limit and a new run and launch key.
- Inconclusive lookups recur at the five-minute safety interval without consuming delivery attempts. Ending those checks could leave a live agent unaccounted for. Only an authoritative absence can enable an automatic replacement start.
- A definite refusal can arrive after the start deadline moved the run to `unknown`. The engine preserves the refusal class so a permanent refusal still goes to the owner.
- The safety check uses the existing task-source cursor and replacement-PR query. Task access facts now open or resolve an entry through the pure engine, since the task source already emits those facts.
- Settings producers pass `HostChanged` for newly eligible capacity and call `wake()` after other committed changes. Routing and deadline overrides can be supplied through the policy reader.
- Run and alert keys come from the stored installation and row IDs. Runtime observations supply stable IDs, with an injectable ID for a conclusive missing-agent observation.
- Slice 1 enqueues issue comments and labels through `enqueueStatus`. The caller supplies the text or label and a stable action key. Merge delivery belongs to slice 2.
- The agent and alert ports require bounded call times and authoritative delivery lookup. GitHub comment retries reuse the existing marker and depend on the provider exposing accepted comments to lookup.
