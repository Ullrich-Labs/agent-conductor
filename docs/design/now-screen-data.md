# What the Now screen and the card drawer need from the server

Status: design for slice 1. Draft for review. It is the contract between the server snapshot (task 9) and the
screens (task 10). Both tasks build to this document; a change to it is a change to both.

Read [overview.md](overview.md), [data-model.md](data-model.md), [engine.md](engine.md) and the
[clickable draft](ui-draft.html) first. "The app" means this project.

## 1. Summary

- The screens make **one snapshot request** and then follow **one stream of small changes**.
- The snapshot holds everything the Now screen and the card drawer show, for every card on the Now screen. Opening
  the drawer needs no extra request.
- Each change replaces whole objects (a card, an entry, a server). There are no partial patches.
- Every change carries a number. A missing number means a gap; the screen then loads the snapshot again.
- **The server derives everything that depends on a rule.** The screens group, sort by a given key, count list
  lengths, format times and pick colours from a given tone. Nothing else (section 5).
- Fields that belong to slice 2 or 3 (forecasts, typical times, server load, cleanup) are in the shape now and are
  `null` in slice 1. The screens hide what is `null`.

Endpoint names below are proposals; task 9 may rename them but not change the shapes.

| Request | Purpose |
|---|---|
| `GET /api/now` | The snapshot (section 2) |
| `GET /api/now/stream?boot=…&after=…&access=…` | The live changes (section 3), as server-sent events |
| `POST /api/needs/{id}/decide` | Body `{ optionId, note? }`. Becomes an `OwnerDecision` fact |
| `POST /api/batches/{id}/command` | Body `{ command, cardId? }`. Becomes a `BatchCommand` fact |

A post returns `202 Accepted` or an error. The screen does **not** change its state on a post: it shows the button
as pending until the resulting change arrives on the stream, or the post fails. This keeps one source of state.

## 2. The snapshot

All times are UTC milliseconds (`Ms`), as in the data model. Ids are the database ids.

```ts
type Ms = number;
type Id = number;

interface NowSnapshot {
  boot: string;              // changes on every server start
  seq: number;               // position in the live stream this snapshot matches
  serverTime: Ms;            // clock reading taken under the publish lock (section 3.2, rule 4)
  timezone: string;          // IANA name, for clock display and for "today"
  dayStart: Ms;              // the published start of "today" (section 3.2, rule 5)
  viewer: {
    role: "viewer" | "operator" | "admin";
    access: string;          // opaque: the session and its role revision (section 3.2, rule 7)
  };
  policy: PolicyView;
  status: LiveStatus;
  projects: Project[];
  batches: Batch[];          // running, paused, draft, then done or stopped today (section 4.6)
  needs: Need[];             // open "needs you" entries, oldest first
  cards: Card[];             // every card on the Now screen, in display order
  lanes: LaneMeta[];         // always five, in board order
  servers: Server[];         // every host, enabled or not, ordered by name
  activity: ActivityItem[];  // highest id first, at most 20 (section 4.8)
  notices: null;             // slice 2: housekeeping (cleanup proposals)
  suggestion: null;          // slice 3: "next batch" suggestion
}

interface PolicyView {
  gate: "off" | "core";      // slice 1: "off"
  merge: "owner" | "core";   // slice 1: "owner"
  maxFixRounds: number;
  maxAttempts: Record<RunKind, number>;
}

interface LiveStatus {
  runtimes: { name: string; state: "connected" | "degraded" | "down"; checkedAt: Ms }[];
  serversReachable: number;
  serversEnabled: number;
  slots: Record<SlotRole, { busy: number; total: number }>;   // over enabled servers
}

interface Project { id: Id; name: string; repo: string; url: string }
```

### 2.1 Cards and the drawer

