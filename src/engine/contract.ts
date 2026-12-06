// Adapter for the independent rule tests (test/engine-rules/): their camelCase contract (./contract-types.ts) in,
// the engine's own functions (./apply.ts, ./want.ts, ./assign.ts, ./due.ts) in between, the contract out. Only
// names, shapes and identifiers are translated here; every decision is the engine's. Pure like the rest of the
// engine: no clock, no random values, no module state. Each place where the contract cannot carry what the engine
// needs is listed in docs/design/engine-notes.md ("Independent rule tests").

import { apply as engineApply } from "./apply.ts";
import { assign as engineAssign } from "./assign.ts";
import { due as engineDue } from "./due.ts";
import { ATTEMPT_GRANTS, launchKey, NEED_OPTIONS } from "./policy.ts";
import { isOpen, needOfStage, NOT_COUNTED, stepStart, want as engineWant } from "./want.ts";
import type * as C from "./contract-types.ts";
import type * as E from "./types.ts";

const AGENT_KINDS: readonly E.AgentKind[] = ["work", "review", "fix"];

// Commits -----------------------------------------------------------------------------------------------------------
// The tests use short names ("sha-1") where the engine and the database take 40 or 64 hex digits. A name becomes
// 64 hex digits that spell it (prefix, length, ASCII codes, zero padding) and turns back on the way out.

const HEX_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MOCK_PREFIX = "c0de5ea1";
const MOCK_MAX = (64 - MOCK_PREFIX.length - 2) / 2;

export function toEngineSha(sha: string | null): string | null {
  if (sha === null || sha === "" || HEX_SHA.test(sha) || sha.length > MOCK_MAX) return sha;
  let hex = "";
  for (let i = 0; i < sha.length; i++) {
    const code = sha.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return sha;
    hex += code.toString(16).padStart(2, "0");
  }
  return (MOCK_PREFIX + sha.length.toString(16).padStart(2, "0") + hex).padEnd(64, "0");
}

export function fromEngineSha(sha: string | null): string | null {
  if (sha === null || sha.length !== 64 || !sha.startsWith(MOCK_PREFIX)) return sha;
  const length = parseInt(sha.slice(MOCK_PREFIX.length, MOCK_PREFIX.length + 2), 16);
  const start = MOCK_PREFIX.length + 2;
  if (!(length > 0 && length <= MOCK_MAX) || !/^0*$/.test(sha.slice(start + 2 * length))) return sha;
  let text = "";
  for (let i = 0; i < length; i++) text += String.fromCharCode(parseInt(sha.slice(start + 2 * i, start + 2 * i + 2), 16));
  return text;
}

// Option ids: the tests' names (AMBIGUITIES.md) and the engine's (policy.ts NEED_OPTIONS) ----------------------------

const TO_ENGINE_OPTION: Readonly<Record<string, string>> = {
  cancel_and_retry: "cancel_retry",
  cancel_and_hold: "cancel_hold",
  confirm_gone: "confirm_missing",
  one_more_attempt: "one_more",
  one_more_round: "one_more",
  change_rules: "change_settings",
};

function toEngineOption(option: string): string {
  return TO_ENGINE_OPTION[option] ?? option;
}

