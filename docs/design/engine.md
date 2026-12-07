# Engine core: the next step for a card, and slots

Status: task description for slice 1, task 4. Draft for review. Stack-neutral: it describes functions and rules,
not the code.

Read [overview.md](overview.md) and [data-model.md](data-model.md) first. "The app" means this project.

## 1. What this task delivers

1. The **card machine**: pure functions that turn one fact about a card into changes, and say what the card needs
   next.
2. The **scheduler**: one pure function that gives waiting cards to free slots.
3. Tests for every rule in section 9: example tables, random sequences, and a walk through every combination.
4. A short note for every deviation from this document, with the reason.

Not in this task: reading and writing the database and the outbox sender (task 5), the agent runtime adapter
(task 6), the test gate and merging by the core (slice 2).

## 2. Shape

Four pure functions. The names are suggestions. The overview speaks of two deciding functions: these are the card
machine (`apply` and `want`) and the scheduler (`assign`). `due` is a small helper.

| Function | Input | Output |
|---|---|---|
| `apply(view, fact, now, policy)` | One card with its runs, findings and open "needs you" entries; one fact | A list of changes |
| `want(view, policy)` | The same view | What the card needs next (a run of one kind, an owner decision, nothing) and why it waits |
| `assign(wants, slots, batches, policy)` | The wants of all cards, the slot table, the batches with their limits | Three lists of facts: grants (which want gets which slot), wants that can never be placed, batches that are stuck |
| `due(open runs, now)` | Open runs with their deadlines | One `DeadlinePassed` fact per run that is over time |

How the loop (task 5) uses them:

- **A fact arrives** (an agent reports, the runtime answers, a person decides). In **one transaction**: write the
  audit row, load the card view, call `apply`, write the changes. SQLite runs one writer at a time, so facts are
  applied in a fixed order. There is no inbox table: if the transaction fails, the sender of the fact tries again.
  One exception is deliberate: an agent report is stored and acknowledged when it arrives (columns on the run row:
  a durable inbox, marked as applied by the loop in the same transaction as its `apply`). A cancellation can land
  between receipt and application; the report is then late: "closed is closed" (section 4) applies, the report is logged as late and changes nothing, and the pull request facts (section 6) tell the card what exists.
- **After every fact, and on the slow safety check**: call `due`, apply its facts, then call `want` for the cards
  that could move and `assign` once. Each result of `assign` is a fact and goes through `apply` like any other. A
  grant becomes a run row in state `reserved`, a slot lease and an outbox row, in one transaction.

Every change of a stage, a hold or a run state therefore comes out of `apply`. The loop tracks advisory deadlines without changing these fields. See [Waits and deadlines](waits-and-deadlines.md).

Rules for all four functions:

- Plain data in, plain data out. No I/O, no database, no clock, no random values. The same input gives the same
  output, whatever the order of the input lists.
- `now` is a plain argument. `apply` uses it only to stamp times and to set new deadlines. The loop and `due` decide when to emit deadline facts.
- Every input has a defined result. A fact that does not fit the current state returns "no change" with a reason
  code. The functions never throw on valid data.
- The output never asks for a write that the database of task 3 would refuse.
- The loop builds every view from tables, never from the event log (data model, "the log is a record"): the
  consumed observations of a run (`run_observation`), the waived dependencies (`card_dependency.waived_at`), the
  dependencies a `blocked` entry names (`needs_owner.dependency_ids`), and the run each "needs you" entry is about
  (`needs_owner.run_id`, which scopes an owner grant to a kind and step).

`apply` returns changes from a closed list: move a run to a state, move a card to a stage, set or clear a hold, set
card fields (pull request, head commit), add findings or mark them fixed, open or resolve a "needs you" entry, add
an outbox row, change a batch or a batch membership. The loop writes the log rows that belong to each change.

## 3. Facts

