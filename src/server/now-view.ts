import { cardLinkHref } from "../card-link.ts";
import { all, isOpenRunState, listActivity, type CardSize, type Db, type EventRow, type OutboxRow, type RunRow } from "../db/index.ts";
import { triageAdvice } from "../db/gate.ts";
import { assign, NEED_OPTIONS, want, type NeedInfo, type Policy, type WaitReason } from "../engine/index.ts";
import { allowedFixRounds, canReleaseHold, decisionHeadAvailable, decisionPullRequest, mergeTrainBlocker, publicationReviewHead } from "../engine/want.ts";
import { ACTIVITY_LIMIT } from "../now/apply.ts";
import type { LiveStatus, NowSnapshot, ReviewPublicationStatus, RunView } from "../now/contract.ts";
import { assembleNeutral, type WCard, type WRun } from "../now/projection.ts";
import type { readBoardRows } from "./board-rows.ts";
import { CONNECTIONS, lastReachability, projectPolicy } from "./settings-data.ts";

export interface PublishedState {
  timezone: string;
  dayStart: number;
  runtimes: LiveStatus["runtimes"];
}

/** The local calendar date changes at midnight even when a day is 23 or 25 hours long. */
export function dayStartAt(at: number, timezone: string): number {
  if (timezone === "UTC") return Math.floor(at / 86_400_000) * 86_400_000;
  const date = new Intl.DateTimeFormat("en", { timeZone: timezone, year: "numeric", month: "numeric", day: "numeric" });
  const today = date.format(at);
  let earlier = at - 48 * 3_600_000;
  let later = at;
  while (later - earlier > 1) {
    const middle = Math.floor((earlier + later) / 2);
    if (date.format(middle) === today) later = middle;
    else earlier = middle;
  }
  return later;
}

const SIZES: Record<CardSize, NonNullable<WCard["size"]>> = { xs: "S", s: "S", m: "M", l: "L", xl: "L" };

const EVENT_TEXT = new Map([
  ["card.created", "Added to Up next."], ["card.stage", "Moved to another stage."], ["card.hold", "Hold changed."], ["card.hold_released", "Hold released."],
  ["need.opened", "Needs a decision."], ["need.resolved", "Decision recorded."], ["need.acknowledged", "Issue access warning acknowledged."],
  ["TaskChanged", "Issue updated."], ["PullRequestObserved", "Pull request updated."],
  ["batch.start", "Batch started."], ["batch.pause", "Batch paused."], ["batch.resume", "Batch resumed."],
  ["batch.stop", "Batch stopped."], ["batch.add", "Card added to batch."], ["batch.remove", "Card removed from batch."],
  ["host.changed", "Server availability changed."],
]);

const STAGE_TEXT = new Map([
  ["working", "Work began."], ["review", "Moved to review."], ["fix", "Moved to a fix round."],
  ["gate", "Moved to the gate."], ["merge", "Ready for merge."], ["done", "Merged."], ["dropped", "Dropped."],
]);

function recentActivity(db: Db, rows: ReturnType<typeof readBoardRows>) {
  const cards = new Map(rows.cards.map((c) => [c.id, `#${c.source_key}`]));
  const batches = new Map(rows.batches.map((b) => [b.id, b.name]));
  const hosts = new Map(rows.hosts.map((h) => [h.id, h.name]));

  function describe(event: EventRow): string {
    const data = event.data === null ? null : JSON.parse(event.data) as Partial<{ to: string; batch_id: number; host_id: number }> | null;
    const subject = event.card_id !== null ? cards.get(event.card_id)
      : event.kind.startsWith("batch.") ? batches.get(data?.batch_id ?? 0)
        : event.kind.startsWith("host.") ? hosts.get(data?.host_id ?? 0) : undefined;
    const step = event.kind === "card.stage" ? STAGE_TEXT.get(data?.to ?? "") : undefined;
    const text = step ?? EVENT_TEXT.get(event.kind) ?? "Activity recorded.";
    return subject === undefined ? text : `${subject} · ${text}`;
  }

  return listActivity(db, ACTIVITY_LIMIT).map((event) => ({
    id: event.id, at: event.at, cardId: event.card_id, text: describe(event),
  }));
}