function fromEngineOption(kind: E.NeedKind | undefined, option: string): string {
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

// Policy, views, facts ---------------------------------------------------------------------------------------------

export function isContractPolicy(policy: unknown): policy is C.Policy {
  return typeof policy === "object" && policy !== null && "installationId" in policy;
}

function toEnginePolicy(policy: C.Policy): E.Policy {
  const d = policy.deadlinesMs;
  return {
    installation_id: policy.installationId,
    deadlines: {
      reserved: d.reserved,
      starting: d.starting,
      unknown: d.unknown,
      cancel: d.cancel,
      running: { work: d.running.work, review: d.running.review, fix: d.running.fix },
    },
    max_attempts: { work: policy.maxAttempts, review: policy.maxAttempts, fix: policy.maxAttempts },
    max_nudges: policy.maxNudges,
    max_fix_rounds: policy.maxFixRounds,
    // Slice 1 supports gate off and merge by the owner only (engine-notes.md).
    gate: "off",
    merge: "owner",
    routing: { work: { ...policy.routing.work }, review: { ...policy.routing.review }, fix: { ...policy.routing.fix } },
    reviewer_other_server: policy.reviewerOnOtherServer,
  };
}

function toEngineNeed(n: C.NeedsOwnerSnapshot): E.NeedInfo {
  return {
    id: n.id,
    card_id: n.cardId,
    batch_id: n.batchId,
    kind: n.kind as E.NeedKind,
    options: n.options.map(toEngineOption),
    opened_at: n.openedAt,
    resolved_at: n.resolvedAt,
    resolution: null,
    run_id: n.runId ?? null,
    dependency_ids: n.kind === "blocked" ? namedDependencies(n.reason) : null,
  };
}

/**
 * The contract has no column for the dependencies a `blocked` entry names; the engine writes them into the reason
 * (`dependency dropped: 3, 4`), and the contract keeps the reason verbatim. Another reason names none.
 */
function namedDependencies(reason: string): number[] | null {
  const match = /^dependency dropped: (\d+(?:, \d+)*)$/.exec(reason);
  return match === null ? null : match[1]!.split(", ").map(Number);
}

function toEngineRun(r: C.RunSnapshot): E.RunInfo {
  const { launchKey: launch } = r;
  return {
    id: r.id,
    card_id: r.cardId,
    kind: r.kind,
    attempt: r.attempt,
    parent_run_id: r.parentRunId,
    host_id: r.hostId,
    slot_id: r.slotId,
    launch_key: launch,
    external_ref: r.externalRef,
    state: r.state,
    base_sha: toEngineSha(r.baseSha),
    head_sha: toEngineSha(r.headSha),
    deadline_at: r.deadlineAt,
    cancel_requested_at: r.cancelRequestedAt,
    nudges: r.nudges,
    last_observation_id: r.lastObservationId,
    result: r.result ?? null,
    error_class: r.errorClass,
  };
}

/** Synthetic ids for rows the contract does not carry; far below any id the engine hands out within one list. */
const SYNTHETIC_NEED = -1_000_000;
const SYNTHETIC_RUN = -2_000_000;
const SYNTHETIC_LAUNCH = "synthetic:batch-run";

function toEngineView(view: C.CardView): E.View {
  const card = view.card;
  const runs = view.runs.map(toEngineRun);
  const needs: E.NeedInfo[] = view.openNeedsOwner.map(toEngineNeed);
  if (card !== null) {
    // The contract keeps owner grants as counters per kind, without the run each was granted for; production ties a
    // grant to that run (needs_owner.run_id), so it lapses when the step moves on (E14). The adapter binds a grant
    // only where the run history alone makes its run certain, never from a limit, which may have changed since
    // (docs/design/engine-notes.md, D4). A grant is about a failed run ("retry"), a run whose cancel was requested
    // ("cancel and retry"), or the latest try of a step whose tries ran out ("one more"; every step allows at least
    // one try, so that run is never the one that ended an earlier step). So a succeeded run that moved the card
    // without a cancel request carries none, and every other run of the kind may. When those runs all lie in the
    // current step, every grant counts; when all lie before it, every grant lapsed; the latest stands for them.
    // Otherwise the run link is missing and the adapter refuses rather than guess.
    let id = SYNTHETIC_NEED;
    const start = stepStart(runs);
    const movesStep = (r: E.RunInfo) => r.state === "succeeded" && (r.error_class === null || !NOT_COUNTED.includes(r.error_class));
    const mayCarryGrant = (r: E.RunInfo): boolean => r.cancel_requested_at !== null || !movesStep(r);
    for (const kind of AGENT_KINDS) {
      const grants = view.extraAttempts?.[kind] ?? 0;
      if (grants === 0) continue;
      const ofKind = runs.filter((r) => r.kind === kind && mayCarryGrant(r));
      const before = ofKind.filter((r) => r.id <= start).length;
      if (ofKind.length === 0 || (before > 0 && before < ofKind.length)) {
        throw new Error(
          `contract adapter: ${grants} ${kind} grant(s) of card ${card.id} cannot be bound to the run they were granted for ` +
            "(the contract keeps no run per grant; see docs/design/engine-notes.md, D4)",
        );
      }
      const latest = ofKind.reduce((max, r) => Math.max(max, r.id), 0);
      for (let i = 0; i < grants; i++) {
        needs.push({
          id: id--,
          card_id: card.id,
          batch_id: null,
          kind: "attempts_used",
          options: [...NEED_OPTIONS.attempts_used],
          resolved_at: 0,
          resolution: "one_more",
          run_id: latest,
        });
      }
    }
    for (let i = 0; i < (view.extraFixRounds ?? 0); i++) {
      needs.push({
        id: id--,
        card_id: card.id,
        batch_id: null,
        kind: "fix_rounds_used",
        options: [...NEED_OPTIONS.fix_rounds_used],
        resolved_at: 0,
        resolution: "one_more",
        run_id: null,
      });
    }
  }

  let batch: E.BatchInfo | null = null;
  if (view.batch !== null) {
    const b = view.batch;
    const members = b.members.filter((m) => m.state !== "removed");
    // The contract's batch has no run list: the card's own open runs, and one stand-in for each other member that
    // has an open run (it counts against the parallel limit; changes to it are dropped below).
    const openRuns: E.BatchRunInfo[] = [];
    for (const m of members) {
      if (m.state !== "queued" && m.state !== "active") continue;
      const own = runs.filter((r) => r.card_id === m.cardId && isOpen(r.state));
      if (own.length > 0) {
        for (const r of own) {
          const { launch_key } = r;
          openRuns.push({ id: r.id, card_id: r.card_id, kind: r.kind, state: r.state, launch_key, deadline_at: r.deadline_at, cancel_requested_at: r.cancel_requested_at });
        }
      } else if (m.hasOpenRun && m.cardId !== card?.id) {
        openRuns.push({
          id: SYNTHETIC_RUN - m.cardId,
          card_id: m.cardId,
          kind: "work",
          state: "running",
          launch_key: `${SYNTHETIC_LAUNCH}:card-${m.cardId}`,
          deadline_at: null,
          cancel_requested_at: null,
        });
      }
    }
    batch = {
      id: b.id,
      project_id: b.projectId,
      state: b.state,
      parallel_limit: b.parallelLimit,
      members: members.map((m) => ({ id: m.batchCardId, batch_id: m.batchId, card_id: m.cardId, position: m.position, state: m.state })),
      open_runs: openRuns,
      needs: b.openNeedsOwner.map(toEngineNeed),
    };
  }

  const order = card?.orderKey ?? 0;
  return {
    card:
      card === null
        ? null
        : {
            id: card.id,
            project_id: card.projectId,
            stage: card.stage,
            hold: card.hold,
            hold_reason: card.holdReason,
            pr_number: card.prNumber,
            head_sha: toEngineSha(card.headSha),
            task_pull_request: card.observedPr == null ? null
              : JSON.stringify([card.observedPr[0], card.observedPr[1], toEngineSha(card.observedPr[2])]),
            publication_run_id: card.publication?.runId ?? null,
            publication_deadline_at: card.publication?.deadlineAt ?? null,
            owner_held: card.ownerHeld,
            order_key: order,
            waiting_on: null,
          },
    runs,
    findings: view.findings.map((f) => ({ id: f.id, run_id: f.runId, severity: f.severity, title: f.title, location: f.location, fixed_by_run_id: f.fixedByRunId })),
    needs,
    // A waived dependency is removed in the contract (set_card_dependencies remove), so none is waived here.
    dependencies: view.dependencies.map((d) => ({ card_id: d.dependsOnCardId, stage: d.stage, waived: false })),
    membership:
      view.membership === null
        ? null
        : { id: view.membership.batchCardId, batch_id: view.membership.batchId, card_id: view.membership.cardId, position: view.membership.position, state: view.membership.state },
    batch,
  };
}

function formsCycle(graph: ReadonlyMap<number, readonly number[]> | undefined, cardId: number, dependsOn: number): boolean {
  if (dependsOn === cardId) return true;
  if (graph === undefined) return false;
  const seen = new Set<number>();
  const stack = [dependsOn];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === cardId) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of graph.get(current) ?? []) stack.push(next);
  }
  return false;
}

