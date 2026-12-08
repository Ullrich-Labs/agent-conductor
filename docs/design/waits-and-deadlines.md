# Waits and deadlines

A card selected for execution has a deadline wherever progress depends on another event. A deadline either leads to safe automatic recovery or to an actionable entry in Needs you. Times below are defaults. The loop uses the stored absolute deadline and checks it again after a restart. A deadline does not authorize another send, a gate pass, or a merge.

| State and wait reason | Deadline or trigger | Needs you | Owner actions |
|---|---|---|---|
| Up next outside a batch, never selected | Unbounded backlog. Planning has no execution commitment | — | Add to a batch when ready |
| Work, review, fix, gate or merge outside a batch | 10 min from detection | `wait_overdue` | Add to a new draft batch, then start it |
| Card in a disabled project with work outstanding | 10 min from detection | `wait_overdue` | Open Settings to enable the project |
| Draft batch with queued or active cards | 10 min from detection | `wait_overdue` | Start batch |
| Paused batch with queued or active cards | 10 min from detection. A run already dispatched keeps its own deadline | `wait_overdue` | Resume batch |
| Stopped batch with removed unfinished cards | Batch ends on Stop. Open runs keep their cancellation deadline. Settled unfinished cards outside a batch surface after 10 min | `cancel_unclear` or `wait_overdue` | Check cancellation, or add the card to a new draft batch and start it |
| Running batch with no progress path | Immediate when the scheduler detects it | `batch_stuck` | Check again or stop the batch |
| Owner hold or legacy blocked hold, any unfinished stage | Unbounded by owner choice. Entry is immediate | `wait_overdue` | Release hold |
| Open dependency, Up next or working | Uses the prerequisite's own deadline. A train front follows the prerequisite chain to an unexpired run, gate, candidate or merge deadline, or an owner entry (a run past its deadline no longer counts as progress). A cycle through train order or a chain with neither uses the train deadline. A running batch with no progress path uses the batch rule | Entry on the blocker, `train_stalled`, or `batch_stuck` | Act on the prerequisite, train, or batch |
| Dropped prerequisite or dependency cycle | Immediate | `blocked` | Waive a named dropped dependency or drop the card |
| Dependency landed outside the gate | Immediate on external merge evidence | `merge_conflict` on prerequisite | Acknowledge the ungated merge |
| Batch parallel limit, busy worker or reviewer slots, and fix or review host restrictions | Uses the blocking runs' existing deadlines, even if the reported scheduling reason changes | One entry per stalled blocker, shared by all waiting cards | Act on the blocking run |
| No eligible slot exists | Immediate on the scheduler's placement check | `cannot_place` | Change Settings or hold |
| Review has no verified current PR head | 10 min from detection. An attached PR needs two committed misses before its head is invalidated | `wait_overdue` or `train_stalled` | Open the PR or issue, check Settings, or check the train |
| Owner merge mode after approval | Immediate, then unbounded pending the owner's decision | `ready_to_merge` | Merge on GitHub or send back. Open the PR if the current head is unavailable |
| Approved card with no attached PR | Immediate, then unbounded pending a new PR or owner decision | `awaiting_pr` | Open a PR or drop |
| Closed PR | Immediate on observation | `pr_closed` | Drop or continue with a new PR at a known head |
| Issue closed before a PR was observed | Immediate. Choosing to wait uses the run or publication deadline, then 10 min from the decision if neither applies | `task_closed` or `wait_overdue` | Wait for a PR, drop, or open the issue |
| Missing or forbidden individual issue | Three observations spanning at least 5 min. Definitive removal uses the closed-issue path | `task_issue_access` | Open the issue, check Settings, or acknowledge until access returns |
| Run attempts exhausted | Immediate at the per-step cap, two attempts by default | `attempts_used` | Allow one more, hold, or drop |
| Fix rounds exhausted | Immediate at the cap, three rounds by default | `fix_rounds_used` | Allow one more, hold, or drop |
| Review head keeps changing | Immediate after two automatic replacements in the same step | `review_head_churn` | Retry review or hold |
| Terminal failure requiring a decision | Immediate, including permanent refusal, errored run or exhausted reminders | `run_failed` | Retry, hold, or drop |
| Reserved launch or fix send | 2 min from slot reservation. An unsent run closes and can retry safely | `attempts_used` when retry cap is reached | Allow one more, hold, or drop |
| Start or fix send in flight | 2 min from claim, with a 30 s default port timeout per call | `start_unclear` | Look again, confirm absence when allowed, or hold |
| Start delivery unknown | 10 min from uncertainty, renewed while unresolved | `start_unclear` | Look again, confirm absence when allowed, or hold |
| Work, review or fix running | 120, 45 or 60 min respectively | `run_overdue` | Wait longer, cancel and retry, or cancel and hold |
| Idle agent, waiting for a reminder or report | Running deadline plus the observation and bounded delivery rules. One nudge by default | `run_overdue` on undeliverable reminder, `run_failed` after the nudge limit | Cancel and retry or cancel and hold. Retry, hold, or drop after failure |
| Run cancellation, including unknown start or unchecked termination | 5 min for a running cancellation or the remaining start lookup deadline until the run is identified. Failed sends can surface earlier | `cancel_unclear` or `start_unclear` | Look again or confirm the worker stopped |
| Durable report receipt waiting for application | Four application attempts with retry backoff. An open cancellation remains governed by its own deadline | `report_application_failed` | Acknowledge |
| Engine processing failure during schedule, observation, deadline, or report | Immediate on a failed transaction that can still record an entry | `processing_failed` | Acknowledge |
| Work report waiting for the PR and commit | 10 min from accepted report, including ancestry retries | `pr_not_observed` | Check publication, rerun, hold, or adopt an observed head |
| Fix report waiting for the new head | 10 min from accepted report, including ancestry retries | `fix_not_published` | Check publication, rerun with a known head, hold, or adopt an observed head |
| Candidate preparation, missing admission ports or GitHub unavailable | 10 min from the candidate wait | `gate_failed` or `merge_wait` | Retry the gate or check GitHub. Restore ports when indicated |
| Queue head check publication, PR readiness, enqueue or group appearance | One 10 min wait after the head gate passes. A restart preserves the deadline and enqueue claim | `merge_wait` on the front card | Inspect the required checks and queue entry, then Check GitHub again. Resolve an ambiguous enqueue before attempting another |
| Full gate executing | 45 min per attempt. An interrupted attempt fails at restart | `gate_failed` | Retry the gate, hold, or drop |
| Superseded gate runner cleaning up | 10 min from cancellation | `gate_failed` | Retry after cleanup. Settlement clears the cleanup wait |
| Gate failed or automatic replacements exhausted | Immediate on failure or when the third supersession exhausts the allowance | `gate_failed` | Retry the gate, hold, or drop |
| Merge train front without a progress path | 10 min from detection | `train_stalled` | Check the train, hold, or drop |
| Merge train follower with a passing gate or waiting for production queue preparation | Inherits the deadline or existing entry of the card or intent ahead of it | Entry on the blocker | Act on the blocker. Now shows its card |
| Merge intent pending delivery or preflight | 10 min from intent creation, shared with confirmation | `merge_wait` | Check GitHub again |
| Merge in flight, accepted, or awaiting definitive confirmation | Same intent deadline, including lost response and restart | `merge_wait` | Check GitHub again |
| Merge transport retries exhausted after definitive absence | Immediate after three qualifying failures | `merge_wait` | Check again to request a fresh review, hold, or drop |
| Merge reported with missing or conflicting gate evidence | Immediate | `merge_conflict` | Check GitHub, acknowledge confirmed external merge, or drop where allowed |
| GitHub comment pending, sending, unknown or failed | 10 min from enqueue, or immediately on terminal failure. Ambiguous delivery also has a capped lookup | `wait_overdue` or `delivery_unclear` | Inspect the issue, check Settings, retry only a definitive failure, or acknowledge existing delivery review |
| GitHub label pending, sending, unknown or failed | Same outbox deadline. Conflicting later writes inherit the older uncertain write's wait | `wait_overdue` or `label_delivery_unclear` | Inspect the issue, retry a definitive failure, or confirm the exact earlier change |
| GitHub review summary publication | 10 min from enqueue across deferred, sending, retry and lookup states, or immediate on terminal failure | `wait_overdue` | Check Settings, retry a definitive failure, or reconcile uncertain delivery |
| Optional native GitHub approval publication | Same independent deadline even when credentials, rate limits or a closed PR defer publication | `wait_overdue` | Check Settings, retry a definitive failure, or reconcile uncertain delivery |
| Owner notification delivery | 10 min from enqueue, or immediate on terminal failure, while the original entry still needs attention | `wait_overdue` | Check Settings, retry a definitive failure, or reconcile uncertain delivery |
| Project task sync, including separate issue and PR polls | 30 s default per read. 10 min from the first failed poll for each lane | `wait_overdue` | Check the GitHub connection or project Settings |
| Runtime health, identity mismatch or unpaired enabled host | 30 s default per read. 10 min from first unsuccessful health check. A raised warning attached to an active run is immediate | `host_unhealthy` or `wait_overdue` | Check the host or pairing in Settings |
| Settings connection test queued, sending or interrupted | 60 s from enqueue, or immediate on terminal failure | `wait_overdue` | Retest in Settings |
| Runtime pairing queued, sending or interrupted | Same 60 s Settings deadline, or immediate on terminal failure | `wait_overdue` | Pair the host again in Settings |

