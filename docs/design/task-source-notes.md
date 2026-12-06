# Task source notes

- The app stores the latest issue and pull request observations and a per-project cursor in migration 2 so replay never requires reading the audit log.
- The issue body stays in GitHub. The app stores a digest to detect body-only edits and reports the change without retaining the text.
- The design leaves GitHub label names open. The app reads one `size:<xs|s|m|l|xl>` and one `risk:<low|medium|high>` label, case-insensitively, and treats missing or conflicting values as unset.
- The design gives no GitHub convention for dependencies or holds. A task fact carries the existing dependency IDs, and the engine owns dependencies, stages and holds.
- A direct issue response of 301 (transfer) or 410 (gone) confirms removal and emits a closed task fact. The local card and link are retained.
- Direct issue responses of 404 and ordinary 403 are ambiguous. The app keeps polling and emits one needs-owner access fact after at least three observations spanning five minutes. Recovery or confirmed removal resolves the access fact. Older unconfirmed removal records are checked again, and final card stages stay final.
- The app hashes a stable outbox marker into a hidden comment suffix and checks all comment pages before posting. Retries use the same marker and rely on GitHub making an accepted comment visible. The outbox must serialize delivery of each action across processes.
- Reopening produces an open task fact and updates the issue metadata. Slice 1 leaves final card stages unchanged.
- Pull request facts come from the Pulls endpoint for pull requests already associated with cards. The Issues listing skips pull request rows.
- Offset pagination can shift during repository edits. Incremental reads overlap the watermark, and the caller can request full reconciliation to recover missed issues.
- The local link accepts up to 2,048 characters of text or an absolute HTTP or HTTPS URL. The drawer displays text as a reference, and editing is available through the data layer.
- The sync function records facts with the cursor and accepts a synchronous engine callback. Wiring the polling schedule, engine and outbox belongs to their respective tasks.