function cardOfLaunchKey(key: string): number | null {
  const match = /:card-(\d+):/.exec(key);
  return match === null ? null : Number(match[1]);
}

function toEngineFact(view: C.CardView, engineView: E.View, fact: C.Fact, policy: E.Policy): E.Fact {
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
      const r = fact.result;
      const result =
        r.kind === "work"
          ? { pr_number: r.prNumber, head_sha: toEngineSha(r.headSha), summary: r.summary }
          : r.kind === "review"
            ? { verdict: r.verdict, reviewed_sha: toEngineSha(r.reviewedSha), findings: r.findings.map((f) => ({ severity: f.severity, title: f.title, location: f.location })) }
            : { head_sha: toEngineSha(r.headSha), addressed: [...r.addressedFindingIds] };
      const { launchKey: launch } = fact;
      return { type: "RunReported", card_id: cardOfLaunchKey(launch) ?? view.card?.id ?? 0, launch_key: launch, result };
    }
    case "RunObserved":
      // The contract makes the observation id optional; without one, one id per status stands in.
      return { type: "RunObserved", run_id: fact.runId, observation_id: fact.observationId ?? `auto:${fact.status}`,
        status: fact.status, external_ref: fact.externalRef };
    case "CancelConfirmed":
      return { type: "CancelConfirmed", run_id: fact.runId };
    case "DeadlinePassed":
      return { type: "DeadlinePassed", run_id: fact.runId, deadline_at: fact.deadlineAt };
    case "PullRequestObserved":
      return fact.state === "missing"
        ? { type: "PullRequestObserved", card_id: fact.cardId, number: fact.prNumber, state: "missing", head_sha: null }
        : { type: "PullRequestObserved", card_id: fact.cardId, number: fact.prNumber, state: fact.state,
            head_sha: toEngineSha(fact.headSha) ?? "", contains_sha: toEngineSha(fact.containsSha ?? null) ?? undefined };
    case "PublicationDeadlinePassed":
      return { type: fact.kind, card_id: fact.cardId, run_id: fact.runId, deadline_at: fact.deadlineAt };
    case "ReleaseHold":
      return { type: fact.kind, card_id: fact.cardId, user_id: fact.userId };
    case "TaskChanged": {
      const stages = new Map<number, E.CardStage>(view.dependencies.map((d) => [d.dependsOnCardId, d.stage]));
      return {
        type: "TaskChanged",
        card_id: fact.cardId,
        closed: fact.closed,
        ...(fact.dependencies === undefined
          ? {}
          : {
              dependencies: fact.dependencies.map((id) => ({
                card_id: id,
                // A new dependency's stage is not in the view: assume not done until the next view says otherwise.
                stage: stages.get(id) ?? "up_next",
                ...(formsCycle(view.dependencyGraph, fact.cardId, id) ? { cycle: true } : {}),
              })),
            }),
      };
    }
    case "OwnerDecision":
      return { type: "OwnerDecision", need_id: fact.needsOwnerId, option: toEngineOption(fact.option),
        pull_request: fact.pullRequest && { ...fact.pullRequest, headSha: toEngineSha(fact.pullRequest.headSha) },
        note: fact.note ?? null, user_id: fact.userId ?? null };
    case "BatchCommand": {
      if (fact.action === "add_card") return { type: "BatchCommand", batch_id: fact.batchId, command: "add", card_id: fact.cardId };
      if (fact.action === "remove_card") return { type: "BatchCommand", batch_id: fact.batchId, command: "remove", card_id: fact.cardId };
      return { type: "BatchCommand", batch_id: fact.batchId, command: fact.action };
    }
    case "HostChanged":
      return { type: "HostChanged", host_id: fact.hostId, enabled: fact.enabled };
    case "Granted": {
      // The contract's grant names neither the batch nor the agent a fix goes back to: both come from the card.
      const plan = engineWant(engineView, policy).run;
      const toAgent = plan !== null && plan.agent_ref !== null && plan.agent_host_id === fact.hostId;
      const { launchKey: launch } = fact;
      return {
        type: "Granted",
        card_id: fact.cardId,
        batch_id: view.membership?.batchId ?? 0,
        kind: fact.runKind,
        attempt: fact.attempt,
        launch_key: launch,
        parent_run_id: fact.parentRunId,
        host_id: fact.hostId,
        slot_id: fact.slotId,
        agent_ref: toAgent ? plan.agent_ref : null,
        runtime: fact.runtime,
        model: fact.model,
        effort: fact.effort,
      };
    }
    case "CannotPlace":
      return { type: "CannotPlace", card_id: fact.cardId, kind: fact.runKind, reason: fact.reason === "only_excluded_server" ? "only_excluded_server" : "no_slot_of_role" };
    case "BatchStuck":
      return { type: "BatchStuck", batch_id: fact.batchId, cards: fact.reasons.map((r) => ({ card_id: r.cardId, reason: (r.reason || "none") as E.WaitReason })) };
  }
}