Ordinary scheduling, delivery and integration entries are advisory. Acknowledge hides the current cause until it changes or 24 hours pass, whichever comes first. Dismiss hides the entry for one repeat interval, normally 10 minutes and 60 seconds for Settings tests. Both actions persist across restart while scheduling and reconciliation continue. A missing review head keeps one deadline per card until it progresses. Publication and merge-train waits use their dedicated deadlines.

Recovery clears the entry. A verified send or lookup clears delivery entries. Starting a retry or lookup by owner decision grants a fresh interval. Stop checking cancels a failed delivery. Checking an uncertain delivery resumes lookup only. Terminal failures and owner decisions keep their own choices and safety requirements. Each new advisory entry queues one owner notification. A failed notification is visible on Now and stops the notification chain. The server reconciles Settings waits on its 15-second timer when the engine loop is absent.

Migration 21 scopes the unique label delivery review index to unresolved entries. A reconciliation that fails again can open a new review while retaining the prior decision.

A `done` or `dropped` card, settled run or delivery, and finished batch have ended. Cancellation and merge intent reconciliation can outlive the card and keep their own deadlines. A disabled integration with no selected or outstanding work has no execution obligation. Importing unselected backlog does not create a timer for every issue.

The fake-clock integration matrix exercises the main paths through SQLite, the loop, and the operator's Now projection. It verifies that owner recovery commands change state and that provider-driven waits clear when fresh evidence arrives. Focused tests exercise dismissal, acknowledgement, and the shared deadlines of healthy and stalled blockers. Provider behavior is simulated in these checks.