function runFact(run: RunRow, slot: number | null, findings: WRun["findings"],
  reviewPublications?: ReviewPublicationStatus[], link?: AgentLink): WRun {
  const result = run.result !== null && run.kind === "review" ? JSON.parse(run.result) as Partial<{
    verdict: RunView["verdict"];
    reviewed_sha: string;
  }> | null : null;
  return {
    id: run.id, kind: run.kind, attempt: run.attempt, state: run.state,
    server: run.host_id, slot, runtime: run.runtime ?? "Unknown", model: run.model ?? "Unknown", effort: run.effort ?? "Unknown",
    startedAt: run.started_at, endedAt: run.ended_at, deadlineAt: run.deadline_at,
    nudges: run.nudges, cancelRequestedAt: run.cancel_requested_at, errorClass: run.error_class,
    verdict: result?.verdict === "approve" || result?.verdict === "changes" ? result.verdict : null,
    reviewedSha: typeof result?.reviewed_sha === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(result.reviewed_sha)
      ? result.reviewed_sha : null,
    reviewPublications, triage: triageAdvice(run),
    agentUrl: link && run.runtime !== null && run.external_ref !== null ? cardLinkHref(link(run.runtime, run.external_ref)) : null,
    tokensIn: run.tokens_in, tokensOut: run.tokens_out, cost: run.cost, findings,
  };
}

function publicationStatus(row: Pick<OutboxRow, "state" | "last_error">, kind: ReviewPublicationStatus["kind"]): string {
  switch (row.state) {
    case "sent": return "Published on GitHub.";
    case "cancelled": return row.last_error === "reviewer_is_author"
      ? "Skipped because GitHub does not allow an account to approve its own pull request."
      : "Skipped because this pull request or commit is no longer approved here.";
    case "sending": return "Publishing to GitHub.";
  }
  switch (row.last_error) {
    case "review_publication_disabled": return "Waiting for an administrator to enable GitHub review publishing.";
    case "github_connection_missing": return "Add the GitHub connection token in Settings to publish the summary.";
    case "github_reviewer_missing": return "Configure the GitHub reviewer token in Settings for an account other than the pull request author.";
    case "reviewer_identity_unverified": return "GitHub could not verify the reviewer identity. Check the GitHub reviewer connection and pull request author.";
    case "github_rate_limited": return "GitHub rate-limited publication. The app will try again.";
    case "pull_request_closed": return "Approval will be checked again if this pull request reopens.";
    case "review_preflight_failed": return row.state === "failed"
      ? "The GitHub checks failed repeatedly. Check the connection before publishing."
      : "The GitHub checks failed. The app will try again.";
    case "lookup_unclear": return row.state === "unknown" ? "Checking GitHub for the earlier submission."
      : `Delivery could not be confirmed. Check the pull request's ${kind === "summary" ? "conversation" : "reviews"} on GitHub before publishing again.`;
  }
  if (row.last_error?.startsWith("github_http_")) {
    const status = row.last_error.slice("github_http_".length);
    const access = kind === "summary" ? "GitHub connection permissions" : "reviewer permissions and repository review policy";
    const message = row.state === "unknown" ? "GitHub blocked confirmation" : "GitHub refused publication";
    return `${message} (HTTP ${status}). Check the pull request and the ${access}.`;
  }
  if (row.state === "unknown") return "Checking GitHub for the earlier submission.";
  return row.state === "failed" ? "Publication failed. Check the pull request on GitHub." : "Waiting to publish.";
}

function readReviewPublications(db: Db): Map<number, ReviewPublicationStatus[]> {
  const rows = all<Pick<OutboxRow, "state" | "last_error"> & { run_id: number; kind: "review_summary" | "review_approval" }>(db,
    `SELECT run_id, kind, state, last_error FROM outbox
     WHERE kind IN ('review_summary', 'review_approval') AND run_id IS NOT NULL ORDER BY id`);
  const byRun = new Map<number, ReviewPublicationStatus[]>();
  for (const row of rows) {
    const kind = row.kind === "review_summary" ? "summary" : "approval";
    const statuses = byRun.get(row.run_id) ?? [];
    statuses.push({ kind, text: publicationStatus(row, kind) });
    byRun.set(row.run_id, statuses);
  }
  return byRun;
}

function runtimeHealth(db: Db, published: LiveStatus["runtimes"]): LiveStatus["runtimes"] {
  const lastCheck = lastReachability(db, "connection", CONNECTIONS[1].id);
  if (!lastCheck) return published;
  const name = "T3 Code";
  const runtimes = new Map(published.map((runtime) => [runtime.name, runtime]));
  const previous = runtimes.get(name);
  if (!previous || previous.checkedAt <= lastCheck.checkedAt) {
    runtimes.set(name, { name, checkedAt: lastCheck.checkedAt, state: lastCheck.available ? "connected" : "down" });
  }
  return [...runtimes.values()];
}