// Changes ----------------------------------------------------------------------------------------------------------

interface ChangeContext {
  readonly view: E.View;
  readonly needKinds: ReadonlyMap<number, E.NeedKind>;
}

function synthetic(runId: number | null): boolean {
  return runId !== null && runId <= SYNTHETIC_RUN;
}

/** The run kind an owner grant is for: the card's latest run for a failed or overdue run, else the stage's kind. */
function grantKind(view: E.View, kind: E.NeedKind): C.ActiveRunKind | null {
  const latest = view.runs.reduce<E.RunInfo | undefined>((found, r) => (r.id > (found?.id ?? 0) ? r : found), undefined);
  if (kind !== "attempts_used" && latest !== undefined && AGENT_KINDS.includes(latest.kind as E.AgentKind)) return latest.kind as C.ActiveRunKind;
  const need = view.card === null ? "nothing" : needOfStage(view.card.stage);
  return need === "work" || need === "review" || need === "fix" ? need : null;
}

function fromEngineChange(change: E.Change, ctx: ChangeContext): C.Change[] {
  switch (change.type) {
    case "run_reserve":
      return [
        {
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
        },
      ];
    case "run_state": {
      if (synthetic(change.run_id)) return [];
      const p = change.patch;
      return [
        {
          kind: "transition_run",
          runId: change.run_id,
          toState: change.to,
          at: change.at,
          cause: change.cause,
          ...(p.external_ref !== undefined ? { externalRef: p.external_ref } : {}),
          ...(p.head_sha !== undefined ? { headSha: fromEngineSha(p.head_sha) } : {}),
          ...(p.deadline_at !== undefined ? { deadlineAt: p.deadline_at } : {}),
          ...(p.result !== undefined ? { result: p.result } : {}),
          ...(p.error_class !== undefined ? { errorClass: p.error_class } : {}),
        },
      ];
    }
    case "run_set": {
      if (synthetic(change.run_id)) return [];
      const p = change.patch;
      const fields = {
        ...(p.error_class !== undefined ? { errorClass: p.error_class } : {}),
        ...(p.deadline_at !== undefined ? { deadlineAt: p.deadline_at } : {}),
        ...(p.cancel_requested_at !== undefined ? { cancelRequestedAt: p.cancel_requested_at } : {}),
        ...(p.external_ref !== undefined ? { externalRef: p.external_ref } : {}),
      };
      // The contract's update has no field for the last observation (only a nudge stores it).
      return Object.keys(fields).length === 0 ? [] : [{ kind: "update_run", runId: change.run_id, ...fields }];
    }
    case "run_nudge":
      return [{ kind: "update_run", runId: change.run_id, nudgeObservationId: change.observation_id }];
    case "cancel_retry":
      // The rule-test contract has no operation to re-arm an existing outbox row.
      return [];
    case "card_stage":
      return [{ kind: "move_card_stage", cardId: change.card_id, toStage: change.to, waitingOn: change.waiting_on, at: change.at, cause: change.cause }];
    case "card_waiting":
      // The contract has no change for `waiting_on` within a stage.
      return [];
    case "card_hold":
      return [{ kind: "set_card_hold", cardId: change.card_id, hold: change.hold, reason: change.reason, ownerHeld: change.owner_held, at: change.at }];
    case "card_pr":
      return [{ kind: "set_card_pull_request", cardId: change.card_id, prNumber: change.pr_number, headSha: fromEngineSha(change.head_sha) }];
    case "card_pr_observed": {
      if (change.observation === null) return [{ kind: "observe_pull_request", cardId: change.card_id, observedPr: null }];
      const [number, state, head] = JSON.parse(change.observation) as [number, C.ObservedPrState, string | null];
      return [{ kind: "observe_pull_request", cardId: change.card_id, observedPr: [number, state, fromEngineSha(head)] }];
    }
    case "card_publication":
      return [{ kind: "set_publication", cardId: change.card_id,
        publication: change.run_id === null ? null : { runId: change.run_id, deadlineAt: change.deadline_at } }];
    case "dependency_add":
      return [{ kind: "set_card_dependencies", cardId: change.card_id, add: [change.depends_on_card_id] }];
    case "dependency_waive":
      return [{ kind: "set_card_dependencies", cardId: change.card_id, remove: [change.depends_on_card_id] }];
    case "finding_add":
      return [{ kind: "add_finding", runId: change.run_id, severity: change.severity, title: change.title, location: change.location }];
    case "finding_fixed":
      return [{ kind: "mark_finding_fixed", findingId: change.finding_id, fixedByRunId: change.fix_run_id }];
    case "need_open": {
      const options = change.options.map((o) => fromEngineOption(change.kind, o) as C.OwnerDecisionOption);
      return [
        {
          kind: "open_needs_owner",
          cardId: change.card_id,
          batchId: change.batch_id,
          entryKind: change.kind as C.NeedsOwnerKind,
          ...(change.run_id !== undefined ? { runId: change.run_id } : {}),
          reason: change.reason,
          recommendedAction: options[0]!,
          options,
          at: change.at,
        },
      ];
    }
    case "need_resolve": {
      const kind = ctx.needKinds.get(change.need_id);
      const out: C.Change[] = [
        { kind: "resolve_needs_owner", needsOwnerId: change.need_id, resolution: fromEngineOption(kind, change.resolution), resolvedBy: change.resolved_by, at: change.at },
      ];
      // The contract records owner grants as allowances instead of resolved entries.
      const card = ctx.view.card;
      if (kind !== undefined && card !== null) {
        if ((kind === "fix_rounds_used" && change.resolution === "one_more") || (kind === "fix_not_published" && change.resolution === "rerun_fix")) {
          out.push({ kind: "record_extra_allowance", cardId: card.id, allowance: "fix_round" });
        }
        if (ATTEMPT_GRANTS.some(([k, r]) => k === kind && r === change.resolution)) {
          const runKind = grantKind(ctx.view, kind);
          out.push({ kind: "record_extra_allowance", cardId: card.id, allowance: "attempt", ...(runKind === null ? {} : { runKind }) });
        }
      }
      return out;
    }
    case "outbox":
      if (change.dedupe_key.includes(SYNTHETIC_LAUNCH)) return [];
      return [{ kind: "enqueue_outbox", outboxKind: change.kind, dedupeKey: change.dedupe_key, payload: change.payload, runId: change.run_id, cardId: change.card_id, nextAttemptAt: null }];
    case "batch_state":
      return [{ kind: "set_batch_state", batchId: change.batch_id, state: change.to, at: change.at }];
    case "member_add":
      return [{ kind: "add_batch_card", batchId: change.batch_id, cardId: change.card_id, position: change.position }];
    case "member_state":
      return [{ kind: "set_batch_card_state", batchCardId: change.member_id, batchId: change.batch_id, cardId: change.card_id, state: change.to }];
  }
}