```ts
type Lane = "up_next" | "working" | "review_fix" | "gate_merge" | "done_today";
type Stage = "up_next" | "working" | "review" | "fix" | "gate" | "merge" | "done" | "dropped";
type Hold = "none" | "owner" | "blocked";
type Tone = "normal" | "warn" | "bad";

interface Card {
  id: Id;
  projectId: Id;
  key: string;               // "#431"
  title: string;
  url: string;               // the issue
  externalUrl: string | null;
  size: "S" | "M" | "L" | null;
  risk: "low" | "medium" | "high" | null;
  lane: Lane;
  stage: Stage;
  stageSince: Ms;
  sortKey: string;           // order inside the lane; compare as plain strings
  hold: Hold;
  holdReason: string | null;
  tone: Tone;
  needIds: Id[];             // open entries on this card
  batch: { id: Id; position: number } | null;
  ready: boolean;            // up_next only: could start as soon as its batch and a slot allow
  waiting: Waiting;
  run: RunView | null;       // the open run; else the latest closed run; null if none yet
  rounds: { review: number; fix: number; maxFix: number };   // maxFix includes rounds granted by the owner
  openFindings: Partial<Record<Severity, number>>;
  pr: { number: number; url: string; headSha: string } | null;
  outcome: "merged" | "dropped" | null;      // done_today only
  doneAt: Ms | null;
  startToEndMs: number | null;               // first work run start to doneAt
  line: string;              // the status line under the card, written by the server
  detail: CardDetail;
}

interface Waiting {
  on: "agent" | "slot" | "dependency" | "owner" | "gate" | "merge" | "nothing";
  reason: WaitReason;
  since: Ms;
  text: string;              // one short sentence, written by the server
}

type WaitReason =
  | "none"                     // nothing to wait for (done, dropped)
  | "agent_working"            // an open run is running
  | "run_starting"             // reserved or starting
  | "run_unclear"              // unknown: a start was sent, the answer is unclear
  | "cancel_pending"           // a cancel was asked for and not yet confirmed
  | "not_in_batch"
  | "batch_draft"
  | "batch_paused"
  | "batch_limit"              // the batch has parallel_limit open runs
  | "no_free_slot"             // a slot of the right role exists but is busy
  | "reviewer_server_excluded" // only the worker's own server has a free reviewer slot
  | "fix_server_busy"          // a fix waits for its agent's server, even if another worker slot is free
  | "dependency_open"
  | "owner_decision"           // an open "needs you" entry
  | "held";                    // hold "blocked" without an open entry

interface RunView {
  id: Id;
  kind: RunKind;
  attempt: number;
  state: RunState;
  server: { id: Id; name: string } | null;
  runtime: string;
  model: string;
  effort: string;
  startedAt: Ms | null;
  endedAt: Ms | null;
  deadlineAt: Ms | null;     // open runs only; when the app alerts you
  lastActiveAt: Ms | null;   // "last output 40 s ago"; null in slice 1 (open point 9)
  nudges: number;
  cancelRequestedAt: Ms | null;
  errorClass: string | null;
  agentUrl: string | null;   // "Open agent thread"
  verdict: "approve" | "changes" | null;     // review runs
  reviewedSha: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  cost: number | null;
  typicalMs: null;           // slice 3
}

type RunKind = "work" | "review" | "fix" | "gate" | "merge" | "triage";
type RunState = "reserved" | "starting" | "running" | "unknown" | "succeeded" | "failed" | "cancelled";
type Severity = "blocker" | "major" | "minor" | "nit";   // see open point 3

interface CardDetail {
  firstStartedAt: Ms | null;
  happening: string;         // "What is happening", written by the server
  next: { kind: RunKind | "owner"; label: string; typicalMs: null }[];
  nextText: string;          // "What happens next", written by the server
  runs: (RunView & { findings: Finding[] })[];      // newest first
  intervals: {
    stage: Stage;
    waitingOn: Waiting["on"];
    enteredAt: Ms;
    leftAt: Ms | null;
    typicalMs: null;         // slice 3
  }[];                       // oldest first
  dependencies: { cardId: Id; key: string; title: string; url: string; stage: Stage; done: boolean }[];
                             // may name cards that are not on the Now screen
  actions: CardAction[];
  similar: null;             // slice 3: "What similar cards tell us"
}

interface Finding {
  id: Id;
  severity: Severity;
  title: string;
  location: string | null;
  fixedByRunId: Id | null;
}

interface CardAction {
  kind: "open_issue" | "open_pr" | "open_agent" | "remove_from_batch";
  label: string;
  href: string | null;       // links
  enabled: boolean;          // per viewer (section 3.2)
  disabledText: string | null;   // per viewer
}
```

### 2.2 "Needs you"

```ts
type NeedKind =
  | "ready_to_merge" | "run_overdue" | "start_unclear" | "cancel_unclear" | "run_failed"
  | "attempts_used" | "fix_rounds_used" | "pr_closed" | "blocked" | "cannot_place" | "batch_stuck"
  | "awaiting_pr" | "task_closed";

interface Need {
  id: Id;
  kind: NeedKind;
  cardId: Id | null;         // exactly one of cardId and batchId is set
  batchId: Id | null;
  openedAt: Ms;
  title: string;             // "#427 Checkout rounding" or "Batch 7"
  summary: string;           // one or two sentences, written by the server
  options: NeedOption[];     // recommended first
  stuck: { cardId: Id; key: string; waiting: Waiting }[] | null;   // batch_stuck only
}

interface NeedOption {
  id: string;                // fixed per kind, see section 4.3
  label: string;
  recommended: boolean;      // true for the first option only
  kind: "decide" | "link";   // a link opens href and does not post
  href: string | null;
  needsNote: boolean;
  enabled: boolean;          // per viewer (section 3.2): false for the role viewer
}
```

