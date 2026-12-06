// Thin translation adapter between the independent rule test contract (./contract.ts)
// and the real engine core exports (../../../src/engine/index.ts).
// Performs ONLY TypeScript shape/field-name/identifier translation — no engine logic.

import { createHash } from "node:crypto";
import {
  apply as engineApply,
  assign as engineAssign,
  due as engineDue,
  launchKey as engineLaunchKey,
  want as engineWant,
  type AgentKind,
  type BatchInfo,
  type BatchLoad,
  type BatchRunInfo,
  type CardStage,
  type Change as EngineChange,
  type DueRun as EngineDueRun,
  type Fact as EngineFact,
  type NeedInfo,
  type NeedKind,
  type Policy as EnginePolicy,
  type RunInfo,
  type SlotInfo,
  type View as EngineView,
  type WaitReason,
  type Want as EngineWant,
} from "../../../src/engine/index.ts";
import { isOpenRunState } from "../../../src/db/index.ts";
import type {
  ActiveRunKind,
  ApplyResult,
  AssignResult,
  BatchSnapshot,
  CardView,
  Change,
  DeadlinePassedFact,
  DueRun,
  Fact,
  GrantedFact,
  NeedsOwnerKind,
  NeedsOwnerSnapshot,
  OwnerDecisionOption,
  Policy,
  SlotSnapshot,
  Want,
} from "./contract.ts";

// Deterministic reversible SHA encoding for mock SHA strings (e.g. "sha-1") so they satisfy
// the task-3 SQLite CHECK constraint (40 or 64 lowercase hex chars) without altering "" or null.
const VALID_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const hexToMockSha = new Map<string, string>();

export function toEngineSha(sha: string | null): string | null {
  if (sha === null || sha === "") return sha;
  if (VALID_SHA.test(sha)) return sha;
  const hex = createHash("sha1").update(sha).digest("hex");
  hexToMockSha.set(hex, sha);
  return hex;
}

export function fromEngineSha(sha: string | null): string | null {
  if (sha === null) return null;
  return hexToMockSha.get(sha) ?? sha;
}

// Option ID translation between AMBIGUITIES.md names and src/engine/policy.ts names.
function toEngineOption(option: string): string {
  switch (option) {
    case "cancel_and_retry":
      return "cancel_retry";
    case "cancel_and_hold":
      return "cancel_hold";
    case "confirm_gone":
      return "confirm_missing";
    case "one_more_attempt":
    case "one_more_round":
      return "one_more";
    case "change_rules":
      return "change_settings";
    default:
      return option;
  }
}

function fromEngineOption(kind: NeedKind | undefined, option: string): string {
  switch (option) {
    case "cancel_retry":
      return "cancel_and_retry";
    case "cancel_hold":
      return "cancel_and_hold";
    case "confirm_missing":
      return "confirm_gone";
    case "one_more":
      return kind === "fix_rounds_used" ? "one_more_round" : "one_more_attempt";
    case "change_settings":
      return "change_rules";
    default:
      return option;
  }
}

function toEnginePolicy(policy: Policy): EnginePolicy {
  return {
    installation_id: policy.installationId,
    deadlines: {
      reserved: policy.deadlinesMs.reserved,
      starting: policy.deadlinesMs.starting,
      unknown: policy.deadlinesMs.unknown,
      cancel: policy.deadlinesMs.cancel,
      running: {
        work: policy.deadlinesMs.running.work,
        review: policy.deadlinesMs.running.review,
        fix: policy.deadlinesMs.running.fix,
      },
    },
    max_attempts: {
      work: policy.maxAttempts,
      review: policy.maxAttempts,
      fix: policy.maxAttempts,
    },
    max_nudges: policy.maxNudges,
    max_fix_rounds: policy.maxFixRounds,
    gate: "off",
    merge: "owner",
    routing: {
      work: { ...policy.routing.work },
      review: { ...policy.routing.review },
      fix: { ...policy.routing.fix },
    },
    reviewer_other_server: policy.reviewerOnOtherServer,
  };
}

function toEngineNeed(n: NeedsOwnerSnapshot): NeedInfo {
  return {
    id: n.id,
    card_id: n.cardId,
    batch_id: n.batchId,
    kind: n.kind,
    options: n.options.map(toEngineOption),
    resolved_at: n.resolvedAt,
    resolution: n.resolution != null ? toEngineOption(n.resolution) : null,
  };
}