// The four functions ------------------------------------------------------------------------------------------------

export function apply(view: C.CardView, fact: C.Fact, now: number, policy: C.Policy): C.ApplyResult {
  const enginePolicy = toEnginePolicy(policy);
  const engineView = toEngineView(view);
  const needKinds = new Map<number, E.NeedKind>();
  for (const n of [...engineView.needs, ...(engineView.batch?.needs ?? [])]) needKinds.set(n.id, n.kind);
  const result = engineApply(engineView, toEngineFact(view, engineView, fact, enginePolicy), now, enginePolicy);
  const changes = result.changes.flatMap((c) => fromEngineChange(c, { view: engineView, needKinds }));
  if (changes.length > 0) return { changes, reason: result.reason };
  return { changes: [], reason: result.reason === "applied" ? "unchanged" : result.reason };
}

/** Engine fields a run want keeps for the round trip through `assign` (not part of the contract). */
interface RunWantExtras {
  readonly launchKey: string;
  readonly baseSha: string | null;
  readonly agentRef: string | null;
  readonly avoidHostId: number | null;
  readonly findings: readonly number[];
}

export function want(view: C.CardView, policy: C.Policy): C.Want {
  const enginePolicy = toEnginePolicy(policy);
  const w = engineWant(toEngineView(view), enginePolicy);
  const cardId = w.card_id ?? view.card?.id ?? 0;
  const runKind = w.need;
  if (w.run !== null && (runKind === "work" || runKind === "review" || runKind === "fix") && (w.blocked === null || w.blocked === "batch_limit")) {
    const run: C.RunWant & RunWantExtras = {
      kind: "run",
      cardId,
      runKind,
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
      avoidHostId: w.run.avoid_host_id ?? null,
      findings: [...w.run.findings],
    };
    return run;
  }
  const reason = w.blocked ?? (w.need === "owner" ? "owner_decision" : "none");
  return { kind: w.on === "owner" ? "owner" : "nothing", cardId, batchId: w.batch_id, waitingOn: w.on, reason };
}