### 2.3 Batches, servers, lanes, activity

```ts
interface Batch {
  id: Id;
  projectId: Id;
  name: string;
  state: "draft" | "running" | "paused" | "done" | "stopped";
  parallelLimit: number;
  startedAt: Ms | null;
  finishedAt: Ms | null;
  counts: { cards: number; queued: number; active: number; finished: number; removed: number;
            merged: number; dropped: number };
  openRuns: number;
  needIds: Id[];             // entries on the batch itself
  commands: BatchCommandView[];   // every command the batch state allows now
  forecast: null;            // slice 3: "likely done 15:40 · 80% sure by 16:25"
}

interface BatchCommandView {
  command: "start" | "pause" | "resume" | "stop";
  enabled: boolean;          // per viewer (section 3.2)
  disabledText: string | null;   // per viewer
}

type SlotRole = "worker" | "reviewer" | "gate";

interface Server {
  id: Id;
  name: string;
  enabled: boolean;
  state: "ok" | "unreachable" | "disabled";   // see open point 3
  roles: SlotRole[];         // roles with at least one slot that is not retired
  slots: {
    id: Id;
    role: SlotRole;
    slotNo: number;
    run: { runId: Id; cardId: Id; cardKey: string; kind: RunKind; state: RunState } | null;
  }[];                       // not retired; by role, then slot number
  free: Record<SlotRole, number>;
  line: string;              // "#428 fix round · 1 slot free", written by the server
  metrics: null;             // slice 2: CPU, memory, disk
}

interface LaneMeta {
  lane: Lane;
  title: string;             // "Up next", "Working", "Review & fix", "Gate & merge", "Done today"
  subtitle: string;          // "ready, not started yet", "median 19 min start to merge", …
  count: number;             // cards of this lane in `cards`
  backlog: number | null;    // up_next only, see section 4.1
  medianStartToEndMs: number | null;   // done_today only
}

interface ActivityItem { id: Id; at: Ms; cardId: Id | null; text: string }
```

## 3. Live changes

### 3.1 Messages

The stream sends server-sent events. Each event's data is one JSON message:

```ts
type StreamMessage =
  | { type: "change"; boot: string; seq: number; at: Ms; ops: Op[] }
  | { type: "beat"; boot: string; seq: number; serverTime: Ms }   // every 15 s; seq is the current one
  | { type: "reload"; boot: string };                              // the server cannot continue this cursor

type Op =
  | { op: "card.put"; card: Card }          | { op: "card.drop"; id: Id }
  | { op: "need.put"; need: Need }          | { op: "need.drop"; id: Id }
  | { op: "batch.put"; batch: Batch }       | { op: "batch.drop"; id: Id }
  | { op: "server.put"; server: Server }    | { op: "server.drop"; id: Id }
  | { op: "lanes.put"; lanes: LaneMeta[] }
  | { op: "status.put"; status: LiveStatus }
  | { op: "policy.put"; policy: PolicyView }
  | { op: "projects.put"; projects: Project[] }
  | { op: "day.put"; dayStart: Ms }
  | { op: "activity.add"; item: ActivityItem };
```

The stream request is `GET /api/now/stream?boot=…&after=…&access=…`, with `access` from the snapshot.

A `put` carries the whole object and replaces the old one by id, or adds it. A `drop` removes it.
`activity.add` inserts the item by id (highest first), ignores an id it already has, and keeps the 20 highest ids,
so the list always equals the one a fresh snapshot would hold. Applying the same message twice gives the same state.

### 3.2 Server rules

1. **One message per committed transaction** that changes anything shown, sent after the commit, in commit order.
   SQLite has one writer, so commit order is well defined. A transaction that changes nothing shown sends nothing.
2. A message lists **every** object the transaction changed, including the derived ones: a card that moves also
   sends `lanes.put`; a lease change sends `server.put` and `status.put`; a new entry sends `need.put` and the
   `card.put` or `batch.put` that now lists it.
3. `seq` is a counter held in memory. It grows by exactly 1 per `change` message and starts at 0 with a new `boot`.
4. **Commit, sequence and snapshot are serialized** by one lock in the server process, the publish lock:
   - A writer takes the lock, runs its write transaction, assigns the next `seq` and builds the message **inside**
     the transaction, commits, appends the message to the ring buffer and hands it to the open streams, and only
     then releases the lock. No commit is ever visible without its `seq`.
   - The snapshot takes the lock, begins a read transaction and makes its first read (in SQLite's WAL mode the read
     view is fixed by the first read, not by `BEGIN`), records the current `seq`, copies the published state of
     rule 5 and takes its `serverTime` reading, releases the lock, and reads the rest inside the same read
     transaction. Its `seq` is therefore exactly the last message whose changes it holds, from the database and
     from the published state alike.
   - Time-based messages (rule 5) take the same lock.