| Fact | Comes from | Carries |
|---|---|---|
| `StartSending` | Outbox sender, in the transaction that marks the outbox row `sending` | Run |
| `StartConfirmed` | Runtime adapter | Run, the runtime's reference |
| `StartRefused` | Runtime adapter. Definite: nothing was started | Run, error class (`transient` or `permanent`) |
| `StartUnclear` | Runtime adapter (timeout, lost answer), or the loop at start-up for rows left in `sending` | Run |
| `LookupFound`, `LookupNotFound` | Runtime adapter, look-up by launch key. `NotFound` only when the runtime answered and is sure | Run, reference, observed status |
| `RunReported` | The agent, through the report tool | Launch key, result (see below) |
| `RunObserved` | Runtime adapter: pushed, or from the slow cross-check | Run, status (`active`, `idle`, `errored`, `gone`) |
| `CancelConfirmed` | Runtime adapter | Run |
| `DeadlinePassed` | `due` | Run, the deadline it was computed for |
| `PublicationDeadlinePassed` | Loop timer | Card, closed work or fix run, and the stored publication deadline |
| `PullRequestObserved` | Task source (task 8) | Card, number, state (`open`, `merged`, `closed`, `missing`), head commit when accessible, and verified ancestry for a pending work report |
| `TaskChanged` | Task source (task 8) | Card, closed, new dependencies |
| `TaskIssueAccessChanged` | Task source (task 8) | Card, status (`needs_owner`, `restored`, `removed`). `needs_owner` opens a task access entry and carries the reason, observation count and first-seen time. `restored` and `removed` resolve that entry. |
| `OwnerDecision` | UI | "Needs you" entry, the chosen option, and the displayed PR number and head when the choice acts on a PR |
| `ReleaseHold` | UI | Card and authenticated owner's id |
| `BatchCommand` | UI | Batch: start, pause, resume, stop, add or remove a card |
| `HostChanged` | Settings or health check | Server, enabled or not |
| `Granted`, `CannotPlace`, `BatchStuck` | `assign` | See sections 6 and 7 |

"Start" means the request that begins a run: a new agent, or a message to an existing agent for a fix round.

What a report must contain:

| Run kind | Result |
|---|---|
| `work` | Pull request number, head commit, short summary |
| `review` | Verdict (`approve` or `changes`), the commit that was reviewed, findings (severity, title, location) |
| `fix` | New head commit, the findings it addressed |

Rules for facts:

- **Twice is once.** Applying the same fact a second time changes nothing.
- **Closed is closed.** A fact about a closed run changes nothing and is logged as late.
- **A report needs the launch key of the run.** A report with an unknown key, or for another card, is refused.
- **A report proves the run exists.** A valid report for a run in `starting` or `unknown` is accepted.
  Its receipt rules out **It did not start: start again**, even before the loop processes the report.
- **A verdict counts only for the commit it names.** A review of an older commit closes the review run but does not
  move the card; the card wants a new review.
- A `DeadlinePassed` fact for a deadline that has since been replaced changes nothing.

## 4. Run lifecycle

| State | Meaning | Leaves on | When the deadline passes |
|---|---|---|---|
| `reserved` | The run row, its slot and the start request are stored. Nothing was sent. | `StartSending` → `starting` | → `cancelled`. Safe, because nothing was sent. The card wants again. |
| `starting` | The request is being sent. | `StartConfirmed` → `running`. `StartRefused` → `failed`. `StartUnclear` → `unknown`. | → `unknown`, opens the `start_unclear` entry and sets the lookup deadline, all in the same list of changes. Every new deadline after a passed one lies after it (`unknown` timeout from the later of now and the passed deadline), so the same fact again is superseded (E9). |
| `unknown` | Sent, answer unclear. Keeps its slot. | `LookupFound` → `running`, or closed if it has ended and no cancel is pending. `LookupNotFound` → `failed`. | "Needs you" entry and a new deadline. **Never a second start.** |
| `running` | The agent works. | With no cancel pending, `RunReported` → `succeeded`, or `RunObserved` `errored` or `gone` → `failed`. `CancelConfirmed` → `cancelled`. | "Needs you" entry and a new deadline. A cancellation entry stays open without repeat deadline reminders. |
| `succeeded`, `failed`, `cancelled` | Closed. | Nothing. | No deadline. |

- The sender may send only after its change of the outbox row from `pending` to `sending` succeeded. A run in
  `reserved` therefore always means "not sent".
