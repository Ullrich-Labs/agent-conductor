# ADR 0003 · Agent reports over authenticated HTTP

Accepted 2026-12-06. See [D-011](../decisions.md).

Use `POST /api/agent/reports` on the app's existing HTTP listener. An HTTP acknowledgement
gives agents on different hosts the same retry rules. The request goes through the configured
Host allowlist and HTTPS policy. Bearer requests may omit Origin. If supplied, it must match
the app's configured origin. Only this POST accepts the report credential.

Each run gets a bearer capability bound to its run ID, card ID, launch key, and role. The auth
module derives it with HMAC-SHA-256 from a dedicated, externally supplied 32-byte key. The same
key and run produce the same capability after process restart or launch retry. The sender gives
the agent the endpoint and credential privately as `APP_REPORT_URL` and `APP_REPORT_TOKEN`.
Operator sessions remain separate. Replacing the signing key invalidates credentials issued
under the previous key, including those of open runs.

The body is a versioned JSON object, limited to 24 KiB of UTF-8. Version 1 requires `version`,
`report_id` (lowercase UUID v4), `run_id`, `card_id`, `launch_key`, `role`, `status`, and
`result`. Unknown fields are rejected, including fields in findings.

| Status and role | Result |
| --- | --- |
| `done`, `work` | Positive `pr_number`, full `head_sha`, and `summary`. |
| `done`, `review` | `verdict` of `approve` or `changes`, full `reviewed_sha`, and `findings`. Each finding has a `severity` of `blocker`, `major`, `minor`, or `nit`, a `title`, and optional `location`. |
| `done`, `fix` | Full `head_sha` and distinct finding IDs in `addressed`. |
| `blocked`, any reporting role | A short `reason`. |

Summary and reason allow up to 2048 bytes. Finding titles and locations allow up to 512 bytes.
Arrays allow up to 100 entries. Commit hashes accept 40 or 64 hexadecimal characters and are
stored in lowercase.

A starting, unknown, or running run may submit one terminal report. The result, report ID and
normalized report hash go on the run row, individual findings go in `review_finding`, and an
audit event records acceptance. These writes share one transaction. The event contains run
and card identifiers and excludes the body and credentials. Identical replays return 204
without any new writes, including after the run closes. A conflicting reuse of the report ID,
a second terminal report, or a report for a reserved or already closed run returns 409.
The request cannot cross the run identity or role on the credential. Agents reuse the same
report ID and payload when a response is lost.