5. **Values that do not come from the database are published state.** Only two exist in slice 1: the runtime
   health (`LiveStatus.runtimes`) and `dayStart`. The server holds them in memory and changes them only under the
   publish lock, with a `change` message of their own: `status.put` for health, and for a new day `day.put` plus
   `card.drop` for yesterday's done cards, `batch.drop` for yesterday's finished batches and `lanes.put`. Every
   derived value uses the published `dayStart`, never a fresh clock reading, so "done today" in a snapshot and in
   the stream always agree. No server-written text contains a relative time ("for 5 min"); the screen formats those
   from timestamps. `tone` depends on stored state only in slice 1. These messages are at most one safety-pass
   interval late.
6. The server keeps the last 500 messages. A stream request is **accepted** when `boot` is the current one and every
   message after `after` up to the current `seq` is still held; this includes `after` equal to the current `seq`,
   also `0` on a fresh boot with no messages yet. An accepted request gets the missed messages first, then live
   ones. Any other request gets one `reload`. The hand-over from
   replay to live is atomic: under the publish lock the stream subscribes (new messages go to its own buffer) and
   copies the ring-buffer messages after `after`; then it sends those, then drains its buffer, skipping any `seq` it
   has already sent.
7. **Stored messages are the same for every viewer.** The ring buffer holds objects without the fields marked
   "per viewer" (`enabled`, `disabledText` of options, commands and card actions). Each stream fills them in from
   its own session's role when it sends a message; the snapshot does the same.
   - The session has a **role revision** that grows on every change of the user's role. `viewer.access` names the
     session and the revision the snapshot was built for.
   - A stream request whose `access` does not match the session's current revision gets one `reload`; a request
     without a valid session is refused (401). This covers a role change between snapshot and stream and during a
     disconnect.
   - When the role changes or the session ends while a stream is open, the server closes it.
8. **Board membership is derived, so every change to it is sent.** A card that leaves every lane gets `card.drop`
   and one that enters a lane gets `card.put`, each with `lanes.put` for the new counts and `backlog`. This covers a
   new day (done or dropped before today), and an `up_next` card that falls into the backlog: a queued card with an
   open dependency removed from its batch, a held unbatched card whose hold is cleared while a dependency is open,
   and the reverse moves.

### 3.3 How a screen applies them

```text
start:     load the snapshot; open the stream with boot and after = snapshot.seq
change:    if boot differs              -> reload
           if seq <= current seq        -> ignore (already applied)
           if seq >  current seq + 1    -> reload (a gap)
           else apply the ops in order, then current seq = seq
beat:      update the clock offset; if boot differs or seq > current seq -> reload
reload:    close the stream; load the snapshot again; replace the whole state; open a new stream with
           after = snapshot.seq
silence:   no message for 45 s -> close the stream and open a new one with after = current seq
closed:    the server closed the stream (role changed, signed out, restart) -> reload; if the snapshot
           request is refused (401), show the sign-in page
refused:   the stream request is refused (401) -> show the sign-in page
unknown op type -> reload (an older screen meets a newer server)
```

There is **one stream at a time**. Each stream the screen opens gets a new local number; a message, error or close
from a stream that is no longer the current one is ignored. A reconnect always asks from the last `seq` the screen
has applied, never from the last one it received, and always with the `boot` and `access` of the snapshot the
state came from.

The stream shows its state in the header: live, reconnecting, or offline since a given time. Offline is the only
state the screen derives by itself.

## 4. Where each field comes from

"Derived" means the server computes it (section 5). Table and column names are those of the data model.

### 4.1 Lanes and stages

The lane follows the stage. The hold never changes the lane; a held card stays where it is with its hold shown.

| Lane | Cards in it | Order (`sortKey`) |
|---|---|---|
| `up_next` | Stage `up_next` and at least one of: queued in an unfinished batch, `ready`, held | Batch position (cards in a batch first), then `card.order_key`, then id |
| `working` | Stage `working` | `stage_since`, oldest first |
| `review_fix` | Stage `review` or `fix` | `stage_since` |
| `gate_merge` | Stage `gate` or `merge` | `stage_since` |
| `done_today` | Stage `done` or `dropped` with `card.closed_at` ≥ `dayStart` | `closed_at`, newest first |

