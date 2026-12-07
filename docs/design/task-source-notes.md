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

## Review publication

- An accepted verdict queues a conversation summary on the reviewed pull request. The summary uses the verdict and up to eight structured findings, with the most severe first. The card drawer shows the delivery status.
- Start the server with `APP_GITHUB_REVIEW_PUBLICATION=1` to queue publications for newly accepted verdicts and resume existing queued work. Verdicts accepted while disabled stay in the app's history. One GitHub account is sufficient for the connection in Settings to post PR conversation comments and for the owner to merge after the review and test gate.
- To also publish native approvals, configure the optional **GitHub reviewer** connection with repository-scoped **Pull requests: write** access. The service verifies the token's account and skips native approval if GitHub identifies that account as the PR author. Both connections use the encrypted, write-only key store.
- The service checks the latest open PR head before approval and pins the approval to the reviewed commit. A push may race the GitHub check. The repository's stale-review dismissal policy handles that case in GitHub. The core still requires review and the test gate on the exact merge candidate.
- The outbox records when a submission can leave the app. It can safely retry failures before that point. After that point it looks for the original marker on GitHub. An absent marker cannot rule out an in-flight submission, so the service keeps checking within the lookup budget and then surfaces an unconfirmed status. Missing access and rate limits pause reconciliation without consuming that budget.
- Before live activation, verify the conversation summary on the approved test PR. If native approvals are enabled, also verify the reviewer, commit, and whether the repository counts the approval. Push an amendment and confirm stale-review handling wherever the repository enforces required reviews.