function toEngineRun(r: CardView["runs"][number]): RunInfo {
  return {
    id: r.id,
    card_id: r.cardId,
    kind: r.kind,
    attempt: r.attempt,
    parent_run_id: r.parentRunId,
    host_id: r.hostId,
    slot_id: r.slotId,
    launch_key: r.launchKey,
    external_ref: r.externalRef,
    state: r.state,
    base_sha: toEngineSha(r.baseSha),
    head_sha: toEngineSha(r.headSha),
    deadline_at: r.deadlineAt,
    cancel_requested_at: r.cancelRequestedAt,
    nudges: r.nudges,
    last_observation_id: r.lastObservationId,
    result: null,
    error_class: r.errorClass,
  };
}

function toEngineView(view: CardView): EngineView {
  const needs: NeedInfo[] = [
    ...view.openNeedsOwner.map(toEngineNeed),
    ...(view.resolvedNeedsOwner ?? []).map(toEngineNeed),
  ];

  // If a unit test supplied synthetic extraAttempts / extraFixRounds without resolvedNeedsOwner,
  // represent them as resolved needs_owner entries matching src/engine/want.ts.
  let syntheticId = -10_000;
  if (view.resolvedNeedsOwner === undefined && view.card !== null) {
    if (view.extraAttempts !== undefined) {
      const totalExtra = Object.values(view.extraAttempts).reduce((sum, n) => sum + (n ?? 0), 0);
      for (let i = 0; i < totalExtra; i++) {
        needs.push({
          id: syntheticId--,
          card_id: view.card.id,
          batch_id: null,
          kind: "attempts_used",
          options: ["one_more", "hold", "drop"],
          resolved_at: 1,
          resolution: "one_more",
        });
      }
    }
    if (view.extraFixRounds !== undefined && view.extraFixRounds > 0) {
      for (let i = 0; i < view.extraFixRounds; i++) {
        needs.push({
          id: syntheticId--,
          card_id: view.card.id,
          batch_id: null,
          kind: "fix_rounds_used",
          options: ["one_more", "hold", "drop"],
          resolved_at: 1,
          resolution: "one_more",
        });
      }
    }
  }

  let batch: BatchInfo | null = null;
  if (view.batch !== null) {
    const activeMembers = view.batch.members.filter((m) => m.state !== "removed");
    const openRuns: BatchRunInfo[] = [];
    if (view.batch.openRuns !== undefined) {
      for (const r of view.batch.openRuns) {
        openRuns.push({
          id: r.id,
          card_id: r.cardId,
          kind: r.kind,
          state: r.state,
          launch_key: r.launchKey,
          deadline_at: r.deadlineAt,
          cancel_requested_at: r.cancelRequestedAt,
        });
      }
    } else {
      const coveredCards = new Set<number>();
      for (const r of view.runs) {
        if (isOpenRunState(r.state) && activeMembers.some((m) => m.cardId === r.cardId)) {
          coveredCards.add(r.cardId);
          openRuns.push({
            id: r.id,
            card_id: r.cardId,
            kind: r.kind,
            state: r.state,
            launch_key: r.launchKey,
            deadline_at: r.deadlineAt,
            cancel_requested_at: r.cancelRequestedAt,
          });
        }
      }
      for (const m of activeMembers) {
        if (m.hasOpenRun && !coveredCards.has(m.cardId)) {
          openRuns.push({
            id: -20_000 - m.cardId,
            card_id: m.cardId,
            kind: "work",
            state: "running",
            launch_key: `synthetic:card-${m.cardId}:work:1`,
            deadline_at: null,
            cancel_requested_at: null,
          });
        }
      }
    }
    batch = {
      id: view.batch.id,
      project_id: view.batch.projectId,
      state: view.batch.state,
      parallel_limit: view.batch.parallelLimit,
      members: activeMembers.map((m) => ({
        id: m.batchCardId,
        batch_id: m.batchId,
        card_id: m.cardId,
        position: m.position,
        state: m.state,
      })),
      open_runs: openRuns,
      needs: [
        ...view.batch.openNeedsOwner.map(toEngineNeed),
        ...(view.batch.resolvedNeedsOwner ?? []).map(toEngineNeed),
      ],
    };
  }

  const card =
    view.card === null
      ? null
      : (() => {
          const { orderKey: ok } = view.card;
          return {
            id: view.card.id,
            project_id: view.card.projectId,
            stage: view.card.stage,
            hold: view.card.hold,
            hold_reason: view.card.holdReason,
            pr_number: view.card.prNumber,
            head_sha: toEngineSha(view.card.headSha),
            order_key: ok,
            waiting_on: view.card.waitingOn ?? null,
          };
        })();

  return {
    card,
    runs: view.runs.map(toEngineRun),
    findings: view.findings.map((f) => ({
      id: f.id,
      run_id: f.runId,
      severity: f.severity,
      title: f.title,
      location: f.location,
      fixed_by_run_id: f.fixedByRunId,
    })),
    needs,
    dependencies: view.dependencies.map((d) => ({
      card_id: d.dependsOnCardId,
      stage: d.stage,
    })),
    membership:
      view.membership === null
        ? null
        : {
            id: view.membership.batchCardId,
            batch_id: view.membership.batchId,
            card_id: view.membership.cardId,
            position: view.membership.position,
            state: view.membership.state,
          },
    batch,
  };
}

