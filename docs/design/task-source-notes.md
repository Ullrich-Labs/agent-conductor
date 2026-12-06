# Task source notes

- The app stores the latest issue and pull request observations and a per-project cursor in migration 2 so replay never requires reading the audit log.
- The issue body stays in GitHub. The app stores a digest to detect body-only edits and reports the change without retaining the text.
- The design leaves GitHub label names open. The app reads one `size:<xs|s|m|l|xl>` and one `risk:<low|medium|high>` label, case-insensitively, and treats missing or conflicting values as unset.
- The design gives no GitHub convention for dependencies or holds. A task fact carries the existing dependency IDs, and the engine owns dependencies, stages and holds.
- A transferred or deleted issue still has a card and emits a closed task fact when a direct check returns 301, 404 or 410 after the repository list succeeds. GitHub can use 404 for an inaccessible issue as well.
- Reopening produces an open task fact and updates the issue metadata. Slice 1 leaves final card stages unchanged.
- Pull request facts come from the Pulls endpoint for pull requests already associated with cards. The Issues listing skips pull request rows.
- Offset pagination can shift during repository edits. Incremental reads overlap the watermark, and the caller can request full reconciliation to recover missed issues.
- The local link accepts up to 2,048 characters of text or an absolute HTTP or HTTPS URL. The drawer displays text as a reference, and editing is available through the data layer.
- The sync function records facts with the cursor and accepts a synchronous engine callback. Wiring the polling schedule, engine and outbox belongs to their respective tasks.