- Closing a run sets its end time and releases its slot in the same list of changes.
- **Retry is a new run.** After `failed` or `cancelled` the card may want the same kind again. That is a new row,
  with the next attempt number and a new launch key. The launch key is built from the installation's own id, the
  card, the kind and the attempt number, so the same attempt can never be reserved twice (rule 2 of the data model).
- **Automatic retry** only for a start that definitely did not happen (`StartRefused` with `transient`,
  `LookupNotFound`, a `reserved` run that ran out of time) and for a run that is `gone`, up to `max_attempts` for
  that kind. A retry prefers another server than the failed or cancelled try before it, and takes the same server
  only when no other has a free slot. Every other failure opens a `run_failed` entry.
- **Observations carry a stable id.** Every change that stores a `RunObserved` id on the run (`last_observation_id`)
  also stores it in `run_observation` (data model rule 23), and the loop gives `apply` every id of that table for
  the run, so a replayed observation changes nothing, also after a newer one (E9). The reminder count below moves
  only on a new id.
- **No report.** When an agent is observed `idle` without a report, the core sends one reminder and counts it on
  the run; a run still `starting` or `unknown` is `running` from that observation on. At `max_nudges`, the next `idle` closes the run as `failed` with the class `no_report` and opens a
  `run_failed` entry. The work may exist, so there is no automatic retry.
- **Cancel.** A cancel request is stored on the run with a short deadline, and an outbox row asks the runtime.
  Only a `cancel` result of `workerProcess: "stopped"` yields `CancelConfirmed`. An `unchecked` result or a
  terminal observation leaves the worker's stop unconfirmed. The run keeps its slot while the sender retries up
  to the attempt limit. Exhaustion or a passed deadline opens one `cancel_unclear` entry identifying the worker
  by run and host. The initial alert is sent once for this entry. **Look again** gives an exhausted action one
  more capped round with the same entry. After checking the worker, the owner can release the slot with an audited
  decision. A `reserved` run closes at once. A valid report moves a cancelling `starting` or `unknown` run to
  `running`, settles its start delivery, and opens the cancellation entry even if runtime lookup is unavailable.
  The sender resolves the exact run by launch key when it has no handle. The report stays in the inbox until
  the run closes and is then handled as a late report.

Slice 1 answers every passed deadline of a sent run with a "needs you" entry. Slice 2 adds automatic answers
(extend while the agent is active, cancel and retry) and deadlines on waits that have no run.

## 5. Card stages

The stage says which kind of run the card needs. It moves forward on a positive fact about the current commit, and
back only on the two negative facts named in the table.

| Stage | The card wants | Moves on |
|---|---|---|
| `up_next` | A `work` run, once it is in a running batch, has no hold, and every card it depends on is `done` | First `work` run reserved → `working` |
| `working` | A `work` run, or verification of its successful report | Verified work PR and commit → `review` (E23, E25) |
| `review` | A `review` run at the current head of an open pull request observed by the task source, if none is open | `approve` for the current head → next stage by policy. `changes` → `fix`. |
| `fix` | A `fix` run with the open findings, or a task-source observation after a successful report | The task source verified the reported fix on the pull request → `review` (E21), or `done` if already merged |
| `gate` | Slice 2: a gate run. Slice 1 skips this stage. | |
| `merge` | Slice 1: an owner decision "ready to merge". Slice 2: a merge by the core. | Pull request observed `merged` → `done`. Head commit changed → `review`. Owner sends it back → `fix`. |
| `done`, `dropped` | Nothing | Final in slice 1 |

- **Slice 1 policy:** gate `off`, merge by `owner`. An approval moves the card to `merge` and opens a "ready to
  merge" entry. Slice 2 switches both to `core` without changing this table.
- **Fix rounds** are counted as `fix` run rows of the card, never by time. When a `changes` verdict arrives and
  `max_fix_rounds` is used up, the card gets a "needs you" entry instead of another round.
- **Tries (E14, E24).** The core records the sent commit as the review run's base. A verdict naming a different
  commit is a failed attempt. Repeated mismatches reach the usual attempt limit, and the entry explains the
  discrepancy. A verdict for the sent commit becomes stale when the PR head moves. Genuine stale verdicts and
  superseded review reservations do not spend normal attempts. After two automatic replacements in one review
  step, the third stale run opens `review_head_churn`. The owner can reset that separate limit or hold.