| Field | Source |
|---|---|
| `key`, `title`, `url`, `externalUrl`, `size`, `risk` | `card.source_key` (with `#`), `title`, `url`, `external_url`, `size`, `risk` |
| `stage`, `stageSince`, `hold`, `holdReason` | `card.stage`, `stage_since`, `hold`, `hold_reason` |
| `lane`, `sortKey` | Derived from the tables above |
| `ready` | Derived: stage `up_next`, hold `none`, every `card_dependency` target is `done` |
| `batch` | `batch_card` with state `queued` or `active` (rule 9: at most one) |
| `pr` | `card.pr_number`, `card.head_sha`; the URL from `project.repo` |
| `outcome`, `doneAt` | `card.stage` (`done` → merged, `dropped`), `card.closed_at` |
| `startToEndMs` | Derived: `closed_at` minus the first `work` run's `started_at`; 0 if negative |
| `rounds` | Derived: count of the card's `run` rows of kind `review` and `fix`; `maxFix` is `max_fix_rounds` from policy plus one for each resolved `fix_rounds_used` entry of the card with resolution `one_more` |
| `openFindings` | Derived: `review_finding` rows of the card's runs with `fixed_by_run_id` null, by severity |
| `LaneMeta.backlog` | Derived: the up_next cards that are not in the lane, that is not queued in an unfinished batch, not ready and not held (a dependency is open). They are counted, not sent. An unbatched held card is in the lane, not in the backlog |
| `LaneMeta.medianStartToEndMs` | Derived over the `done` cards of today; `null` when there are none |

### 4.2 Runs per card

| Field | Source |
|---|---|
| `run` | The card's open run (rule 1: at most one); else the run with the highest id; else `null` |
| `id`, `kind`, `attempt`, `state` | `run.id`, `kind`, `attempt`, `state` |
| `server` | `run.host_id` → `host.name` |
| `runtime`, `model`, `effort` | `run.runtime`, `model`, `effort` |
| `startedAt`, `endedAt`, `deadlineAt` | `run.started_at`, `ended_at`, `deadline_at` |
| `nudges`, `cancelRequestedAt`, `errorClass` | `run.nudges`, `cancel_requested_at`, `error_class` |
| `verdict`, `reviewedSha` | `run.result` of a `review` run |
| `agentUrl` | Derived: the runtime adapter turns `run.external_ref` into a link; `null` if it has none |
| `tokensIn`, `tokensOut`, `cost` | `run.tokens_in`, `tokens_out`, `cost` |
| `detail.runs[].findings` | `review_finding` rows of that run |
| `detail.intervals` | `stage_interval` rows of the card |
| `detail.firstStartedAt` | `started_at` of the card's first `work` run |
| `detail.dependencies` | `card_dependency` joined to `card`, also for cards not on the Now screen |
| `lastActiveAt` | Slice 1: `null`. Needs a stored time of the last `active` observation (open point 9) |

### 4.3 "Needs you": kinds, options and the recommended action

Every entry is a `needs_owner` row with `resolved_at` null: `kind`, `card_id`, `batch_id`, `opened_at`. The
`options` column stores the option ids below, in this order; the first is `recommended_action`. The server adds the
labels, links and `enabled` (false for the role `viewer`). `summary` is written from `needs_owner.reason` and the
facts of the card.

| Kind | Option ids, recommended first | Notes |
|---|---|---|
| `ready_to_merge` | `merge_on_github` (link to the pull request), `send_back` (note) | Closes when `merged` is observed |
| `run_overdue` | `wait_longer`, `cancel_retry`, `cancel_hold` | |
| `start_unclear` | `look_again`, `confirm_missing`, `hold` | |
| `cancel_unclear` | `look_again`, `treat_as_gone` | |
| `run_failed` | `retry`, `hold`, `drop` | |
| `attempts_used` | `one_more`, `hold`, `drop` | |
| `fix_rounds_used` | `one_more`, `hold`, `drop` | |
| `pr_closed` | `drop`, `continue_new_pr` | |
| `blocked` | `remove_dependency`, `drop` | |
| `cannot_place` | `change_settings` (link to Settings), `hold` | |
| `awaiting_pr` | `open_pr_on_github` (link to the branch), `drop` | A card in `merge` without a pull request number (after `continue_new_pr`); closes when the new pull request is observed |
| `task_closed` | `wait_for_pr`, `drop` | Task closed with work in flight and no pull request seen; closes when one is |
| `batch_stuck` | none in slice 1; `stuck` lists each card and why it waits | See open point 5 |

The nav count is the number of open entries. A card's `tone` is `bad` while it has one.

### 4.4 Waiting reasons