function toEngineWant(w: C.Want, policy: C.Policy): E.Want {
  if (w.kind !== "run") {
    return {
      card_id: w.cardId,
      batch_id: w.batchId,
      position: null,
      order_key: 0,
      need: w.kind === "owner" ? "owner" : "nothing",
      blocked: ((w.reason || (w.kind === "owner" ? "owner_decision" : "none")) as E.WaitReason),
      on: w.waitingOn,
      run: null,
    };
  }
  const extras = w as Partial<RunWantExtras> & C.RunWant;
  let blocked: E.WaitReason | null = null;
  if (w.cardHold !== "none") blocked = "held";
  else if (w.runKind === "work" && !w.dependenciesDone) blocked = "dependency_open";
  else if (w.batchId === null) blocked = "not_in_batch";
  else if (w.batchState === "draft") blocked = "batch_draft";
  else if (w.batchState === "paused") blocked = "batch_paused";
  else if (w.batchState !== null && w.batchState !== "running") blocked = "not_in_batch";
  const agentHost = w.agentAlive ? w.preferredHostId : null;
  const launch = extras.launchKey ?? launchKey(policy.installationId, w.cardId, w.runKind, w.attempt);
  return {
    card_id: w.cardId,
    batch_id: w.batchId,
    position: w.position,
    order_key: w.orderKey,
    need: w.runKind,
    blocked,
    on: w.waitingOn,
    run: {
      kind: w.runKind,
      attempt: w.attempt,
      launch_key: launch,
      parent_run_id: w.parentRunId,
      base_sha: toEngineSha(extras.baseSha ?? null),
      agent_host_id: agentHost,
      agent_ref: agentHost === null ? null : (extras.agentRef ?? `ext-${w.parentRunId ?? w.cardId}`),
      exclude_host_id: w.excludedHostId,
      avoid_host_id: extras.avoidHostId ?? null,
      findings: [...(extras.findings ?? [])],
    },
  };
}