- **Work publication (E23, E25).** A work report closes its run and releases the slot. The card stays in
  `working` until the task source verifies the reported PR number and commit. The observed PR head can be the
  reported commit or a descendant. Until verification, the PR is a candidate. The app does not attach or review
  it automatically. A missing or mismatching PR eventually opens `pr_not_observed` with the reported number
  and commit.
- **Fix publication (E21).** A successful fix closes its run and releases the slot. The task source must
  observe a PR head different from the fix base. That head can equal the reported commit. A descendant
  head also qualifies when GitHub verifies that it contains the reported commit and that the reported
  commit descends from the fix base. This verification closes the addressed findings, including when the
  first verified observation is already merged. A merged PR stays in verification while an
  ancestry comparison is unresolved. A timeout opens `fix_not_published` with the reported commit.
- **Publication decisions (E26, E27).** The loop reads the stored deadline from the database at startup and
  uses its deadline timer after startup. Both waits use the `unknown` duration (10 minutes by default).
  Check again re-arms the wait. Rerun grants another attempt and, for a fix, another fix round. Hold suspends
  the timer and preserves the pending run. Releasing that hold re-arms the wait across a restart. When the task
  source has observed an open PR, the owner can explicitly choose to review its current head. This records
  the owner's adoption of that observed target. It keeps earlier findings open until review. A missing,
  closed, or already assigned PR cannot be adopted. Two consecutive committed misses for an attached PR
  invalidate its prior observation (E29). A miss expires after three configured poll intervals. Source
  comparisons have a short deadline within the remaining poll budget. Failures leave the candidate
  unverified and store backoff independently of applying the source observations (E30).
- **Decisions on a PR (E28).** Publication choices, sending back an approval, and replacing a closed PR
  carry the number and head shown with the choice. The engine checks both against its current view before
  resolving the entry. A changed selection leaves the entry and card unchanged and asks the owner to refresh.
  Choices that act on the current PR head require that head to be known (E31). Checking publication uses the
  reported commit named in the entry.
- **A fix goes back to the worker.** The `fix` run points to the `work` run as its parent. If that agent still
  exists, the fix is a message to it and needs a slot on its server. If the agent is gone or its server is switched
  off, a new agent gets the findings.
- **Sent back by the owner.** The owner's note is stored as a finding, and the card moves from `merge` to `fix`.
- **Pull request facts apply in every stage.** `merged` → `done`, and open runs get a cancel request. `closed`
  without a merge → "needs you" (`pr_closed`); observed `open` again, that entry closes. A new head commit is
  stored on the card; in `merge` it also voids the approval and closes the "ready to merge" entry, whether the
  pull request is open or closed at the new head.
- **One card per pull request.** A pull request number that another card of the project already has is not
  stored: a `PullRequestObserved` with it changes nothing (reason `pr_conflict`), and a `work` report naming it
  closes the run as `failed` with the class `pr_conflict` and opens a `run_failed` entry. The loop tells `apply`
  which card has the number (the database holds one card per number and project).
- **Continue with a new pull request** (`pr_closed` entry) frees the closed pull request's number and keeps the
  head commit and the stage: E13 allows no move back to `working`. **A card in `merge` without a pull request
  number never offers "ready to merge"**: however it got there (this decision in `merge`, or an approval after it
  in `review` or `fix`), the "ready to merge" entry closes (nothing to merge yet) and an `awaiting_pr` entry opens:
  the owner opens the new pull request on GitHub. In `review`, scheduling waits for the replacement to be observed. Other stages retain their usual rules. **What the task source produces:** for every card with a head commit, no pull request
  number and a stage past `up_next` that is not final, it looks up the open pull requests that contain the head
  commit (GitHub: `GET /repos/{repo}/commits/{head}/pulls`) and reports
  `PullRequestObserved(card, number, state = open, head commit of that pull request)` for the newest one. `apply`
  stores the number and closes `awaiting_pr`; in `merge` at the same head the "ready to merge" entry opens again,
  at another head the approval is void and the card moves to `review` like any head change. From then on the pull
  request is followed by its number.