`waiting.on` is the open `stage_interval.waiting_on` of the card (rule 13: exactly one). `waiting.reason` is the
reason the engine's `want` gives (engine section 2), mapped to the list below. `since` is the open interval's
`entered_at`. The first row that fits wins, so a cancel pending beats a running agent, and an open entry (also
`cannot_place`) shows as `owner_decision`. The engine writes `stage_interval.waiting_on` by the same table, so `on` and `reason`
always agree.

| `reason` | `on` | When |
|---|---|---|
| `owner_decision` | `owner` | An open entry on the card |
| `held` | `owner` | Hold `blocked` without an open entry |
| `cancel_pending` | `agent` | `cancel_requested_at` is set on the open run |
| `run_unclear` | `agent` | The open run is `unknown` |
| `run_starting` | `agent` | The open run is `reserved` or `starting` |
| `agent_working` | `agent` | The open run is `running` |
| `dependency_open` | `dependency` | A `card_dependency` target is not `done` |
| `not_in_batch`, `batch_draft`, `batch_paused`, `batch_limit` | `slot` | The card wants a run; its batch does not allow it |
| `no_free_slot`, `reviewer_server_excluded`, `fix_server_busy` | `slot` | Scheduler rules 4, 5 and 6 |
| `work_publication`, `fix_publication` | `merge` | The task source must verify the reported commit on the pull request |
| `pr_unobserved` | `merge` | The task source must verify the current pull request head before review |
| `none` | `nothing` | Done or dropped |

Slice 1 reserves `on: gate` for later use. A card ready to merge waits on the owner (`owner_decision`).

### 4.5 Slots per server and servers

| Field | Source |
|---|---|
| `name`, `enabled`, `state` | `host.name`, `enabled`, `state` |
| `slots` | `host_slot` rows with `retired_at` null |
| `slots[].run` | The `slot_lease` with `released_at` null on that slot → its `run` and card |
| `roles`, `free`, `line` | Derived from the slots |
| `LiveStatus.slots`, `serversReachable`, `serversEnabled` | Derived over enabled hosts |
| `LiveStatus.runtimes` | The runtime adapter's last health check (held in memory, not stored) |

### 4.6 Batch state

| Field | Source |
|---|---|
| `name`, `state`, `parallelLimit`, `startedAt`, `finishedAt` | `batch` |
| `counts` | Derived from `batch_card.state`; `merged` and `dropped` split `finished` by the card's stage |
| `openRuns` | Derived: open runs of the batch's cards (the count the scheduler limits) |
| `needIds` | `needs_owner` rows with this `batch_id` |
| `commands` | Derived from `batch.state`: draft → start (disabled with a reason while the batch is empty); running → pause, stop; paused → resume, stop; done, stopped → none. `enabled` per viewer |
| Order of `batches` | Running (by `started_at`), paused, draft (by id), then done or stopped today (by `finished_at`). The header shows the first batch and "+ n more" for the other unfinished ones; the rail lists all |

### 4.7 Deadlines and times

| Shown | Field | Source |
|---|---|---|
| "18 min" on a card | `run.startedAt` | Elapsed time, formatted by the screen |
| "You get an alert at …" | `run.deadlineAt` | `run.deadline_at`: when it passes, the engine opens an entry and alerts |
| "Needs you · 6 min" | `need.openedAt` | `needs_owner.opened_at` |
| Ticker time | `activity.at` | `event.at` |
| "13:52" in Done today | `card.doneAt` | `card.closed_at` |
| "Time so far" rows | `detail.intervals` | `stage_interval.entered_at`, `left_at` |
| "typical 25", "likely done" | `typicalMs`, `forecast` | Slice 3; `null` now |

### 4.8 Activity

The 20 rows of `event` with the highest ids that concern a card, a batch or a server, highest id first, with
`text` written by the server. `id` is `event.id`. The order is by id, not by clock (data model, ground rules). This is one of the two history reads the data model allows (data model, acceptance check 4).

## 5. What the server derives, and what the screens may do

The server derives: `lane`, `sortKey`, `ready`, `tone`, `waiting` (all fields), `rounds`, `openFindings`, `line`,
`happening`, `next`, `nextText`, `outcome`, `startToEndMs`, every option list and `recommended`, every
`enabled` and `commands`, `actions`, `agentUrl`, server `roles`, `free` and `line`, `LiveStatus`, batch `counts`
and `openRuns`, `LaneMeta` and `dayStart`. Every sentence that depends on state is written by the server.

`tone` rules: `bad` while the card has an open entry; `warn` while its open run is `unknown`, has a cancel pending,
or has been nudged; otherwise `normal`. Slice 3 adds "over the typical time" to `warn`; that time-based value then joins the published state of section 3.2, rule 5.

The screens may only:

