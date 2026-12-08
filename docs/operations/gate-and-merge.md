# Gate and merge trial

The normal startup leaves the core pipeline off. The trial is currently offline.
Supply both ports in an explicit app integration using `createApp`'s
`githubCorePipeline` callback. It provides the same stored GitHub connection as
task sync. The callback runs only with an engine and a configured key store.
Pin each allowed project to its immutable numeric GitHub repository ID. For
offline fixtures, use `createRestAdmissionForFixture` or
`createQueueAdmissionForFixture` with a fake read transport and a write
transport marked with `SINGLE_SEND`. After connection setup, the fixture
transport must call `stillEligible` immediately before making its single
write. A reply without an affirmative dispatch check leaves delivery unknown.
Production admission factories use the built-in transport, which checks
eligibility immediately before sending. Passing an injected read transport to
a production factory disables writes.

```ts
githubCorePipeline: (bearer, db) => ({
  github: createQueueAdmissionForFixture(bearer, { repositoryIds, fetch: trialFetch, singleSend: trialWrite }, queueChecks, db),
  runner: createGateRunner({ projects }),
})
```

## Gate runner

Use `createGateRunner` with a map from project slugs to a local Git mirror and
the project's full gate command as an executable and argument array. The
operator maintains the mirror and makes the assigned candidate available there.
The runner fetches that SHA from the local mirror into a detached checkout and
verifies HEAD before running the command. Missing objects or an unavailable
sandbox fail the gate. Candidates containing Git submodules fail before the
gate command starts. Submodules require an offline source for their pinned
contents before the runner can support them.

Use a Linux gate host with Bubblewrap and a trusted system toolchain under
`/usr`. The command runs with private home, temporary and data directories plus
its own network and process namespaces. Source objects arrive from the mirror
and the writable checkout lives in the sandbox. Provide tools and offline
dependencies through the gate host's trusted toolchain. Keep credentials and
live application files outside the exposed toolchain. Projects should create
their test databases and other test resources inside the sandbox. Gate output
is discarded and failed attempts report a short reason. The runner sweeps
abandoned scratch directories at startup and logs cleanup failures. If the
operating system denies a stop, the runner reports failure after a bounded wait.
Host-level CPU and memory quotas are the operator's responsibility.

## GitHub admission

Use `createRestAdmissionForFixture` for the offline REST exercise. Its expected-head
guard applies at the PUT boundary. At settlement, the adapter reads the tested
candidate commit and the landed commit from the pinned repository's Git commits
API. The PR, head and target branch must match the intent. The landed commit
must have exactly two parents, first the tested base and then the gated head,
and its tree SHA must equal the tested candidate's tree SHA. When GitHub returns
a successful PUT response, its recorded SHA must also match the landing.
Recovery requires a durable accepted SHA or a recorded inconclusive reply
before it can credit a REST landing. A successful HTTP status with an
unreadable reply or no usable landing SHA is recorded as invalid evidence
before settlement. Confirmed landings with invalid or conflicting evidence
require owner acknowledgment.

This verifies that the landed contents passed the gate. The merge actor
remains unverified. An owner merge with the tested tree and matching parents
qualifies under the same evidence rules.

A base change or retarget can still race the REST request. The REST exercise can
detect a mismatch after landing. Live core admission requires the merge queue
to prevent that race. The outbox reuses its intent key on definitive refusals.
GitHub does not promise to deduplicate REST merge requests by that header.
Timeouts and server errors leave reconciliation open until there is evidence.

Use `createQueueAdmission` only after the owner approves an eligible trial
repository. See the [admission design](../design/gate-and-merge.md#4-admission-boundary)
for required queue protection, target restrictions, merge method and the
single-PR limit. Check permission and protection requirements with the owner
before preparing any real PR.

The queue trial has two steps.

1. The trial driver calls `enqueue` for one approved front PR with the reviewed
   head SHA, a recorded preparation key, and a callback that rechecks
   eligibility immediately before dispatch. Retain that key and reconcile any
   ambiguous enqueue before attempting another. A GraphQL client mutation ID
   correlates replies and does not ensure deduplication.
2. A trusted `MergeQueueChecks` integration supplies the active
   `merge_group` SHA for the pinned repository and PR tuple, plus the name of
   the configured required check. After that exact SHA passes, the adapter
   publishes the check on that SHA through its single-send transport. Only
   matching landed evidence completes the gated intent.
   A different landing requires owner acknowledgment. An unclear release stays
   pending until GitHub confirms it or positively rules out a landing.

Pass the instance database to `createQueueAdmission`. Before sending an enqueue
or check request, the connector saves a random public ID for that repository,
operation, and intent. Retries use the saved ID in the request header and
GitHub's correlation field. The queue lookup gives `proveAbsent` that same
public ID. Without a saved ID, lookup cannot use this callback to clear an
ambiguous delivery. Keep the database with the trial instance across restarts.

The trusted merge group feed, check configuration and credentials, and durable
queue preparation driver still need an approved trial integration. Verify that
GitHub drops stale groups on base or target changes and lands the exact checked
SHA before enabling the queue adapter in a live service.