- **Task closed.** With a pull request: no change, the pull request decides, so `merged` and a closed task end in
  `done` in either order (E10). **Narrow exception, without a pull request:** a card with no work in flight (still
  in `up_next`, no open run) is `dropped`. A card with work in flight is not dropped silently: a `task_closed`
  entry asks the owner (wait for the pull request; drop). A pull request reported meanwhile closes the entry and
  decides (a later `merged` ends in `done`); "wait" is not asked again; "drop" drops the card and cancels its runs.
- **A dependency that is `dropped`** gives the waiting card the hold `owner` and a "needs you" entry of kind
  `blocked`, in every stage that waits for work (`up_next`, and `working` for a retry). "Remove the dependency"
  waives exactly the dependencies the entry names, stored when it opens (`needs_owner.dependency_ids`), never
  inferred from times (`card_dependency.waived_at`); a dependency dropped later, even in the same millisecond,
  opens a new entry.

Holds and "needs you":

- A held card gets no new run. Runs that are open continue.
- The hold `owner` is set while the card has an open "needs you" entry. An explicit “Hold” decision persists
  as `blocked` when no entry is open. The owner can use “Release hold” on the card with no open entry (E22).
  `apply` clears the explicit hold, preserves existing limits, and lets normal scheduling continue. A pending
  fix publication wait resumes its deadline. Attempt-limit entries explain where to find the release action.
- At most one open entry per card and kind, except for report application failures, which open one entry per run.
- Every entry names a recommended option first. An `OwnerDecision` must pick one of the stored options.

| Entry kind | Opened when | Options, recommended first |
|---|---|---|
| `ready_to_merge` | Review approved (slice 1) | Merge on GitHub (the entry closes when the merge is observed); send back with a note |
| `run_overdue` | A `running` deadline passed | Wait longer; cancel and retry; cancel and hold |
| `start_unclear` | An `unknown` deadline passed | Look again; confirm that it does not exist; hold |
| `cancel_unclear` | A cancel was not confirmed in time or exhausted its attempts | Look again; release after you confirm the worker stopped |
| `report_application_failed` | A stored report exhausted its application attempts | Acknowledge |
| `run_failed` | A run failed and is not retried by itself: the agent ended with an error, stopped without a report, or the start was refused for a lasting reason | Retry; hold; drop |
| `fix_not_published` | A successful fix report is still awaiting its exact PR head at the deadline | I published it, check again. Run the fix again. Hold. Review the current head when an open PR is observed. |
| `pr_not_observed` | A successful work report is still awaiting independent verification at the deadline | I published it, check again. Run the work again. Hold. Review the current head when an open PR is observed. |
| `review_head_churn` | The PR head changed through three review starts or runs in the current step | Try review again. Hold. |
| `attempts_used` | `max_attempts` reached | One more attempt; hold; drop |
| `fix_rounds_used` | `max_fix_rounds` reached | One more round; hold; drop |
| `pr_closed` | Pull request closed without a merge | Drop; continue with a new pull request |
| `blocked` | A dependency was dropped, or would form a cycle | Remove the dependency; drop |
| `awaiting_pr` | A card in `merge` without a pull request number (after "continue with a new pull request") | Open the pull request on GitHub (the entry closes when the task source reports it); drop |
| `task_closed` | The task was closed while work is in flight and no pull request is known | Wait for the pull request; drop |
| `cannot_place` | No server can ever take this run | Change servers or rules; hold |
| `batch_stuck` | A running batch cannot move (section 7) | Shows the reasons |

## 6. Scheduler

`assign` runs once per pass over all wants.

A want can be granted when all of these hold:

1. Its batch is `running`. A `paused` batch starts nothing new; its open runs continue.
2. The card has no hold.
3. The batch has fewer open runs than its `parallel_limit`. Every open run of the batch counts, of any kind and in
   any open state, `unknown` included.
4. An enabled server has a free slot of the right role: `worker` for `work` and `fix`, `reviewer` for `review`.
5. For a `review`: the server is not the one that ran the card's latest `work` or `fix` run.
6. For a `fix` sent to an existing agent: the server is that agent's server.
7. For a `review`: its base equals the latest observed open pull request head. The sender checks again
   before dispatch (E17).