export function assign(
  wants: readonly C.Want[],
  slots: readonly C.SlotSnapshot[],
  batches: readonly C.BatchSnapshot[],
  policy: C.Policy,
): C.AssignResult {
  const result = engineAssign(
    wants.map((w) => toEngineWant(w, policy)),
    slots
      .filter((s) => s.retiredAt === null)
      .map((s) => ({ id: s.slotId, host_id: s.hostId, host_name: s.hostName, host_enabled: s.hostEnabled, role: s.role, run_id: s.leasedByRunId })),
    batches.map((b) => ({
      id: b.id,
      state: b.state,
      parallel_limit: b.parallelLimit,
      open_runs: b.openRunCount,
      unfinished: b.unfinishedCardCount,
      open_needs: b.hasOpenNeedsOwner ? 1 : 0,
    })),
    toEnginePolicy(policy),
  );
  return {
    grants: result.grants.map((g) => {
      const { launch_key } = g;
      return {
        kind: "Granted",
        cardId: g.card_id,
        runKind: g.kind,
        slotId: g.slot_id,
        hostId: g.host_id,
        parentRunId: g.parent_run_id,
        attempt: g.attempt,
        launchKey: launch_key,
        runtime: g.runtime,
        model: g.model,
        effort: g.effort,
      };
    }),
    cannotPlace: result.impossible.map((c) => ({ kind: "CannotPlace", cardId: c.card_id, runKind: c.kind, reason: c.reason })),
    batchStuck: result.stuck.map((s) => ({ kind: "BatchStuck", batchId: s.batch_id, reasons: s.cards.map((c) => ({ cardId: c.card_id, reason: c.reason })) })),
  };
}

export function due(openRuns: readonly C.DueRun[], now: number): C.DeadlinePassedFact[] {
  const cards = new Map<number, number>(openRuns.map((r) => [r.runId, r.cardId]));
  return engineDue(openRuns.map((r) => ({ id: r.runId, state: r.state, deadline_at: r.deadlineAt })), now).map((d) => ({
    kind: "DeadlinePassed",
    runId: d.run_id,
    cardId: cards.get(d.run_id) ?? 0,
    deadlineAt: d.deadline_at,
  }));
}
