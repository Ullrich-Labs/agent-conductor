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
  take a view with `card: null`, or with the card for add and remove.
- **Two change types beyond the closed list:** `card_waiting` (a new `waiting_on` within a stage, rule 13 and
  now-screen-data.md section 4.4) and `run_nudge` (a reminder counted on the run).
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
  `run_overdue`/`cancel_retry`) count only for their run kind and step. `need_open` carries `run_kind` and
  `last_run_id` (the card's latest run when the entry opened); the loop stores them in the entry's cause event data
  and loads them into the view. A grant counts while `last_run_id` is not older than the step's start. An entry
  without them (none exist yet) counts for every kind and step.
- **The "hold" options leave hold `blocked`** once no entry is open (now-screen open point 6). Nothing releases
  hold `blocked` in slice 1 except drop or removal from the batch. **Needs a release fact; owner decision.**
- **`remove_dependency` waives the dependencies its `blocked` entry names.** `need_open` carries `dependency_ids`
  (stored in the cause event data, like the run kind above). A dependency dropped later opens a new entry. Database
  rows are never deleted, so a dependency cannot be removed. A cycle dependency is never stored. E4 is checked with
  waived dependencies counted as satisfied.
- **The loop sends `TaskChanged` (no new dependencies) to every card depending on a card that was just dropped.**
  Otherwise the dependent learns of it only through `batch_stuck`.
- **Removing a card with an open run is refused (`open_run`).** Otherwise the run would leave the batch's limit
  while still open, and E15 would be unclear. Stop cancels instead. **Adding a card with an open run is refused
  (`card_has_open_run`):** after a stop its run may still await the cancel and would overfill the new batch (E6).
- **Every consumed observation id is a duplicate.** `RunInfo.observation_ids` lists them; the loop reads them from
  the audit log of the run's facts (the run row keeps only `last_observation_id`, unchanged).
- **One card per pull request number.** The loop fills `view.pr_owner_card_id` (another card of the project with
  the fact's number) before `apply`. `PullRequestObserved` then returns `pr_conflict`; a work report closes its run
  as `failed`/`pr_conflict` with a `run_failed` entry (the work may exist, so no automatic retry).
- **A passed deadline is renewed from the later of now and the passed deadline.** The new deadline is always later,
  so the renewal is recorded whatever the clock says (E18) and the same fact again is superseded (E9). An owner's
  "wait longer" or "look again" sets now plus the timeout and is always recorded.
- **A retry prefers another server** than its failed or cancelled try before it (`RunPlan.avoid_host_id`); the
  same server only when no other has a free slot.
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
  `LookupFound` and observations in `starting` or `unknown`; a report in `starting`, `unknown` or `running`.
  Facts for a `reserved` run return `not_sent`.
- **`StartSending` for a closed run returns `late`.** Task 5's sender must then cancel the outbox row, not send.
- **`CannotPlace` is accepted although a grant in the same pass filled the batch.** The want is impossible
  whatever the limit.
- **E10 needs the pull request to be known.** A card dropped by "task closed" before any pull request was seen
  stays dropped when `merged` arrives (E13: dropped never changes). engine.md section 5 now says so; the task
  source must observe a merge before it reports the task closed.
- **A pull request closed at a new head voids the approval** (`merge` → `review`), like a new head while open;
  observed `open` again, the `pr_closed` entry closes (`pr_reopened`).
- **"Continue with a new pull request" frees the number and keeps head and stage.** Moving back to `working` (asked
  by the review) would be a fourth backward move that E13 forbids, and the independent E13 tests fail on it. The
  replacement attaches when observed; at a new head it voids an approval. **Open: owner decision** whether E13
  should allow `review`/`fix`/`merge` → `working` on this decision.
- **E5 excludes the server of the latest `work` or `fix` run with a server, whatever its outcome.**
- **Error classes:** `refused_transient`, `refused_permanent`, `not_found`, `errored`, `gone`, `no_report`,
  `not_sent` (a reserved run that timed out), `pr_conflict`; on succeeded runs that did not move the card:
  `stale_commit`, `same_head`, `stage_moved`.

## Tests

- **Section 10 check 2:** `test/engine-examples.test.ts`, one example per table row of sections 4, 5 and 6.
- **Check 3 and 5:** `test/engine-random.test.ts`, 6 seeds × 1,500 steps, rules checked after every step. About
  3,500 lists of changes are written to an in-memory database of task 3 through the data-access layer, with the
  log rows; none is refused, and the tables are compared with the model every 100 steps. The facts include pull
  request numbers another card already has and replays of older observations. A failure prints
  `ENGINE_SEED=<seed>`. Planted defects (no reviewer exclusion, no hold sync, ignored dependencies, held card
  granted, fix after work, stale approval counts, batch never done, superseded deadline acts) are each caught.
- **Check 4, the walk:** `test/engine-walk.test.ts` and `test/engine-walk-more.test.ts` (two files so they run in
  parallel; the walk is in `test/support/engine-walk.ts`). To finish in seconds it uses limits of 1 try and 1 fix
  round (the owner's "one more" allows a second). It merges mirror states (swapped servers, swapped cards without a
  dependency); ties broken by server name make the server mirror an approximation. The state key holds the open
  run's base commit against the card's head and the tries left as the engine counts them. It walks the core facts,
  and tries the others (server outage, batch commands, pull request closed, owner grants, early reports, superseded
  deadlines) as one-step probes from every visited state and in extra walks. Pull request closed (also at a new
  head), reopened and replaced are walked moves in a one-card walk (in the two-card walks they multiply the states
  by about four, about 40 s). States visited: 2,982 (limit 1), 5,972 (limit 2), 2,131 (limit 2 with a dependency),
  819 (pull request follow-ups), 4,436 (outage and batch control).
- **Review findings:** `test/engine-review-fixes.test.ts`, one test per finding of the first independent review
  (13 tests). Each fails when its fix is undone (checked by undoing them one at a time).
- **E19:** `test/engine-combinations.test.ts`, 8 stages × 3 holds × 8 run states × 18 fact types.
- **Check 1:** `test/engine-purity.test.ts` scans `src/engine/` for I/O, clock and random use, including
  `Math["random"]`, `const { random } = Math` and aliases of `Math` (fixtures for each).
- **Check 6:** all engine tests (own and independent, 122) take 8.1 to 8.7 s together on the development machine
  (Node 24, 6 cores, parallel test files, measured 2026-12-06 with other jobs running).

## Open points of section 11

- **Reopened task:** `done` and `dropped` stay final; `TaskChanged` on them returns `card_final`.
- **Fix to the worker's agent:** implemented as "reuse while the work run's agent has a reference, its server is
  enabled and has worker slots, and no fix try of this round failed"; otherwise a new agent gets the findings.
  Measure time and tokens per round in the first real batch.
- **`parallel_limit`** counts open runs, as written.
- **Deadlines** are the defaults of section 8 (`defaultPolicy`).
