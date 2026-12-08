# Gate and merge acceptance checks

Slice 2 implements and simulates these cases for
[D-004](../decisions.md) and the `gate` and `merge` stages in the [engine design](engine.md#5-card-stages).

Migration `0019-gate-and-merge` adds the gate and merge evidence tables after `0018-review-publication`.
Migration `0020-rest-merge-evidence` adds attribution for the offline REST landing.
Migration `0026-production-queue` records the head gate's purpose and the durable
enqueue and check dispatch claims.

## 1. Ground rules

- A gate result names the pull request, its reviewed head commit, the target branch and observed base commit, and
  the exact candidate commit tested for that pair. A changed head voids review approval. A changed base requires a
  new candidate and gate result even if the head stays the same.
- In the cases below, A and B are cards in that order in the same train. The train keeps one card at the front
  through merge confirmation, including when delivery is unclear. Only the core sends the merge request.
- Merge admission means GitHub's final authorization to update the target branch using the candidate. A GitHub
  response that merely acknowledges or queues the request leaves the card waiting for confirmation.
- Tests use a controlled clock, a gate runner that reports the checked-out commit, and a GitHub test double that
  can independently change the head, base and delivery result. Assert both stored state and outgoing merge calls.

## 2. Exact-commit gate

### G1. Full pass on the named candidate

- **Given** A has a current approval for head H1 and GitHub reports base B1. The core assigns candidate C1 for
  H1 and B1 to the project’s full gate.
- **When** the runner checks out and runs the full gate on C1 and reports a pass for that attempt.
- **Then** the pass records H1, B1 and C1, and A becomes eligible for the merge at the front of its train.
  A worker report, a partial check run or a pass from another commit or attempt leaves A ineligible.

### G2. Head changes during or after the gate

- **Given** the core has started or passed the gate for A at H1 against B1.
- **When** GitHub reports H2, or the pull request is replaced, before that candidate is admitted for merge.
- **Then** the old gate and approval lose eligibility. A capture that witnesses a different head while the
  approval is current voids that approval even if a newer capture has already confirmed H1. Capture order
  determines which head is stored. The current PR and head go through review and a fresh gate before a merge
  can proceed. A late or duplicate pass for H1 leaves the current state unchanged. A card that has entered the
  core pipeline keeps that ownership through restarts and replacement pull requests. If admission ports are
  unavailable, the card waits for the gate and the owner gets a retry action when the wait expires.

### G3. Base changes during or after the gate

- **Given** A has an approval for H1 and a running or passed gate for H1 against B1.
- **When** the target branch advances to B2 before merge admission, including when the previous card merges,
  or the pull request is retargeted.
- **Then** the H1/B1 candidate loses eligibility. A fresh full gate tests the candidate for the current target
  and base. The review on unchanged H1 can still apply. A late pass for the former target or base leaves the
  current gate state unchanged. The coordinator cancels superseded runner jobs and keeps at most one live
  gate signal per card. After two automatic restarts per card, the next supersession opens a `gate_failed`
  entry. The budget survives a process restart. Retry gate starts a new budget on the current commits.

### G4. Gate fails or runs out of time

- **Given** the current gate attempt has a deadline and A is at the front of the train.
- **When** a required check fails, the runner ends without a confirmed full pass, or the attempt reaches its
  deadline, including after a restart.
- **Then** A has no eligible pass and the core sends no merge. One `gate_failed` entry reports what happened and
  offers a next action. A late pass for the closed attempt has no effect. A retry gets its own deadline and
  starts with the current commits.

### G5. A failed gate gets advisory triage when capacity is available

After a recorded runner failure, the scheduler can allocate one fresh triage run on the configured review
route. Triage uses a reviewer slot and counts toward the batch limit. It leaves one reviewer slot and one batch seat free. Work, reviews and fixes have priority.
The packet identifies the head, base and tested candidate. It carries bounded, redacted test names and
log excerpts from the confirmed checkout, plus up to three previous outcomes for that pull request head.
Expired and interrupted gates use the existing owner decision flow without a triage run.

The gate failure and its owner actions are visible immediately. The card drawer, current Needs you entry and
Insights show the recorded advice. A retry invalidates the old failure and cancels any outstanding triage
for it. While start or cancellation is unconfirmed, the reviewer lease stays held and the card stays actionable.
Only completed reports feed Insights. Medium confidence, low confidence and invalid results are recorded as
unknown. A triage response supplies no evidence for gate or merge admission. The stored policy key
`policy.gate_triage` set to `false` disables dispatch, including a reservation that has yet to be sent. See [D-018](../decisions.md).

## 3. Merge train through GitHub

### M1. Queue order and one merge at a time

- **Given** A enters the train before B. Both gates run against the current base, and B's gate finishes first.
- **When** two engine passes try to advance the train before and after A's gate passes.
- **Then** only A gets a recorded merge intent and a GitHub merge delivery. B keeps its place until GitHub
  confirms A's merge and the core records it, or A is explicitly removed from the train. After A merges,
  B requires a pass against the new base before the core sends its one delivery.

### M2. Concurrent head or base change at delivery

- **Given** A has a valid pass and the core has just re-read the expected head and base.
- **When** GitHub receives a new PR head, a base update or a retarget between that read and merge admission.
- **Then** the stale candidate cannot be admitted against the changed inputs. The core reads the current facts
  and applies G2 or G3. Verify this at the GitHub admission boundary as well as in the engine. A preflight read
  alone leaves the race open.

### M3. Merge response lost after GitHub accepts

- **Given** the core saves A's merge intent before sending it, and GitHub accepts the operation.
- **When** the response is lost, GitHub initially says the operation is pending, or the core restarts before
  storing the result.
- **Then** the core reconciles that intent against GitHub while A keeps the front position. Authoritative evidence
  that the matching PR and candidate merged records one completion and releases the position. Repeated observations
  are harmless, and the core sends no duplicate merge.

### M4. Unclear response with conflicting or absent evidence

- **Given** a merge delivery is unclear and A's pull request still appears open, GitHub is unavailable, or GitHub
  reports a merge for a different head or candidate.
- **When** the core reconciles the response.
- **Then** an open PR alone leaves delivery unclear. Once GitHub rules out both an applied and a pending
  operation, the core may retry only after rechecking the current eligibility of the candidate. A confirmed
  external merge is recorded with its observed facts and surfaced for the owner if it fails to match the
  intent. Its evidence remains ungated. Work on dependent cards stays blocked until the owner selects
  Acknowledge, even if the merged card already appears as Done.

### M5. Stalls surface in Needs you

- **Given** A waits for a gate runner, a mergeable candidate, GitHub delivery or merge confirmation. B waits
  behind it, or the train has another unfinished card with no progress path.
- **When** the relevant deadline expires and reconciliation or a permitted retry cannot advance the train.
- **Then** Needs you shows one open entry for the cause, with the affected card or batch, what blocked it, and
  a recommended next action. B's waiting reason identifies the blocker. Repeated ticks and a restart preserve
  the entry and the train order while the cause persists. The coordinator checks the train on each tick
  and clears the alert when its cause resolves so scheduling can resume. The owner can also act on the entry.

## 4. Admission boundary

The simulation uses an atomic GitHub admission port. The inspected candidate carries the PR number, expected
head SHA, target branch, base SHA and candidate SHA. The gate runner reports the attempt ID, checked-out SHA
and whether the full gate passed. The core records a pass only for the assigned attempt and commit before its
deadline. It saves the merge intent and claims its outbox row. Immediately before dispatch, after any adapter
reads or credential preparation, the port calls back into the core to recheck the claim, approval, gate and
current head in one synchronous step. The write transport makes one HTTP request and checks eligibility
immediately before sending, after connecting. Redirects and automatic HTTP replays are disabled. If the
check fails, the core releases the claim. The GitHub double checks the tuple under the same operation that
accepts the candidate. The race tests change the head, base or target just before admission.

Only matching GitHub evidence completes a gated merge. Until then, an accepted or unclear request retains the
front position. Definitive absence permits another delivery of the same intent after fresh inspection. An
open PR, a transport error, or a pending request keeps reconciliation active. A confirmed external merge
records the observed commits and asks the owner to acknowledge it.

### Live trial

The live adapter must bind to GitHub's immutable repository ID.

The core cannot close the window between its final SQLite check and GitHub admission in-process. GitHub's
expected head SHA guard rejects a different head at admission. It compares the head at that moment and cannot
detect a round trip that the core never witnessed before sending. The adapters report head changes before any
follow-up commit or merge-group reads, so those reads can time out without losing the observation. The REST
merge endpoint accepts the expected head in `sha`. Changes to the base or target can still race the write. Preventing that race requires the merge
queue described below.

The offline REST exercise records the landing SHA separately from the tested candidate SHA. At settlement,
the adapter reads both commits from the pinned repository's Git commits API. The landing qualifies only
when the PR, head and target branch match the intent, the landing has exactly two parents in the order
tested base then gated head, and both commits have the same tree SHA. A successful PUT's returned SHA must
also match the observed landing. The coordinator records that SHA before reconciliation so it survives a
restart. Recovery can also use a durably recorded inconclusive reply and the matching commit evidence.
If the send was interrupted before the coordinator recorded either, an observed landing stays ungated.
A malformed success response or a success without a usable landing SHA is recorded as invalid evidence
before delivery settlement. A confirmed landing with invalid or conflicting evidence requires owner
acknowledgment.

This verifies that GitHub landed the contents tested by the gate. The merge actor remains unverified. An
owner merge with the tested tree and matching parents qualifies if it satisfies the same evidence rules.
[GitHub REST pull request API](https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.json)

The proposed trial uses GitHub's **Require merge queue** protection on each allowed target branch, with no
bypass for the app, required full-gate checks for the queue's `merge_group` SHA, merge method **merge** and
a maximum of one pull request per landing. Configure the queue to admit only after the check supplied by the
trusted runner succeeds. Enqueue with the expected reviewed head SHA. Restrict the trial to protected
targets and verify that a retarget invalidates the old queue group. The owner must confirm that the trial
repository is eligible. GitHub offers merge queues on organization-owned public repositories and private
repositories owned by organizations using GitHub Enterprise Cloud.
[GitHub merge queue settings and eligibility](https://github.com/github/docs/blob/main/content/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue.md)

GitHub constructs the authoritative candidate after enqueue. Enqueue would prepare a candidate and keep the
intent pending. The adapter publishes the configured required check on that exact `merge_group` SHA to release it for admission.
The live adapter needs this separate preparation step and a trusted checkout and gate runner. Before enabling
it, verify on an approved trial repository that a rebuilt merge group needs a new pass, a target change
cannot consume the old check, and the landed commit SHA equals the tested group SHA. Verify that the adapter
can distinguish a pending operation, a confirmed merge and a proven absence through GitHub. For ambiguous
delivery without that evidence the app keeps reconciling and the owner sees the deadline. Without both real
ports, owner merge applies only to cards that have never entered the core pipeline.

### Production queue integration

The opt-in adapter polls GitHub GraphQL using the repository node ID obtained
from the pinned numeric repository. This reuses the GitHub connection and
requires no inbound route, webhook secret or persisted event cache. One poll
reads the current pull request, the branch's queue configuration and its
entries. Production also cross-checks the REST pull ID against GraphQL.
Trusted GraphQL head observations go through the same recorder as REST
before the connector reads the queue commit. Both the top-level PR and the
queue entry can independently supply a head witness for the pinned PR.
A witnessed head change voids the existing approval even when a GraphQL
field failure prevents admission.
The poll accepts only a complete single-entry queue in merge mode with
`ALLGREEN`, the expected PR/head/branch/base, and an active first entry.
It verifies that GitHub's reported group commit has exactly two parents in
order, the observed base and reviewed head. Missing, partial or conflicting
evidence leaves the group unavailable. Confirm the entry fields and behavior
with an approved live trial.
[GitHub GraphQL pull request reference](https://github.com/github/docs/blob/main/content/graphql/reference/pulls.md)

GitHub requires branch checks before enqueue. The core records a full pass
on the exact reviewed head in the existing gate recorder and keeps the card
in Gate. The head attempt cannot create a merge intent. The connector
publishes its own required success on the head, waits until GitHub reports
`CLEAN`, and uses the mutation's expected-head guard. It runs another full
gate on the exact active group commit and uses the existing merge outbox to
publish the second success. GitHub separately enforces both Actions checks.
The adapter reads active branch rules and requires the distinct gate check
to be pinned to the configured App. It verifies the App and selected
installation with a JWT, mints a Checks-write token restricted to the pinned
repository, and checks that token's repository list before posting.
A verified head receipt can be reused within the same gate attempt and
publisher configuration without minting another installation token.
[GitHub queue requirements](https://github.com/github/docs/blob/main/content/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue.md)
[GitHub installation token scope](https://github.com/github/docs/blob/main/content/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app.md)

The transport rechecks the current gate and train eligibility at dispatch,
after connection setup. At that boundary it claims the durable enqueue row
or check dispatch using the reserved opaque ID. Enqueue stores the pinned
repository, publisher, pull ID and reviewed tuple. One unsettled enqueue
is allowed for the repository. The verified mutation reply can supply an
entry ID. After a lost reply, an active entry for the exact stored tuple can
be recovered and pinned by ID. An empty queue leaves an unacknowledged
enqueue unresolved while the original PR remains open. A complete poll of
an empty queue permits a fresh enqueue after an identified entry disappears
and a fresh head gate passes. Any batch's front card in the repository can
take that slot, including while the displaced card's queue-commit gate is
still running. The displaced card waits while the new entry is active. If
the new entry lands, the displaced card gates again against the updated
base before it can proceed. A confirmed closure or merge of the original
PR also permits a new preparation when the queue is empty. The original
send claim is never replayed.

Without a committed check dispatch record, an interrupted merge outbox
claim can use the existing proven-absence recovery. An incomplete poll keeps
an uncertain check in reconciliation. A complete poll showing an empty queue
or a different group for the same PR settles the obsolete candidate, as does
a confirmed closure. Rebuilds require a fresh gate on the new group SHA.
In queue mode an open merge intent keeps the train front out of the gate
invalidation path. Claim, merge and lookup check for target changes and
settle the intent before gate processing resumes.
The core credits a landing only when GitHub confirms the exact tested
candidate and the correlated successful App check. A known landing without
that evidence requires owner acknowledgment.

Enqueue's expected-head guard cannot atomically pin the destination branch.
The approved rules must protect every queue the PR could enter during a
retarget, and the live trial must confirm that stale checks cannot release
retargeted or rebuilt groups. Verify that neither connector actor can bypass
the required checks and that the checked commit is the one GitHub lands.
The application leaves the connector off by default.

## 5. Deadlines and owner actions

| Wait | Default | Owner action after expiry |
|---|---|---|
| Full gate | 45 minutes per attempt | Retry on current commits, hold or drop the card |
| Candidate preparation | 10 minutes | Check GitHub again |
| Queue head check, enqueue and group appearance | 10 minutes after the head gate passes | Inspect the PR and its queue entry, then check GitHub again |
| Merge delivery and confirmation | 10 minutes across both, including retries | Check GitHub again |
| Train front with no progress path | 10 minutes | Check the train again, hold or drop the card |

The app stores deadlines in SQLite. A gate result that arrives at or after its deadline cannot authorize a
merge. An interrupted gate keeps its original deadline. The app reconciles an interrupted send before any
retry. A confirmation deadline applies only while the corresponding merge intent is outstanding. A follower's
wait points to the card holding its place in the train.

After three transport failures with proven absence, the owner can choose Check again to start a fresh review.
The failure budget follows the pull request across reviews and restarts. A replacement pull request starts
with a fresh budget.
