# Engine core: builder notes

Deviations from [engine.md](engine.md), one line each with the reason, and the open points of its section 11.
Code: `src/engine/` (entry points in `src/engine/index.ts`, shapes in `src/engine/types.ts`). Tests:
`test/engine-*.test.ts`, helpers in `test/support/engine-*.ts`; the independent rule tests are in `test/engine-rules/`.

## Shapes

- **Entry points:** `apply`, `want`, `assign` and `due` from `src/engine/index.ts`, with `defaultPolicy`, `launchKey`
  and `NEED_OPTIONS`. Section 2 names no module; this mirrors `src/db/index.ts`.
- **Field names follow the database columns** (`card_id`, `deadline_at`, ...), so the loop fills a view from rows
  without renaming.
- **`apply` returns `{ changes, reason }`.** `reason` is `applied`, or a code saying why nothing changed (`late`,
  `duplicate`, `superseded`, `not_wanted`, ...). Section 2 asks for "no change with a reason code".
- **The view carries the card's batch** (members, open runs, batch entries) and its open membership. Section 7
  needs it to end the batch in the same list as its last membership. Batch facts (`BatchCommand`, `BatchStuck`)
  take a view with `card: null`, or with the card for add (remove works with either).
- **The view comes from tables only** (data model rules 21-23, added by migration 5): `RunInfo.observation_ids`
  from `run_observation`, `DependencyInfo.waived` from `card_dependency.waived_at`, `NeedInfo.run_id` and
  `dependency_ids` from `needs_owner`. No rule reads a time to decide what an entry covered. `test/support/engine-db.ts`
  (`cardViewFromDb`) builds a view that way; the random test compares it with the model's view.
- **Three change types beyond the closed list:** `card_waiting` (a new `waiting_on` within a stage, rule 13 and
  now-screen-data.md section 4.4), `run_nudge` (a reminder counted on the run) and `dependency_waive` (sets
  `card_dependency.waived_at`).
- **A new entry is `need_open` with a local negative `ref`.** The loop writes its cause event and its alert
  outbox row (`alert:needs_owner:<id>`), since both need ids that only the database gives.
- **An outbox row for a run reserved in the same list names the run by `launch_key`**, for the same reason.
- **`assign` returns a fourth list, `waits`:** why each want without a grant waits, with the reason codes of
  now-screen-data.md section 2.1. The batch-stuck reasons need them anyway.