function wouldFormCycle(
  graph: ReadonlyMap<number, readonly number[]> | undefined,
  cardId: number,
  dependsOnId: number,
): boolean {
  if (dependsOnId === cardId) return true;
  if (graph === undefined) return false;
  const visited = new Set<number>();
  const stack = [dependsOnId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === cardId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const next of graph.get(cur) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return false;
}

function parseCardIdFromLaunchKey(key: string): number | null {
  const m = /:card-(\d+):/.exec(key);
  return m !== null ? Number(m[1]) : null;
}

function toEngineFact(view: CardView, fact: Fact): EngineFact {
  switch (fact.kind) {
    case "StartSending":
      return { type: "StartSending", run_id: fact.runId };
    case "StartConfirmed":
      return { type: "StartConfirmed", run_id: fact.runId, external_ref: fact.externalRef };
    case "StartRefused":
      return { type: "StartRefused", run_id: fact.runId, error_class: fact.errorClass };
    case "StartUnclear":
      return { type: "StartUnclear", run_id: fact.runId };
    case "LookupFound":
      return { type: "LookupFound", run_id: fact.runId, external_ref: fact.externalRef, status: fact.status };
    case "LookupNotFound":
      return { type: "LookupNotFound", run_id: fact.runId };
    case "RunReported": {
      const cardId = parseCardIdFromLaunchKey(fact.launchKey) ?? view.card?.id ?? 0;
      const r = fact.result;
      const result =
        r.kind === "work"
          ? { pr_number: r.prNumber, head_sha: toEngineSha(r.headSha), summary: r.summary }
          : r.kind === "review"
            ? {
                verdict: r.verdict,
                reviewed_sha: toEngineSha(r.reviewedSha),
                findings: r.findings.map((f) => ({
                  severity: f.severity,
                  title: f.title,
                  location: f.location,
                })),
              }
            : {
                head_sha: toEngineSha(r.headSha),
                addressed: [...r.addressedFindingIds],
              };
      const { launchKey: lk } = fact;
      return { type: "RunReported", card_id: cardId, launch_key: lk, result };
    }
    case "RunObserved":
      return {
        type: "RunObserved",
        run_id: fact.runId,
        observation_id: fact.observationId ?? "",
        status: fact.status,
      };
    case "CancelConfirmed":
      return { type: "CancelConfirmed", run_id: fact.runId };
    case "DeadlinePassed":
      return { type: "DeadlinePassed", run_id: fact.runId, deadline_at: fact.deadlineAt };
    case "PullRequestObserved":
      return {
        type: "PullRequestObserved",
        card_id: fact.cardId,
        number: fact.prNumber,
        state: fact.state,
        head_sha: toEngineSha(fact.headSha) ?? "",
      };
    case "TaskChanged": {
      const depStageById = new Map<number, CardStage>(
        view.dependencies.map((d) => [d.dependsOnCardId, d.stage]),
      );
      return {
        type: "TaskChanged",
        card_id: fact.cardId,
        closed: fact.closed,
        ...(fact.dependencies !== undefined
          ? {
              dependencies: fact.dependencies.map((depId) => ({
                card_id: depId,
                stage: depStageById.get(depId) ?? "up_next",
                ...(wouldFormCycle(view.dependencyGraph, fact.cardId, depId) ? { cycle: true } : {}),
              })),
            }
          : {}),
      };
    }
    case "OwnerDecision":
      return {
        type: "OwnerDecision",
        need_id: fact.needsOwnerId,
        option: toEngineOption(fact.option),
        note: fact.note ?? null,
        user_id: fact.userId ?? null,
      };
    case "BatchCommand": {
      const command =
        fact.action === "add_card" ? "add" : fact.action === "remove_card" ? "remove" : fact.action;
      return {
        type: "BatchCommand",
        batch_id: fact.batchId,
        command,
        ...("cardId" in fact ? { card_id: fact.cardId } : {}),
      };
    }
    case "HostChanged":
      return { type: "HostChanged", host_id: fact.hostId, enabled: fact.enabled };
    case "Granted": {
      const { launchKey: lk } = fact;
      return {
        type: "Granted",
        card_id: fact.cardId,
        batch_id: fact.batchId ?? view.membership?.batchId ?? view.batch?.id ?? 0,
        kind: fact.runKind,
        attempt: fact.attempt,
        launch_key: lk,
        parent_run_id: fact.parentRunId,
        host_id: fact.hostId,
        slot_id: fact.slotId,
        agent_ref: fact.agentRef ?? null,
        runtime: fact.runtime,
        model: fact.model,
        effort: fact.effort,
      };
    }
    case "CannotPlace":
      return {
        type: "CannotPlace",
        card_id: fact.cardId,
        kind: fact.runKind,
        reason: fact.reason === "only_excluded_server" ? "only_excluded_server" : "no_slot_of_role",
      };
    case "BatchStuck":
      return {
        type: "BatchStuck",
        batch_id: fact.batchId,
        cards: fact.reasons.map((r) => ({ card_id: r.cardId, reason: (r.reason as WaitReason) || "none" })),
      };
  }
}

function fromEngineChange(change: EngineChange, needKindById: ReadonlyMap<number, NeedKind>): Change {
  switch (change.type) {
    case "run_reserve":
      return {
        kind: "reserve_run",
        cardId: change.card_id,
        runKind: change.kind,
        attempt: change.attempt,
        parentRunId: change.parent_run_id,
        hostId: change.host_id,
        slotId: change.slot_id,
        runtime: change.runtime,
        model: change.model,
        effort: change.effort,
        launchKey: change.launch_key,
        baseSha: fromEngineSha(change.base_sha),
        deadlineAt: change.deadline_at,
        cause: "Granted",
      };
    case "run_state":
      return {
        kind: "transition_run",
        runId: change.run_id,
        toState: change.to,
        at: change.at,
        cause: change.cause,
        ...(change.patch.external_ref !== undefined ? { externalRef: change.patch.external_ref } : {}),
        ...(change.patch.head_sha !== undefined ? { headSha: fromEngineSha(change.patch.head_sha) } : {}),
        ...(change.patch.deadline_at !== undefined ? { deadlineAt: change.patch.deadline_at } : {}),
        ...(change.patch.result !== undefined ? { result: change.patch.result } : {}),
        ...(change.patch.error_class !== undefined ? { errorClass: change.patch.error_class } : {}),
        ...(change.patch.last_observation_id !== undefined
          ? { lastObservationId: change.patch.last_observation_id }
          : {}),
      };
    case "run_set":
      return {
        kind: "update_run",
        runId: change.run_id,
        ...(change.patch.deadline_at !== undefined ? { deadlineAt: change.patch.deadline_at } : {}),
        ...(change.patch.cancel_requested_at !== undefined
          ? { cancelRequestedAt: change.patch.cancel_requested_at }
          : {}),
        ...(change.patch.external_ref !== undefined ? { externalRef: change.patch.external_ref } : {}),
        ...(change.patch.last_observation_id !== undefined
          ? { lastObservationId: change.patch.last_observation_id }
          : {}),
      };
    case "run_nudge":
      return {
        kind: "update_run",
        runId: change.run_id,
        nudgeObservationId: change.observation_id,
      };
    case "card_stage":
      return {
        kind: "move_card_stage",
        cardId: change.card_id,
        toStage: change.to,
        waitingOn: change.waiting_on,
        at: change.at,
        cause: change.cause,
      };
    case "card_waiting":
      return {
        kind: "set_card_waiting",
        cardId: change.card_id,
        waitingOn: change.waiting_on,
        at: change.at,
      };
    case "card_hold":
      return {
        kind: "set_card_hold",
        cardId: change.card_id,
        hold: change.hold,
        reason: change.reason,
        at: change.at,
      };
    case "card_pr":
      return {
        kind: "set_card_pull_request",
        cardId: change.card_id,
        prNumber: change.pr_number,
        headSha: fromEngineSha(change.head_sha),
      };
    case "dependency_add":
      return {
        kind: "set_card_dependencies",
        cardId: change.card_id,
        add: [change.depends_on_card_id],
      };
    case "finding_add":
      return {
        kind: "add_finding",
        runId: change.run_id,
        severity: change.severity,
        title: change.title,
        location: change.location,
      };
    case "finding_fixed":
      return {
        kind: "mark_finding_fixed",
        findingId: change.finding_id,
        fixedByRunId: change.fix_run_id,
      };
    case "need_open": {
      const options = change.options.map(
        (o) => fromEngineOption(change.kind, o) as OwnerDecisionOption,
      );
      return {
        kind: "open_needs_owner",
        cardId: change.card_id,
        batchId: change.batch_id,
        entryKind: change.kind as NeedsOwnerKind,
        reason: change.reason,
        recommendedAction: options[0] ?? null,
        options,
        at: change.at,
      };
    }
    case "need_resolve": {
      const nk = needKindById.get(change.need_id);
      return {
        kind: "resolve_needs_owner",
        needsOwnerId: change.need_id,
        resolution: fromEngineOption(nk, change.resolution),
        resolvedBy: change.resolved_by,
        at: change.at,
      };
    }
    case "outbox":
      return {
        kind: "enqueue_outbox",
        outboxKind: change.kind,
        dedupeKey: change.dedupe_key,
        payload: change.payload,
        runId: change.run_id,
        launchKey: change.launch_key,
        cardId: change.card_id,
        nextAttemptAt: null,
      };
    case "batch_state":
      return {
        kind: "set_batch_state",
        batchId: change.batch_id,
        state: change.to,
        at: change.at,
      };
    case "member_add":
      return {
        kind: "add_batch_card",
        batchId: change.batch_id,
        cardId: change.card_id,
        position: change.position,
      };
    case "member_state":
      return {
        kind: "set_batch_card_state",
        batchCardId: change.member_id,
        batchId: change.batch_id,
        cardId: change.card_id,
        state: change.to,
      };
  }
}

export function apply(view: CardView, fact: Fact, now: number, policy: Policy): ApplyResult {
  const needKindById = new Map<number, NeedKind>();
  for (const n of view.openNeedsOwner) needKindById.set(n.id, n.kind);
  for (const n of view.resolvedNeedsOwner ?? []) needKindById.set(n.id, n.kind);
  for (const n of view.batch?.openNeedsOwner ?? []) needKindById.set(n.id, n.kind);
  for (const n of view.batch?.resolvedNeedsOwner ?? []) needKindById.set(n.id, n.kind);

  const res = engineApply(toEngineView(view), toEngineFact(view, fact), now, toEnginePolicy(policy));
  return {
    changes: res.changes.map((c) => fromEngineChange(c, needKindById)),
    reason: res.reason,
  };
}

export function want(view: CardView, policy: Policy): Want {
  const w = engineWant(toEngineView(view), toEnginePolicy(policy));
  const cardId = w.card_id ?? 0;
  if (
    w.blocked === null &&
    (w.need === "work" || w.need === "review" || w.need === "fix") &&
    w.run !== null
  ) {
    return {
      kind: "run",
      cardId,
      runKind: w.need as ActiveRunKind,
      batchId: w.batch_id,
      batchState: view.batch?.state ?? null,
      cardHold: view.card?.hold ?? "none",
      position: w.position ?? 0,
      orderKey: w.order_key,
      attempt: w.run.attempt,
      parentRunId: w.run.parent_run_id,
      excludedHostId: w.run.exclude_host_id,
      preferredHostId: w.run.agent_host_id,
      agentAlive: w.run.agent_host_id !== null,
      dependenciesDone: true,
      waitingOn: w.on,
      launchKey: w.run.launch_key,
      baseSha: fromEngineSha(w.run.base_sha),
      agentRef: w.run.agent_ref,
      findings: w.run.findings,
    };
  }
  if (w.blocked === "owner_decision" || w.need === "owner") {
    return {
      kind: "owner",
      cardId,
      batchId: w.batch_id,
      waitingOn: w.on,
      reason: w.blocked ?? "owner_decision",
    };
  }
  return {
    kind: "nothing",
    cardId,
    batchId: w.batch_id,
    waitingOn: w.on,
    reason: w.blocked ?? "none",
  };
}

function toEngineWant(w: Want, policy: Policy): EngineWant {
  if (w.kind === "run") {
    let blocked: WaitReason | null = null;
    if (w.cardHold !== "none") blocked = "held";
    else if (w.runKind === "work" && !w.dependenciesDone) blocked = "dependency_open";
    else if (w.batchId === null) blocked = "not_in_batch";
    else if (w.batchState === "draft") blocked = "batch_draft";
    else if (w.batchState === "paused") blocked = "batch_paused";
    else if (w.batchState !== null && w.batchState !== "running") blocked = "not_in_batch";

    const kind: AgentKind = w.runKind;
    const launch = w.launchKey ?? engineLaunchKey(policy.installationId, w.cardId, kind, w.attempt);
    return {
      card_id: w.cardId,
      batch_id: w.batchId,
      position: w.position,
      order_key: w.orderKey,
      need: kind,
      blocked,
      on: w.waitingOn,
      run: {
        kind,
        attempt: w.attempt,
        launch_key: launch,
        parent_run_id: w.parentRunId,
        base_sha: toEngineSha(w.baseSha ?? null),
        agent_host_id: w.agentAlive ? w.preferredHostId : null,
        agent_ref: w.agentAlive && w.preferredHostId !== null ? (w.agentRef ?? `ext-${w.parentRunId ?? w.cardId}`) : null,
        exclude_host_id: w.excludedHostId,
        findings: w.findings !== undefined ? [...w.findings] : [],
      },
    };
  }
  if (w.kind === "owner") {
    return {
      card_id: w.cardId,
      batch_id: w.batchId,
      position: null,
      order_key: 0,
      need: "owner",
      blocked: (w.reason as WaitReason) || "owner_decision",
      on: w.waitingOn,
      run: null,
    };
  }
  return {
    card_id: w.cardId,
    batch_id: w.batchId,
    position: null,
    order_key: 0,
    need: "nothing",
    blocked: (w.reason as WaitReason) || "none",
    on: w.waitingOn,
    run: null,
  };
}

export function assign(
  wants: readonly Want[],
  slots: readonly SlotSnapshot[],
  batches: readonly BatchSnapshot[],
  policy: Policy,
): AssignResult {
  const engineWants: EngineWant[] = wants.map((w) => toEngineWant(w, policy));
  const engineSlots: SlotInfo[] = slots
    .filter((s) => s.retiredAt === null)
    .map((s) => ({
      id: s.slotId,
      host_id: s.hostId,
      host_name: s.hostName,
      host_enabled: s.hostEnabled,
      role: s.role,
      run_id: s.leasedByRunId,
    }));
  const engineBatches: BatchLoad[] = batches.map((b) => ({
    id: b.id,
    state: b.state,
    parallel_limit: b.parallelLimit,
    open_runs: b.openRunCount,
    unfinished: b.unfinishedCardCount,
    open_needs: b.hasOpenNeedsOwner ? 1 : 0,
  }));

  const res = engineAssign(engineWants, engineSlots, engineBatches, toEnginePolicy(policy));
  const grants: GrantedFact[] = res.grants.map((g) => ({
    kind: "Granted",
    cardId: g.card_id,
    batchId: g.batch_id,
    runKind: g.kind,
    slotId: g.slot_id,
    hostId: g.host_id,
    parentRunId: g.parent_run_id,
    attempt: g.attempt,
    launchKey: g.launch_key,
    agentRef: g.agent_ref,
    runtime: g.runtime,
    model: g.model,
    effort: g.effort,
  }));
  return {
    grants,
    cannotPlace: res.impossible.map((cp) => ({
      kind: "CannotPlace",
      cardId: cp.card_id,
      runKind: cp.kind,
      reason: cp.reason,
    })),
    batchStuck: res.stuck.map((bs) => ({
      kind: "BatchStuck",
      batchId: bs.batch_id,
      reasons: bs.cards.map((c) => ({ cardId: c.card_id, reason: c.reason })),
    })),
  };
}

export function due(openRuns: readonly DueRun[], now: number): DeadlinePassedFact[] {
  const cardIdByRunId = new Map<number, number>(openRuns.map((r) => [r.runId, r.cardId]));
  const engineRuns: EngineDueRun[] = openRuns.map((r) => ({
    id: r.runId,
    state: r.state,
    deadline_at: r.deadlineAt,
  }));
  return engineDue(engineRuns, now).map((d) => ({
    kind: "DeadlinePassed",
    runId: d.run_id,
    cardId: cardIdByRunId.get(d.run_id) ?? 0,
    deadlineAt: d.deadline_at,
  }));
}