/** The runtime may later supply a public thread link for its opaque reference. */
export type AgentLink = (runtime: string, externalRef: string) => string | null;

export function readNow(db: Db, rows: ReturnType<typeof readBoardRows>, state: PublishedState, link?: AgentLink,
  policyFor: (projectId?: number) => Policy = (projectId) => projectPolicy(db, rows.policy, projectId)): NowSnapshot {
  const reviewPublications = readReviewPublications(db);
  const views = new Map(rows.cards.map((card) => [card.id, rows.view(card.id)]));
  const cardsById = new Map(rows.cards.map((card) => [card.id, card]));
  const policy = policyFor();
  const perProject = new Map(rows.projects.map((p) => [p.id, policyFor(p.id)]));
  const wants = rows.cards.map((card) => want(views.get(card.id)!, perProject.get(card.project_id)!));
  const schedule = assign(wants, rows.schedulerSlots, rows.schedulerBatches,
    (cardId) => perProject.get(cardsById.get(cardId)!.project_id)!);
  const schedulerWaits = new Map(schedule.waits.map((w) => [w.card_id, w.reason]));
  const wantsByCard = new Map(wants.map((request) => [request.card_id, request]));
  const currentTriage = new Map(all<{ card_id: number; run_id: number }>(db, `
    SELECT g.card_id, t.run_id FROM gate_triage t JOIN gate_attempt g ON g.id = t.gate_attempt_id
    WHERE g.invalidated_at IS NULL AND t.run_id IS NOT NULL`).map(({ card_id, run_id }) => [card_id, run_id]));
  const needIsOpen = (n: NeedInfo) => n.resolved_at === null && n.acknowledged_at == null && Object.hasOwn(NEED_OPTIONS, n.kind);

  return assembleNeutral({
    boot: "", seq: 0, now: 0, ...state, runtimes: runtimeHealth(db, state.runtimes),
    policy: {
      gate: policy.gate, merge: policy.merge, maxFixRounds: policy.max_fix_rounds,
      maxAttempts: { ...policy.max_attempts, gate: 1, merge: 1, triage: 1 },
    },
    projects: rows.projects.map((row) => ({ id: row.id, name: row.name, repo: row.repo, url: `https://github.com/${row.repo}` })),
    batches: rows.batches.map((b) => ({
      id: b.id, projectId: b.project_id, name: b.name, state: b.state, parallelLimit: b.parallel_limit,
      startedAt: b.started_at, finishedAt: b.finished_at,
      members: (rows.membersByBatch.get(b.id) ?? []).map((m) => ({ cardId: m.card_id, state: m.state })),
    })),
    cards: rows.cards.map((card) => {
      const view = views.get(card.id)!;
      const cardPolicy = perProject.get(card.project_id)!;
      const membership = view.membership;
      const intervals = rows.intervals.get(card.id) ?? [];
      const current = intervals.find((interval) => interval.left_at === null);
      const request = wantsByCard.get(card.id)!;
      const reason: WaitReason = request.blocked ?? schedulerWaits.get(card.id) ?? "no_free_slot";
      const runs = rows.runsByCard.get(card.id) ?? [];
      const blockerId = reason === "merge_train" ? mergeTrainBlocker(view) : undefined;
      const blocker = blockerId === undefined ? undefined : cardsById.get(blockerId);
      const blockerRun = blocker && rows.runsByCard.get(blocker.id)?.find((run) => run.kind !== "triage" && isOpenRunState(run.state));
      const waitDeadlineAt = runs.find((run) => run.kind !== "triage" && isOpenRunState(run.state))?.deadline_at ??
        card.publication_deadline_at ?? rows.deadlines.get(card.id) ?? (blocker &&
        (rows.deadlines.get(blocker.id) ?? blockerRun?.deadline_at ?? blocker.publication_deadline_at ?? undefined));
      return {
        id: card.id, projectId: card.project_id, number: card.source_key, title: card.title, url: card.url,
        size: card.size === null ? null : SIZES[card.size], risk: card.risk, externalUrl: card.external_url,
        stage: card.stage, hold: card.hold, holdReason: card.hold_reason, stageSince: card.stage_since,
        mergeOwner: view.core_merge || card.stage === "gate" ? "core" : "owner",
        awaitingMergeAck: rows.pendingMergeAcks.has(card.id),
        reason, since: current?.entered_at ?? card.stage_since, waitingOn: current?.waiting_on,
        intervals: intervals.map((i) => ({ stage: i.stage, waitingOn: i.waiting_on, enteredAt: i.entered_at, leftAt: i.left_at, typicalMs: null })),
        past: [], waitDeadlineAt,
        waitText: blocker ? `Waiting for #${blocker.source_key} at the front of the merge train.`
          : reason === "no_free_slot" && !schedulerWaits.has(card.id) ? "Waiting for scheduling." : null,
        line: null, happening: null, nextText: view.core_merge && card.stage === "merge"
          ? "GitHub confirms the merge of the gated commit before the next card can merge." : null, next: null,
        batch: membership && { id: membership.batch_id, position: membership.position, state: membership.state },
        runs: runs.map((r) => runFact(r, isOpenRunState(r.state) ? rows.leaseByRun.get(r.id)?.host_slot_id ?? null : null,
          (rows.findings.get(r.id) ?? []).map((f) => ({
            id: f.id, severity: f.severity, title: f.title, location: f.location, fixedByRunId: f.fixed_by_run_id,
          })), reviewPublications.get(r.id), link)),
        pr: card.pr_number === null ? null : { number: card.pr_number, headSha: card.head_sha ?? "" },
        closedAt: card.closed_at,
        deps: view.dependencies.filter((d) => !d.waived || (d.stage === "done" && !d.awaiting_merge_ack)).map((d) => d.card_id),
        maxFixRounds: cardPolicy.max_fix_rounds,
        grantedFix: allowedFixRounds(view, cardPolicy) - cardPolicy.max_fix_rounds,
        canReleaseHold: canReleaseHold(view.card!, view.needs.some((need) => need.resolved_at === null)),
        // Offset signed SQLite order keys so the browser's plain string comparison preserves numeric order.
        orderKey: (BigInt(card.order_key) - BigInt(Number.MIN_SAFE_INTEGER)).toString().padStart(17, "0"),
      } satisfies WCard;
    }),
    needs: rows.needs.filter(needIsOpen).map((n) => {
      const startReported = n.kind === "start_unclear" && n.card_id !== null && views.get(n.card_id)?.runs.some((run) =>
        run.start_report_received && (n.run_id == null || n.run_id === run.id));
      const view = n.card_id === null ? undefined : views.get(n.card_id);
      const publication = n.kind === "pr_not_observed" || n.kind === "fix_not_published";
      const observed = publication && view ? publicationReviewHead(view) : null;
      const candidate = observed && !rows.cards.some((card) => card.id !== n.card_id &&
        card.project_id === view?.card?.project_id && card.pr_number === observed.number) ? observed : null;
      const options = n.options.filter((option) =>
        !(startReported && option === "confirm_missing") &&
        (option !== "review_current_head" || candidate !== null) &&
        (view === undefined || decisionHeadAvailable(view, n.kind, option)));
      if (n.kind === "ready_to_merge" && options.length === 0 && view?.card?.pr_number != null) {
        options.push("view_pull_request");
      }
      const triageRunId = n.kind === "gate_failed" ? currentTriage.get(n.card_id!) : undefined;
      const triageRun = triageRunId === undefined ? undefined : rows.runsByCard.get(n.card_id!)?.find((r) => r.id === triageRunId);
      const pullRequest = view && n.options.map((option) => decisionPullRequest(view, n.kind, option)).find((target) => target !== undefined);
      return {
        id: n.id, kind: n.kind, cardId: n.card_id, batchId: n.batch_id, openedAt: n.opened_at,
        summary: startReported ? "A report confirms this run started. Its worker may still be running."
          : n.reason,
        pullRequest,
        triage: triageRun && triageAdvice(triageRun),
        options,
        optionLabels: n.kind === "run_overdue" ? { wait_longer: "Wait longer" } : undefined,
      };
    }),
    servers: rows.hosts.map((host) => ({
      id: host.id, name: host.name, enabled: Boolean(host.enabled),
      state: !host.enabled ? "disabled" : host.state === "online" ? "ok" : "unreachable",
      slots: rows.slots.filter((slot) => slot.host_id === host.id)
        .map((slot) => ({ id: slot.id, role: slot.role, slotNo: slot.slot_no })),
    })),
    activity: recentActivity(db, rows),
  });
}