## Owner alert delivery

Opening a Needs you entry and recording its first alert commit together. The outbox retains delivery evidence. An owner acknowledgement or decision settles the outstanding alert through the linked entry. When an entry still needs attention one ordinary wait interval after its initial delivery (10 minutes by default), the loop records one aging alert. Each entry has one key for opening and one for aging.

Delivery starts on admin opt-in. Each alert’s deadline starts when the app first attempts to publish it, after any pacing delay. The ntfy channel allows one automatic publish attempt every five seconds, including when draining a backlog. HTTP 429 pauses the whole alert lane until the provider’s Retry-After time, capped at one hour with a one-minute fallback for invalid or missing values. The pause survives restart and preserves retry attempts. An explicit owner retry clears the current destination’s provider pause and follows the normal publish pace.

Failures known to occur before sending use the ordinary retry budget and then retry every five minutes for up to 24 hours from the first attempt. An unreadable token fails before any request and prompts the owner to check the key store or replace the token. A lost reply, an interrupted send or any HTTP 5xx enters lookup before a retry. Lookup failures retry every five minutes, subject to any provider pause, within the same 24-hour recovery window. Only complete, inconclusive lookups spend lookup attempts. Recovery survives restart. The adapter filters the cache by correlation tag and reads up to 32 KiB. A matching receipt confirms delivery. **Retry alert (may send twice)** is reserved for unconfirmed delivery. Definitive failures offer **Retry delivery**. Overdue and failed sends surface on Now, Settings, and Insights. Delivery warnings never send alerts of their own.

A cache miss permits an automatic retry only with `APP_OWNER_ALERT_NTFY_AUTHORITATIVE_CACHE=1`. Use it when publishes and polls share the authoritative persistent cache, accepted messages are cached synchronously and retained for at least six hours, replay requests bypass proxy caches and lagging replicas, and the deployment guarantees no publish can take effect more than 60 seconds after the request starts. A complete tag-filtered miss for the same destination permits retry from 60 seconds through six hours after the attempt. A clock reading earlier than the attempt defers the check without spending an attempt. Incomplete responses, expired cache windows, and other cache misses leave delivery unconfirmed.

The ntfy Settings test publishes once, then polls for the receipt immediately. A complete poll with no messages allows up to four more polls, with waits of 1, 1, 2, and 4 seconds. The publish, polls, and waits share one 10-second deadline. If no receipt matches, an incomplete poll, a wrong-tag message, or exhausted retries gives a configuration error. HTTP and transport errors end the test immediately.

Set `APP_OWNER_ALERT_NTFY_TOPIC_URL` to the HTTPS URL of an approved private topic. The encrypted token and enablement are bound to that server and topic. A new destination starts off and requires its own token and opt-in. The token needs publish and subscribe access, and the server needs caching enabled. Confirm receipt on the owner’s device after a passed Settings test. Alerts carry a fixed title, a generic card or batch identifier, and a link to the signed-in board. Issue and batch titles, descriptions, worker output, errors and credentials stay out of notifications.