- **`want` returns `need`, `blocked` (a reason, or null when only the scheduler decides), `on` (`waiting_on`) and
  the run plan** (attempt, launch key, parent, the fix agent's server, the server a review must avoid).
- **The policy carries `installation_id`** (part of every launch key), and its pipeline type allows only gate `off`
  and merge `owner`. Slice 2 widens the type when it adds gate and merge by the core.
- **`TaskChanged.dependencies` carries each new dependency's stage and a `cycle` flag** set by the task source,
  which holds the dependency graph; a one-card view cannot see a cycle.
- **`RunReported` also carries `card_id`**, so "a report for another card is refused" can be checked.
- **`Granted` carries `agent_ref`:** the existing agent a fix is sent to (outbox kind `send`), or null for a new
  agent (`launch`).

## Rules settled here

- **`max_attempts` counts the tries of a kind in the current step:** since the card's last succeeded run that moved
  it. The `attempt` column numbers every row of a kind and must be unique (data model), so a review in fix round 3
  has attempt 4; counting rows would stop the third fix round at the default of 2. A succeeded run whose report did
  not move the card gets an error class (`stale_commit`: a verdict for an older commit; `same_head`: a fix without
  a new head; `stage_moved`: the card had left the run's stage) and does not end the step. Otherwise an agent
  reporting an old commit again and again would get reviews without end (review finding E14). No schema change:
  `error_class` is free text.
- **Fix rounds are all `fix` rows (section 5).** A fix retry therefore also needs a free round, or
  `fix_rounds_used` opens, so E14 holds for rows.
- **Owner decisions that allow one more try** (`attempts_used`/`one_more`, `run_failed`/`retry`,
  `run_overdue`/`cancel_retry`) count only for their run kind and step. `need_open` carries `run_id`, stored in
  `needs_owner.run_id`: the failed or overdue run, or the last try for `attempts_used`. A grant counts for that
  run's kind while the run is newer than the step's start. An entry without a run counts for every kind and step.
- **The "hold" options leave hold `blocked`** once no entry is open (now-screen open point 6). Nothing releases
  hold `blocked` in slice 1 except drop or removal from the batch. **Needs a release fact; owner decision.**
- **`remove_dependency` waives exactly the dropped dependencies its `blocked` entry names** (`dependency_ids`,
  stored with the entry and fixed; `dependency_waive` sets `card_dependency.waived_at` once). A dependency dropped
  later, also in the same millisecond or after the clock went back, is not named and opens a new entry (second
  re-check H2; the first version compared times). An entry from before migration 5 names none and is asked again. Database rows are never deleted, so a dependency cannot be removed. A cycle
  dependency is never stored. E4 is checked with waived dependencies counted as satisfied.
- **`blocked` opens in every stage that waits for work** (`up_next`, and `working` when a retry is due), not only
  in `up_next` (review finding M5).
- **The loop sends `TaskChanged` (no new dependencies) to every card depending on a card that was just dropped.**
  Otherwise the dependent learns of it only through `batch_stuck`.
- **Removing a card with an open run is refused (`open_run`).** Otherwise the run would leave the batch's limit
  while still open, and E15 would be unclear. Stop cancels instead. **Adding a card with an open run is refused
  (`card_has_open_run`):** after a stop its run may still await the cancel and would overfill the new batch (E6).
- **Every consumed observation id is a duplicate.** `RunInfo.observation_ids` lists them; the database keeps them
  in `run_observation` (written by `updateRun`, `transitionRun` and `recordNudge` whenever they set
  `last_observation_id`; `listRunObservations` reads them).
- **An `idle` observation of a run still `starting` or `unknown`** makes it `running` and sends the reminder at
  once (as for a running agent), so the observation id is stored with the reminder.
- **One card per pull request number.** The loop fills `view.pr_owner_card_id` (another card of the project with
  the fact's number) before `apply`. `PullRequestObserved` then returns `pr_conflict`; a work report closes its run
  as `failed`/`pr_conflict` with a `run_failed` entry (the work may exist, so no automatic retry).
- **A passed deadline is renewed from the later of now and the passed deadline**, also when a `starting` run turns
  `unknown` (review finding M4). The new deadline is always later, so the renewal is recorded whatever the clock
  says (E18) and the same fact again is superseded (E9). An owner's "wait longer" or "look again" sets now plus the
  timeout and is always recorded.
- **A retry prefers another server** than its failed or cancelled try before it (`RunPlan.avoid_host_id`); the
  same server only when no other has a free slot. When the owner selects **Retry** on a permanently
  refused fix send, the engine reserves a new attempt and sends the open findings to the parent
  worker again if its server is enabled and has worker slots. The failed outbox row remains as
  delivery evidence. If the bridge identifies the parent thread as archived, deleted or missing,
  the refusal is `refused_resume_unavailable`. **Retry** then gives a new agent the open findings
  and creates its worktree from the pull request head. The fix-round limit applies to both paths.
- **`HostChanged` with `enabled` resolves the card's `cannot_place` entry.** The scheduler places the want again or
  reports it again. The loop delivers it to cards with an open `cannot_place`. Runs on a disabled server continue.
- **A batch is stuck only when no ready want waits for a busy slot.** A want that waits for a slot held by another
  batch's run is a possible grant (E12): that run has a deadline. The loop passes `assign` the wants of every
  unfinished card of every running batch.
- **A fix's "new head" is compared with the head at its start (`run.base_sha`).** The pull request may report the
  new head before the agent does. A fix with the same head keeps the card in `fix` and uses a round.
- **Findings of a review of an older commit are kept only in `run.result`.** Otherwise a later fix would get them.
- **"Send back" stores the note as a `major` finding of the latest review run.** It grants no fix round, so
  `fix_rounds_used` may open next (matches now-screen-data.md `maxFix`).
- **A run that closes resolves `run_overdue`, `start_unclear` and `cancel_unclear`.** A run found running resolves
  `start_unclear`. A card that ends resolves its other entries; `start_unclear` and `cancel_unclear` stay because
  the run may still exist.
- **A run that fails while a cancel is asked for opens no `run_failed` entry**: the cancel already covers it.
- **Accepted states:** `StartRefused` only in `starting`; `LookupNotFound` only in `unknown`; `StartConfirmed`,
  `LookupFound` and observations in `starting` or `unknown`; a report in `starting`, `unknown` or `running`. A start
  confirmation or lookup can fill the handle of a run that already became `running` through an observation.
  Facts for a `reserved` run return `not_sent`.
- **`StartSending` for a closed run returns `late`.** Task 5's sender must then cancel the outbox row, not send.
- **`CannotPlace` is accepted although a grant in the same pass filled the batch.** The want is impossible
  whatever the limit.
- **E10 holds as written; narrow exception for a task closed without a known pull request.** With a pull request,
  "task closed" changes nothing and `merged` ends in `done` in either order. Without one, a card with nothing in
  flight (in `up_next`, no open run) is `dropped`; a card with work in flight gets a `task_closed` entry ("wait for
  the pull request", recommended; "drop") instead of a silent drop: a pull request may exist that the task source
  has not seen. A pull request stored meanwhile resolves it (`pr_found`). "Wait" is remembered (a resolved entry)
  and not asked again. Safest of the options considered (review finding H3): dropping loses work, holding without
  an entry would be a silent stall (E12).
- **A pull request closed at a new head voids the approval** (`merge` → `review`), like a new head while open;
  observed `open` again, the `pr_closed` entry closes (`pr_reopened`).
- **"Continue with a new pull request" frees the number and keeps head and stage** (E13 allows no move back to
  `working`). **A card in `merge` without a number waits for one**: the final pass of `apply` closes any
  `ready_to_merge` (`pr_replaced`) and opens `awaiting_pr` (options: open the pull request on GitHub, a link; drop),
  and `ready_to_merge` never opens without a number. This covers the decision in `merge` and an approval after it
  in `review` or `fix` (second re-check H1). The rule checker asserts it in every state. The task
  source (`src/task-source/sync.ts`, `github.ts`) looks up cards with a head, no number and a stage past `up_next`
  by their head commit (`GET /commits/{sha}/pulls`) and reports the newest open pull request as
  `PullRequestObserved`; storing a number resolves `awaiting_pr`, and in `merge` an open one at the same head opens
  `ready_to_merge` again (review finding H1).
- **E5 excludes the server of the latest `work` or `fix` run with a server, whatever its outcome.**
- **Error classes:** `refused_transient`, `refused_permanent`, `not_found`, `errored`, `gone`, `no_report`,
  `not_sent` (a reserved run that timed out), `pr_conflict`; on succeeded runs that did not move the card, keeping
  the step's budget of tries: `stale_commit`, `same_head`, `stage_moved`.

## Tests

- **Section 10 check 2:** `test/engine-examples.test.ts`, one example per table row of sections 4, 5 and 6.
- **Check 3 and 5:** `test/engine-random.test.ts`, 6 seeds × 1,500 steps, rules checked after every step. About
  3,500 lists of changes are written to an in-memory database of task 3 through the data-access layer, with the
  log rows; none is refused, and the tables are compared with the model every 100 steps. The facts include pull
  request numbers another card already has and replays of older observations. A failure prints
  `ENGINE_SEED=<seed>`. Planted defects (no reviewer exclusion, no hold sync, ignored dependencies, held card
  granted, fix after work, stale approval counts, batch never done, superseded deadline acts) are each caught.
- **Check 4, the walk:** `test/engine-walk.test.ts` (limit 1), `test/engine-walk-limit2.test.ts` (limit 2) and
  `test/engine-walk-more.test.ts` (three files so they run in parallel; the walk is in
  `test/support/engine-walk.ts`). To finish in seconds it uses limits of 1 try and 1 fix
  round (the owner's "one more" allows a second). It merges mirror states (swapped servers, swapped cards without a
  dependency); ties broken by server name make the server mirror an approximation. The state key holds the open
  run's base commit against the card's head and the tries left as the engine counts them. It walks the core facts,
  and tries the others (server outage, batch commands, pull request closed, owner grants, early reports, superseded
  deadlines) as one-step probes from every visited state and in extra walks. Pull request closed (also at a new
  head), reopened and replaced are walked moves in a one-card walk (in the two-card walks they multiply the states
  by about four, about 40 s). States visited: 4,139 (limit 1), 8,351 (limit 2), 2,613 (limit 2 with a dependency),
  1,128 (pull request follow-ups), 10,041 (outage and batch control).
- **Review findings:** `test/engine-review-fixes.test.ts`, tests for the findings of the first independent review
  and of the three re-checks (25 tests; four of them build the view from a real database). Each fails when its fix is
  undone (checked by undoing them one at a time).
- **E19:** `test/engine-combinations.test.ts`, 8 stages × 3 holds × 8 run states × 18 fact types.
- **Check 1:** `test/engine-purity.test.ts` scans `src/engine/` for I/O, clock and random use, including
  `Math["random"]`, `const { random } = Math` and aliases of `Math` (fixtures for each).
- **Check 6:** all engine tests (own and independent, 134: 125 pass, 9 skipped) take about 9.0 s together on the
  development machine (Node 24, 6 cores, parallel test files, measured 2026-12-06 with other jobs running).

## Independent rule tests

`test/engine-rules/` is byte for byte the suite written from engine.md without seeing the engine, except nine
`skip` options listed below (assertions untouched). It uses its own camelCase contract; `src/engine/index.ts` serves
it through `src/engine/contract.ts` (translation only: names, shapes, ids, option names, commit names), told apart
by the policy it is given. Result: 72 pass, 9 skipped, 0 fail.

Remaining disagreements (rule; what the test assumes; what the engine does; which is right and why):

- **D1, E15/E10** (`E15: PR merged or task dropped while an open run is cancelling`, skipped). The test assumes a
  task closed without a pull request drops the card at once, also with a run in flight. The engine opens
  `task_closed` instead (see E10 above). The engine follows review finding H3: a silent drop can throw away work
  whose pull request was not yet seen. The test's "merged" half still holds; its batch assertions hold after a
  "drop" decision.
- **D2, E20** (three DB tests, skipped). The tests write commit names such as `sha-1` into `run.base_sha`,
  `run.head_sha` and `card.head_sha`, which the database requires as 40 or 64 hex digits (data model rule 13), so
  the database refuses them whatever the engine does. A test defect: with the names hex-encoded on the way into
  the database (tried locally, not committed), all three pass.
- **D4, owner grants without their run** (five property tests skipped: E3, E4, E5, E12, E15). The contract keeps
  grants as counters per kind (`extraAttempts`); production ties each grant to the run it was given for
  (`needs_owner.run_id`), so it lapses when the step moves on (E14). The adapter binds a grant only where the run
  history alone makes its run certain, never from a limit (it may have changed since the grant): a grant is about a
  failed run, a run whose cancel was requested, or the latest try of a step whose tries ran out, never the
  succeeded run that ended an earlier step without a cancel request (every step allows at least one try, engine.md
  Tries). If the runs that may carry a grant all lie in the current step, every grant counts; if all lie before
  it, every grant lapsed. Otherwise the link is missing and the adapter throws (`engine-notes.md, D4`) instead of
  guessing. Some seeds of the five property tests reach that case, so they are skipped with that reason; the
  engine's own random test and walk check the same rules (E3-E5, E12, E15) on every step. Earlier versions tied
  every grant to the latest run of its kind (second re-check M5), then used today's attempt limit to find the
  recipient (third re-check M2); both could revive a lapsed grant. Fix-round grants count for the whole card in
  both, so they map exactly.
- **D3, contract gaps the adapter bridges** (no failing test; listed so nobody relies on them):
  - Owner grants are counters instead of resolved entries; the adapter turns them into resolved entries (see D4)
    and emits `record_extra_allowance`.
  - The contract has no column for the dependencies a `blocked` entry names; the engine writes them into the
    reason (`dependency dropped: 3, 4`), which the contract keeps verbatim, and the adapter reads them back.
  - No change stores an observation id except a reminder, and none stores `waiting_on` within a stage
    (`card_waiting` is dropped). The engine's idle-observation rule above keeps E9 replays exact anyway.
  - A batch view has no runs: other members' open runs become stand-ins that count against the limit; a stop
    cannot express cancel requests for them (dropped). The loop's real batch view has the runs.
  - A waived dependency is removed (`set_card_dependencies remove`) instead of marked, and resolved entries are not
    in the view, so a "hold" decision is not remembered once another entry opens and closes.
  - Commit names that are not hex are spelled as 64 hex digits for the engine and turned back on the way out.
  - Only gate `off` and merge by the owner (slice 1); `gateEnabled` and `mergeMode` are not read.

## Open points of section 11

- **Reopened task:** `done` and `dropped` stay final; `TaskChanged` on them returns `card_final`.
- **Fix to the worker's agent:** implemented as "reuse while the work run's agent has a reference, its server is
  enabled and has worker slots, and no fix try of this round failed"; otherwise a new agent gets the findings.
  Measure time and tokens per round in the first real batch.
- **`parallel_limit`** counts open runs, as written.
- **Deadlines** are the defaults of section 8 (`defaultPolicy`).