- group cards by `lane` and order them by `sortKey`; order entries as sent;
- count list lengths and show given numbers;
- format times in `timezone`, and show elapsed times as local clock minus `startedAt`, corrected by the offset
  `serverTime − local clock` taken from the snapshot and each `beat`;
- pick colours and icons from `tone`, `state`, `kind` and `role`;
- hide anything that is `null`;
- show the stream's own connection state.

The screens never compare a time with a deadline, never decide what a card waits for, never filter options by role
and never change state before the server sends it.

## 6. Where the draft and the design documents disagree

The design documents win for slice 1 in every row. The draft remains the target picture for slices 2 and 3.

| Draft | Design documents | Proposal |
|---|---|---|
| "Gate & merge" shows a gate run, "gate failed twice", "Merging · 1st in line" | Slice 1: gate `off`, merge by the owner | The lane shows `merge` cards with a `ready_to_merge` entry. A `gate_failed` kind arrives with slice 2 |
| "Needs you" for a gate failure with "Send back / See failing tests / Run gate again" | No such kind in slice 1 | Leave out of slice 1 sample data |
| "Housekeeping: disk 86% full" and CPU, RAM, disk gauges | Server collector is slice 2; an entry belongs to a card or a batch, never a server | `notices` and `metrics` are `null`; slice 2 adds server notices outside `needs_owner` |
| "likely done 15:40", "typical 25", "What similar cards tell us", "Next batch: suggested" | Forecasts and suggestions are slice 3 | Fields `null`; the rail shows the batch and its commands only |
| "Fix 2 of 5" | `max_fix_rounds` default 3 | Show `rounds.fix` of `rounds.maxFix` from policy |
| Drawer: "Nudge the agent", "Move to another server", "Stop and requeue" | No fact for any of them; reminders are automatic | Leave out of slice 1 (open point 2). The drawer offers links and "remove from batch" |
| "deployed 03:12" in Done today | Deploy windows are slice 2 | Done today shows merged and dropped cards only |
| Up next holds 6 ready cards outside the running batch | Engine: a card starts only inside a running batch | Up next shows queued, ready and held cards; `backlog` counts the rest |

## 7. Sample data rules for task 10

The running app serves SQLite snapshots. The scenario and stream fixtures under `test/fixtures/now/` exercise the same contract.

1. **Same types.** Snapshot files are typed as `NowSnapshot`, stream files as `StreamFixture` (below), from the
   module task 9 exports. A test checks every sample file against those types at build time.
2. **Named scenarios**, one snapshot each: `normal` (a day like the draft, within slice 1), `edges` (every state in
   the list below), `viewer`, `empty` (a fresh installation), and several `stream-…` fixtures.
   A scenario may use a second project to show states that cannot exist side by side in one batch.
3. **One fixed clock.** `serverTime` is a fixed value; every other time is relative to it. Times are UTC
   milliseconds. `dayStart` matches `timezone`.
4. **The database rules hold.** At most one open run per card; open runs have `deadlineAt`, closed runs `endedAt`
   not before `startedAt`; every open `work`, `review` or `fix` run holds exactly one slot and that slot lists it;
   no server has more busy slots than slots; a review never runs on the server of the card's latest `work` or `fix`
   run; a batch's `openRuns` is at most its `parallelLimit`; a card is in at most one unfinished batch.
5. **The engine rules hold.** Hold `owner` exactly when the card has an open entry; at most one open entry per kind
   per card; `rounds.fix` ≤ `rounds.maxFix` always, and a `fix_rounds_used` entry is open only when they are equal
   (`maxFix` already includes the rounds granted with `one_more`); each entry's options are exactly the
   ids of section 4.3 in that order; a batch is `done` only when no card in it is unfinished.
6. **Consistent cross-references.** Every id points to an object in the same snapshot, except
   `detail.dependencies[].cardId`, which may name a card that is not on the Now screen; `needIds`, `slots[].run`,
   `counts`, `LaneMeta.count`, `LiveStatus` and the `line` texts agree with the objects they describe. `lane`
   follows section 4.1.
7. **Slice 1 only.** Every field marked slice 2 or 3 is `null`; policy is gate `off`, merge `owner`; no `gate`
   stage, no gate run, no deploy.
8. **Public repository.** Invented names only: servers like `linux-1`, `vm-1`, `mac-1`; models "Model A" to
   "Model D"; invented projects and issue titles. No real people, host names, paths, e-mail addresses or keys.

A stream fixture replays one session of a screen against a scripted server:

```ts
interface StreamFixture {
  name: string;
  steps: StreamFixtureStep[];
}

type StreamFixtureStep =
  | { step: "snapshot"; snapshot: NowSnapshot }          // the answer to the screen's next snapshot request
  | { step: "expect_open"; boot: string; after: number; access: string }   // the stream request the screen must make
  | { step: "message"; message: StreamMessage }          // sent on the current stream
  | { step: "close"; cause: "network" | "server" }       // the transport ends
  | { step: "refuse"; status: 401 }                      // the next stream or snapshot request is refused
  | { step: "silence"; ms: number }                      // no message for this long
  | { step: "expect_state"; snapshot: NowSnapshot }      // the screen's state must equal this snapshot
  | { step: "expect_sign_in" };                          // the screen must show the sign-in page
```

The test drives the screen's stream logic (section 3.3) with these steps. A snapshot request with no `snapshot` step
waiting, or a stream request that differs from the next `expect_open`, fails the test. Every fixture ends with an
`expect_state` or `expect_sign_in`.

### 7.1 States the sample data must show

| Area | States |
|---|---|
| Lanes | Every lane with cards; `up_next` with a ready card, a queued card waiting on a dependency, an unbatched held card, a non-zero `backlog`; `done_today` with a merged card with no fix round, one with fix rounds, and a dropped card |
| Holds | Hold `owner` with its entry; hold `blocked` without an entry |
| "Needs you" | One entry of each of the 11 kinds, including `batch_stuck` with its `stuck` list and an option list with `needsNote` (`send_back`) |
| Runs | Each open state: `reserved`, `starting`, `running`, `unknown` (an unclear run before its deadline, tone `warn`, no entry yet); a run with a cancel pending; a nudged run; a failed run with `errorClass` `no_report`; a review with verdict `changes` and findings, one of them fixed; a review of an older commit; an attempt 2 |
| Waiting | Each `reason` of section 4.4 at least once, including `fix_server_busy` (a fix waits for its agent's busy server while another server has a free worker slot) |
| Runs, more | A fix card with `rounds.fix` above the policy limit after a `one_more` decision (`maxFix` raised, no open entry); a dependency on a card that is not on the board |
| Batches | In `edges`: draft (one empty, start disabled), running, paused, one done today and one stopped today, across two projects; a running batch at its `parallelLimit`; the header shows the first unfinished batch and "+ n more" with n = the other unfinished batches. In `normal`: one running batch and no "+ more" |
| Servers | All worker slots busy on one server; a server with a gate slot (idle); a disabled server; an unreachable server; a runtime `degraded` |
| Viewer | One scenario with role `viewer`: every option, command and card action shown with `enabled` false |
| Empty | No projects, cards, batches, entries or servers; no entries but cards; a lane with no cards; a card with no runs yet |
| Stream | A card moving lanes; a queued card with an open dependency removed from its batch (`card.drop`, `backlog` up); a new entry and its resolution; a lease ending; a runtime health change; a duplicate message; a gap that forces a reload; a `reload`; a new `boot`; a `day.put` that drops yesterday's done cards; a stream closed by a role change; a role change during a disconnect (reconnect gets `reload`, new snapshot with the new role); a sign-out (`refuse`, sign-in page); a disconnect during replay, then a reconnect from the last applied `seq`; a fresh boot with `after` 0 accepted; ten `activity.add` items past 20 |

## 8. Open points

1. **Gate failures.** Slice 2 adds a `gate_failed` kind with its options; this contract reserves the `gate` lane
   content and `on: "gate" | "merge"` for it.
2. **Manual card actions** in the draft (nudge, move to another server, stop and requeue) need engine facts. Proposal:
   leave them out of slice 1 and decide after the first real batch.
3. **Missing enumerations in the data model**: finding severity (proposed `blocker`, `major`, `minor`, `nit`),
   `host.state` (proposed `ok`, `unreachable`, `disabled`), card `size` and `risk` (proposed above). Task 3 should
   add them as `CHECK` constraints.
4. **Timezone for "today"** needs a setting (proposed `display_timezone`, default UTC).
5. **`batch_stuck`** has no options in the engine and no rule for how it resolves. Proposal: options `pause_batch`
   and `stop_batch`, and it resolves itself when the batch moves again.
6. **The "hold" options** resolve an entry, but engine rule E16 clears hold `owner` with the last open entry.
   Proposal: the option sets hold `blocked` with a reason; this answers the data model's open point on a third hold
   reason.
7. **Wait reasons.** The engine's `want` does not yet list its reason codes; task 4 should use the list in
   section 2.1 so the server only maps, never guesses.
8. **Up next and backlog** (section 6, last row) need the owner's confirmation.
9. **"Last output 40 s ago"** in the drawer needs the time of the last `active` observation. The engine already
   stores the id of the last observation it consumed. Recommendation: task 3 adds `run.last_active_at` next to it,
   written by `apply`; until then `lastActiveAt` is `null` and the drawer leaves the phrase out.