Order when wants compete:

1. `fix` before `review` before `work`. Finishing a started card beats starting a new one.
2. Then the position in the batch, then `order_key`, then the card id.
3. Among fitting servers: the one with the most free slots of that role, then by name.

Results:

- **Grants**: card, kind, slot, parent run, attempt number, launch key, and the runtime, model and thinking level
  from the routing table in the policy. A card gets at most one grant per pass.
- **Impossible wants**: no enabled server has a slot of that role at all, or the only one is excluded by rule 5.
  These are returned with the reason and become a `cannot_place` entry. A want that is only waiting for a busy
  slot is not impossible, also when the run holding that slot belongs to another batch: it waits on a busy slot
  (`no_free_slot`), and that run has a deadline.
- **Stuck batches**: see section 7.

## 7. Batches

- `draft` → `running` on start. An empty batch does not start. `running` ⇄ `paused`. Stop → `stopped`: open runs
  get a cancel request and the remaining cards leave the batch. A card whose run is still open (waiting for its
  cancel) cannot be added to another batch until the run has closed (reason `card_has_open_run`), so it never
  counts against that batch's limit (E6).
- A membership goes from `queued` to `active` with the card's first grant, and to `finished` when the card is
  `done` or `dropped`.
- A card whose pull request is `merged` stays `active` in its batch until its open runs have closed (cancel
  confirmed or ended). The membership then finishes, and the batch becomes `done` in the same list of changes as
  the last membership (E15). A `running` batch also becomes `done` when its last card is removed.
- **Stuck.** `assign` reports a `running` batch as stuck when it has an unfinished card, no open run, no grant in
  this pass and no open "needs you" entry on itself or on any of its cards. A live publication wait only exempts its own card. If every unfinished card has such a deadline, the batch can still progress. Otherwise it gets one `batch_stuck` entry
  that lists why each card waits. A batch whose ready card waits only because a run of another running batch
  holds the slot it needs is **not** stuck and gets no `cannot_place`: it waits on a busy slot, and the other run
  has a deadline (E12).

## 8. Policy

Plain data, read from the settings. The defaults are starting values; slice 3 corrects them from measured runs.

| Setting | Default |
|---|---|
| Deadline `reserved`, `starting` | 2 minutes each |
| Deadline `unknown` | 10 minutes |
| Deadline `running` | `work` 120, `review` 45, `fix` 60 minutes |
| Deadline for a cancel | 5 minutes |
| `max_attempts` per kind | 2 |
| `max_nudges` | 1 |
| `max_fix_rounds` | 3 |
| Pipeline | gate `off`, merge by `owner` |
| Routing | Per run kind: runtime, model, thinking level |
| Reviewer on another server | on |

## 9. Rules to test

A second model writes its own tests from this section alone, without reading the code. Each rule is checked after
every step of a random sequence of facts and passes.

