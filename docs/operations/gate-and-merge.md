# Gate and merge trial

The normal startup leaves the core pipeline off. The production connector has
offline coverage and requires a separately approved live setup.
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

## Production queue setup

Leave `githubCorePipeline` unset on normal startup. An approved private
integration can supply both ports using the stored GitHub connection for
enqueue and a private App JWT provider for Checks. Use the following callback
with the approved values.

```ts
githubCorePipeline: (bearer, db) => ({
  github: createProductionQueueAdmission(bearer, {
    repo: projectSlug,
    repositoryId,
    branch: "main",
    checkName: "Full gate",
    actionCheckNames: ["check (22)", "check (24)"],
    appId,
    installationId,
    appJwt: getAppJwt,
  }, db),
  runner: createGateRunner({ projects }),
})
```

Keep the credential provider and App key outside the public repository and the
gate sandbox. The JWT provider receives the operation's abort signal. Run one
active coordinator for the repository. Configure the mirror to receive the
reviewed head and the current queue commit. The default candidate wait is
10 minutes and each full gate has 45 minutes. Set GitHub's check response
timeout to cover the time until the new group is observed and its full gate
finishes. Keep the instance database and
its migration backups across restarts.

Live use has two approval points.

1. Approve the existing App's selected-repository installation for this
   repository with Checks write. Verify the App and installation IDs and use
   the stored GitHub account for enqueue. Keep App metadata and the chosen
   check name suitable for public readback.
2. Approve adding the distinct gate check to the active ruleset and pin
   its expected source to that App. Keep both Actions checks for pull requests
   and merge groups. Verify a single-PR, `MERGE`, `ALLGREEN` queue on the
   approved target. Prevent the connector actors from using bypass and check
   that retargeting cannot reach a queue without the same gate protection.

In an approved live trial, verify that GraphQL's entry head and base identify
the active queue group, GitHub makes the PR eligible for enqueue after the
head checks, changes to head/base/target invalidate stale groups, and the
observed landing equals the checked queue SHA. Verify the App-scoped Checks
receipt and existing Actions checks by reading them back. See the
[admission design](../design/gate-and-merge.md#production-queue-integration).

### Blocked queue preparation

The front card first passes a gate on the reviewed head. The connector publishes
the required App check on that head, waits for GitHub to report the PR ready
and sends one enqueue. Only a poll of the active matching queue entry enables
the separate gate and check on the queue commit.

For **Check GitHub again**, inspect the PR named in the wait and its queue
entry in GitHub. A dropped card's PR can still be the blocker. If the wait
names no PR, inspect the front PR's required checks and pinned App
configuration. The connector polls again after a restart.

A lost enqueue with no identified entry retains its claim even when the
queue read is empty. If that attempt cannot be recovered, close the named
PR and verify it has left the queue. If GitHub removes an identified entry
after a gate failure, **Retry gate** allows another attempt on that PR.
Once GitHub confirms the entry is gone and the queue is empty, any batch's
front card in the repository can proceed after a fresh head gate. This can
happen while the displaced card's queue-commit gate is still running. The
displaced card waits while the new entry is active and gates again against
the updated base if that entry lands. Retain the SQLite records when
investigating.

A matching, correlated App success on the landed queue SHA completes the
gated intent. A closed PR or a verified removal or rebuild settles the
obsolete group and lets the train resume when the front card is ready.
When GitHub confirms a landing without the matching gate evidence, review
it and acknowledge it in Needs you.