| No. | Rule |
|---|---|
| E1 | A card never has two open runs, and never gets two grants in one pass. |
| E2 | Open leases never exceed the slots of a server and role. An open `work`, `review` or `fix` run holds exactly one lease; a closed run holds none. |
| E3 | A held card is never granted. A card in a batch that is not `running` is never granted. |
| E4 | A card is never granted `work` while a card it depends on is not `done`. |
| E5 | A review never runs on the server of the card's latest `work` or `fix` run. |
| E6 | The open runs of a batch never exceed its `parallel_limit`. |
| E7 | No `work` grant takes a slot that a grantable `fix` could have used, and no `review` or `work` grant uses the last place under a batch limit while a `fix` of that batch is grantable. |
| E8 | The same input gives the same output, also when the input lists are shuffled. |
| E9 | Applying a fact twice equals applying it once. A fact about a closed run changes nothing. |
| E10 | `merged` and "task closed" end in `done` in either order. `StartConfirmed` after `StartUnclear` ends in `running` with no second run. |
| E11 | No sequence of `DeadlinePassed` facts closes an `unknown` run or leads to a second run for its card. |
| E12 | No silent stall: a `running` batch always has an open run with a deadline, a possible grant, an open "needs you" entry, or an active publication deadline, or it becomes `done` in this step. A want waiting for a slot held by another batch's run is a possible grant. |
| E13 | A card moves forward only as section 5 lists. It moves back only from `review` to `fix` (verdict `changes`), from `merge` to `review` (head commit changed) and from `merge` to `fix` (the owner sends it back). `done` and `dropped` never change. |
| E14 | Without an owner decision a card never has more than `max_fix_rounds` fix runs or more than `max_attempts` attempts of one kind in one step (section 5). Clock values, also ones that jump back, change no count and no order. |
| E15 | A batch is `done` only when every card in it is finished or removed, and never while one of its runs is open. |
| E16 | Open card entries set hold `owner`. The explicit owner-hold flag persists independently and shows as `blocked` when no entry is open. |
| E17 | A review is reserved and sent only at the observed open PR head. A verdict advances the card only when its commit equals both the sent review commit and the currently observed open PR head. A report of the wrong commit spends an attempt (E24). |
| E18 | `due` with an earlier `now` returns nothing that a later `now` would not. Apart from stamped times and deadlines, the output of `apply` does not depend on `now`. |
| E19 | Every combination of stage, hold, run state and fact type returns a result without an error. |
| E20 | Every list of changes is accepted by the database of task 3, with its log rows (rules 7, 19 and 20 there). |
| E21 | A new fix commit is verified by the task source before `fix` moves to `review`. The successful run closes immediately, the card waits with a deadline, and a timeout offers the owner publication recovery. |
| E22 | Releasing an explicit hold with no open card entry grants no extra allowance. After hand publication on a held review card, release schedules exactly one review of the newly observed head. |
| E23 | A work publication wait survives a restart and opens `pr_not_observed` at the deadline. An active wait cannot hide a stalled sibling. |
| E24 | A review of the wrong commit spends an attempt. A genuine stale review uses a separate capped relaunch allowance. |
| E25 | An automatic work transition requires task-source evidence that the reported PR contains the reported commit. A mismatching or absent PR stays unattached. |
| E26 | The independent rule contract preserves the run of a publication entry. Owner recovery can recheck, rerun, hold, or adopt an observed open head. |
| E27 | SQLite enforces same-card, succeeded, stage-matched publication runs and consistent owner holds. Release before publication restores the deadline across a restart. |
| E28 | A decision for a displayed PR number and head cannot act after either changes. The entry remains open. |
| E29 | An attached PR needs two consecutive misses to invalidate its last observed head. One transient miss preserves an approval for the current head. |
| E30 | A failed or timed-out ancestry comparison backs off that candidate while other observations and the retry time commit. |
| E31 | The UI hides current-head choices when the head is unknown, and the engine refuses those choices even when a request explicitly sends a null head. |

The walk: two cards, two servers with one worker and one reviewer slot each, a batch limit of 1 and of 2. Visit
every state reachable by the facts of section 3, with deadlines classified as current, expired or superseded (so
repeated `unknown` timeouts add no new states), and check E1 to E6 and E11 to E17 in each.

## 10. Acceptance checks

1. The four functions import nothing that does I/O, reads a clock or draws random values. A test scans the imports.
2. One example test for each row of the tables in sections 4, 5 and 6.
3. Random-sequence tests for E1 to E20. A failing run prints its seed and can be repeated from it.
4. The walk passes. The number of states it visited is reported.
5. In the random runs, every list of changes is written to a real in-memory database of task 3 and none is refused.
6. All tests of this module finish in under 10 seconds on the development machine (measured, reported).
7. The independent tests of the second model pass. Each one that fails is settled as a defect in the code, in the
   test or in this document, and the decision is recorded.
8. The names of this project and of any private system do not appear (`node scripts/dev/brand.mjs --check`).

## 11. Open points for the builder to settle and report

- What a reopened task should do. Slice 1 treats `done` and `dropped` as final.
- Whether a fix round should re-use the worker's agent or always start a fresh one. Measure time and tokens per
  fix round in the first real batch.
- Whether `parallel_limit` should count open runs (as here) or cards in progress. Ask the owner after the first
  batch.
- The default deadlines. They are guesses until real durations exist.
