// Engine acceptance check 2: focused example tests for every row of the tables in docs/design/engine.md
// sections 4 (run lifecycle), 5 (card stages and "needs you" entries), and 6 (scheduler), plus focused
// tests for rules E8 (shuffle determinism), E9 (idempotence & closed-run no-op), and E18 (due monotonicity
// and now-independence of apply).

import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  assign,
  defaultPolicy,
  due,
  launchKey,
  NEED_OPTIONS,
  want,
  type AgentKind,
  type ApplyResult,
  type BatchLoad,
  type CardInfo,
  type CardStage,
  type DueRun,
  type Fact,
  type FindingInfo,
  type MemberInfo,
  type NeedInfo,
  type NeedKind,
  type Policy,
  type RunInfo,
  type SlotInfo,
  type View,
  type Want,
} from "../src/engine/index.ts";
import { sha, World } from "./support/engine-world.ts";

const T0 = 1_000_000;
const POLICY = defaultPolicy("inst");
const SHA1 = sha(1);
const SHA2 = sha(2);
const SHA3 = sha(3);

function mkCard(overrides: Partial<CardInfo> = {}): CardInfo {
  return {
    id: 1,
    project_id: 1,
    stage: "working",
    hold: "none",
    hold_reason: null,
    pr_number: null,
    head_sha: null,
    order_key: 0,
    waiting_on: "agent",
    task_pull_request: overrides.pr_number == null || overrides.head_sha == null ? null
      : JSON.stringify([overrides.pr_number, "open", overrides.head_sha]),
    ...overrides,
  };
}

function reportFact(run: Pick<RunInfo, "card_id" | "launch_key">, result: unknown): Fact {
  const { launch_key } = run;
  return { type: "RunReported", card_id: run.card_id, launch_key, result };
}

function mkRun(overrides: Partial<Omit<RunInfo, "kind">> & { kind?: AgentKind } = {}): RunInfo {
  const kind: AgentKind = overrides.kind ?? "work";
  const attempt = overrides.attempt ?? 1;
  const cardId = overrides.card_id ?? 1;
  const launch = launchKey(POLICY.installation_id, cardId, kind, attempt);
  return {
    id: 10,
    card_id: cardId,
    kind,
    attempt,
    parent_run_id: null,
    host_id: 1,
    slot_id: 1,
    launch_key: launch,
    external_ref: null,
    state: "running",
    base_sha: null,
    head_sha: null,
    deadline_at: T0 + 60_000,
    cancel_requested_at: null,
    nudges: 0,
    last_observation_id: null,
    result: null,
    error_class: null,
    ...overrides,
  };
}

function mkNeed(overrides: Partial<NeedInfo> & { kind: NeedKind }): NeedInfo {
  return {
    id: 50,
    card_id: 1,
    batch_id: null,
    options: [...NEED_OPTIONS[overrides.kind]],
    resolved_at: null,
    resolution: null,
    ...overrides,
  };
}

function mkMember(overrides: Partial<MemberInfo> = {}): MemberInfo {
  return { id: 100, batch_id: 1, card_id: 1, position: 0, state: "active", ...overrides };
}

function mkView(overrides: Partial<View> = {}): View {
  const member = overrides.membership === undefined ? mkMember() : overrides.membership;
  const runs = overrides.runs ?? [];
  const openRuns = runs
    .filter((r) => ["reserved", "starting", "running", "unknown"].includes(r.state))
    .map((r) => {
      const { launch_key } = r;
      return {
        id: r.id,
        card_id: r.card_id,
        kind: r.kind,
        state: r.state,
        launch_key,
        deadline_at: r.deadline_at,
        cancel_requested_at: r.cancel_requested_at,
      };
    });
  return {
    card: mkCard(),
    runs,
    findings: [],
    needs: [],
    dependencies: [],
    membership: member,
    batch:
      overrides.batch === undefined
        ? { id: 1, project_id: 1, state: "running", parallel_limit: 2, members: member ? [member] : [], open_runs: openRuns, needs: [] }
        : overrides.batch,
    ...overrides,
  };
}

function mkWorld(limit = 2, policy: Policy = POLICY): { w: World; p: number; b: number; c1: number; h1: number; h2: number } {
  const w = new World(policy);
  const p = w.addProject();
  const h1 = w.addHost("host-a", ["worker", "reviewer"]);
  const h2 = w.addHost("host-b", ["worker", "reviewer"]);
  const c1 = w.addCard(p);
  const b = w.addBatch(p, limit);
  w.addMember(b, c1);
  w.deliver({ type: "BatchCommand", batch_id: b, command: "start" });
  return { w, p, b, c1, h1, h2 };
}

function stripTimes(result: ApplyResult): unknown {
  const TIME = new Set(["at", "deadline_at", "cancel_requested_at"]);
  return JSON.parse(JSON.stringify(result, (key, value: unknown) => (TIME.has(key) ? undefined : value)));
}

// ============================================================================================================
// Section 4: Run lifecycle table
// ============================================================================================================

test("section 4: reserved leaves on StartSending -> starting; deadline -> cancelled & card wants again; cancel closes immediately", () => {
  const run = mkRun({ state: "reserved", deadline_at: T0 + POLICY.deadlines.reserved });
  const v = mkView({ runs: [run] });

  // StartSending -> starting
  const sent = apply(v, { type: "StartSending", run_id: run.id }, T0 + 1000, POLICY);
  assert.equal(sent.reason, "applied");
  assert.ok(sent.changes.some((c) => c.type === "run_state" && c.from === "reserved" && c.to === "starting" && c.patch.deadline_at === T0 + 1000 + POLICY.deadlines.starting));

  // DeadlinePassed -> cancelled (safe, nothing sent), card wants work again (attempt 2)
  const w = new World(POLICY);
  const p = w.addProject();
  w.addHost("host-a", ["worker", "reviewer"]);
  const c1 = w.addCard(p);
  const b = w.addBatch(p, 1);
  w.addMember(b, c1);
  w.deliver({ type: "BatchCommand", batch_id: b, command: "start" });
  w.pass();
  const r1 = [...w.runs.values()][0]!;
  assert.equal(r1.state, "reserved");
  w.now = r1.deadline_at!;
  w.pass();
  assert.equal(w.runs.get(r1.id)!.state, "cancelled");
  assert.equal(w.runs.get(r1.id)!.error_class, "not_sent");
  assert.equal(w.runs.size, 2, "card should automatically reserve a second work attempt");
  assert.equal([...w.runs.values()][1]!.attempt, 2);

  // Cancel on reserved (the owner drops the card) closes immediately without outbox cancel
  const vDrop = mkView({ card: mkCard({ hold: "owner" }), runs: [run], needs: [mkNeed({ id: 51, kind: "run_failed" })] });
  const cancelled = apply(vDrop, { type: "OwnerDecision", need_id: 51, option: "drop", user_id: 1 }, T0 + 500, POLICY);
  assert.ok(cancelled.changes.some((c) => c.type === "run_state" && c.to === "cancelled"));
  assert.ok(!cancelled.changes.some((c) => c.type === "outbox" && c.kind === "cancel"));
});

test("section 4: starting leaves on StartConfirmed, StartRefused (transient/permanent), StartUnclear, RunReported, and DeadlinePassed", () => {
  const run = mkRun({ state: "starting", deadline_at: T0 + POLICY.deadlines.starting });
  const v = mkView({ runs: [run] });

  // StartConfirmed -> running
  const confirmed = apply(v, { type: "StartConfirmed", run_id: run.id, external_ref: "agent-1" }, T0 + 100, POLICY);
  assert.ok(confirmed.changes.some((c) => c.type === "run_state" && c.from === "starting" && c.to === "running" && c.patch.external_ref === "agent-1"));

  // StartRefused (transient) -> failed, no run_failed entry (automatic retry up to max_attempts)
  const transient = apply(v, { type: "StartRefused", run_id: run.id, error_class: "transient" }, T0 + 100, POLICY);
  assert.ok(transient.changes.some((c) => c.type === "run_state" && c.to === "failed" && c.patch.error_class === "refused_transient"));
  assert.ok(!transient.changes.some((c) => c.type === "need_open" && c.kind === "run_failed"));

  // StartRefused (permanent) -> failed + run_failed entry
  const permanent = apply(v, { type: "StartRefused", run_id: run.id, error_class: "permanent" }, T0 + 100, POLICY);
  assert.ok(permanent.changes.some((c) => c.type === "run_state" && c.to === "failed" && c.patch.error_class === "refused_permanent"));
  assert.ok(permanent.changes.some((c) => c.type === "need_open" && c.kind === "run_failed"));

  // StartUnclear -> unknown
  const unclear = apply(v, { type: "StartUnclear", run_id: run.id }, T0 + 100, POLICY);
  assert.ok(unclear.changes.some((c) => c.type === "run_state" && c.from === "starting" && c.to === "unknown" && c.patch.deadline_at === T0 + 100 + POLICY.deadlines.unknown));

  // Report in starting proves the run exists and is accepted
  const reported = apply(v, reportFact(run, { pr_number: 42, head_sha: SHA1, summary: "ok" }), T0 + 100, POLICY);
  assert.ok(reported.changes.some((c) => c.type === "run_state" && c.to === "succeeded"));
  assert.ok(reported.changes.some((c) => c.type === "card_publication" && c.run_id === run.id));

  // DeadlinePassed -> unknown + start_unclear entry + lookup deadline in the same change list
  const timedOut = apply(v, { type: "DeadlinePassed", run_id: run.id, deadline_at: run.deadline_at! }, run.deadline_at!, POLICY);
  assert.ok(timedOut.changes.some((c) => c.type === "run_state" && c.from === "starting" && c.to === "unknown" && c.patch.deadline_at === run.deadline_at! + POLICY.deadlines.unknown));
  assert.ok(timedOut.changes.some((c) => c.type === "need_open" && c.kind === "start_unclear"));
  assert.ok(timedOut.changes.some((c) => c.type === "card_hold" && c.hold === "owner"));
});

test("section 4: unknown leaves on LookupFound (active/errored/gone), LookupNotFound, RunReported; DeadlinePassed never starts a second run", () => {
  const run = mkRun({ state: "unknown", deadline_at: T0 + POLICY.deadlines.unknown });
  const v = mkView({ runs: [run] });

  // LookupFound active -> running
  const foundActive = apply(v, { type: "LookupFound", run_id: run.id, external_ref: "agent-1", status: "active" }, T0 + 100, POLICY);
  assert.ok(foundActive.changes.some((c) => c.type === "run_state" && c.from === "unknown" && c.to === "running"));

  // LookupFound errored -> failed + run_failed
  const foundErrored = apply(v, { type: "LookupFound", run_id: run.id, external_ref: "agent-1", status: "errored" }, T0 + 100, POLICY);
  assert.ok(foundErrored.changes.some((c) => c.type === "run_state" && c.to === "failed"));
  assert.ok(foundErrored.changes.some((c) => c.type === "need_open" && c.kind === "run_failed"));

  // LookupFound gone -> failed (auto retry, no run_failed)
  const foundGone = apply(v, { type: "LookupFound", run_id: run.id, external_ref: "agent-1", status: "gone" }, T0 + 100, POLICY);
  assert.ok(foundGone.changes.some((c) => c.type === "run_state" && c.to === "failed" && c.patch.error_class === "gone"));
  assert.ok(!foundGone.changes.some((c) => c.type === "need_open" && c.kind === "run_failed"));

  // LookupNotFound -> failed (auto retry, no run_failed)
  const notFound = apply(v, { type: "LookupNotFound", run_id: run.id }, T0 + 100, POLICY);
  assert.ok(notFound.changes.some((c) => c.type === "run_state" && c.to === "failed" && c.patch.error_class === "not_found"));
  assert.ok(!notFound.changes.some((c) => c.type === "need_open" && c.kind === "run_failed"));

  // RunReported in unknown is accepted
  const reported = apply(v, reportFact(run, { pr_number: 42, head_sha: SHA1, summary: "ok" }), T0 + 100, POLICY);
  assert.ok(reported.changes.some((c) => c.type === "run_state" && c.to === "succeeded"));

  // DeadlinePassed in unknown: opens start_unclear, pushes deadline forward, NEVER closes or starts second run (E11)
  const d1 = apply(v, { type: "DeadlinePassed", run_id: run.id, deadline_at: run.deadline_at! }, run.deadline_at!, POLICY);
  assert.ok(d1.changes.some((c) => c.type === "need_open" && c.kind === "start_unclear"));
  assert.ok(d1.changes.some((c) => c.type === "run_set" && c.patch.deadline_at === run.deadline_at! + POLICY.deadlines.unknown));
  assert.ok(!d1.changes.some((c) => c.type === "run_state"));
  assert.ok(!d1.changes.some((c) => c.type === "run_reserve"));
});

test("section 4: terminal observations keep the slot when a cancellation is pending", () => {
  for (const status of ["gone", "errored"] as const) {
    const run = mkRun({ state: "running", cancel_requested_at: T0, external_ref: "agent-1" });
    const observed = apply(mkView({ runs: [run] }), {
      type: "RunObserved", run_id: run.id, observation_id: `terminal-${status}`, status,
    }, T0 + 1, POLICY);
    assert.ok(observed.changes.some((change) => change.type === "run_set" && change.patch.last_observation_id === `terminal-${status}`));
    assert.ok(!observed.changes.some((change) => change.type === "run_state"));

    const unknown = mkRun({ state: "unknown", cancel_requested_at: T0, external_ref: null });
    const found = apply(mkView({ runs: [unknown] }), {
      type: "LookupFound", run_id: unknown.id, external_ref: "agent-1", status,
    }, T0 + 1, POLICY);
    assert.ok(found.changes.some((change) => change.type === "run_state" && change.to === "running"));
    assert.ok(found.changes.some((change) => change.type === "outbox" && change.kind === "cancel"));
  }
});

test("section 4: running leaves on RunReported, RunObserved (idle nudge -> no_report, errored, gone), CancelConfirmed, and DeadlinePassed", () => {
  const run = mkRun({ state: "running", external_ref: "agent-1", deadline_at: T0 + POLICY.deadlines.running.work });
  const v = mkView({ runs: [run] });

  // RunObserved idle (nudge 0 < max_nudges=1): sends reminder
  const nudge1 = apply(v, { type: "RunObserved", run_id: run.id, observation_id: "obs-1", status: "idle" }, T0 + 100, POLICY);
  assert.ok(nudge1.changes.some((c) => c.type === "run_nudge" && c.observation_id === "obs-1"));
  assert.ok(nudge1.changes.some((c) => c.type === "outbox" && c.kind === "send"));

  // Replayed observation_id changes nothing (E9)
  const vAfterNudge = mkView({ runs: [{ ...run, nudges: 1, last_observation_id: "obs-1" }] });
  const replay = apply(vAfterNudge, { type: "RunObserved", run_id: run.id, observation_id: "obs-1", status: "idle" }, T0 + 200, POLICY);
  assert.equal(replay.changes.length, 0);
  assert.equal(replay.reason, "duplicate");

  // Second idle at max_nudges -> failed (no_report) + run_failed entry
  const noReport = apply(vAfterNudge, { type: "RunObserved", run_id: run.id, observation_id: "obs-2", status: "idle" }, T0 + 300, POLICY);
  assert.ok(noReport.changes.some((c) => c.type === "run_state" && c.to === "failed" && c.patch.error_class === "no_report"));
  assert.ok(noReport.changes.some((c) => c.type === "need_open" && c.kind === "run_failed"));

  // RunObserved errored -> failed + run_failed
  const errored = apply(v, { type: "RunObserved", run_id: run.id, observation_id: "obs-e", status: "errored" }, T0 + 100, POLICY);
  assert.ok(errored.changes.some((c) => c.type === "run_state" && c.to === "failed"));
  assert.ok(errored.changes.some((c) => c.type === "need_open" && c.kind === "run_failed"));

  // RunObserved gone -> failed (auto retry, no run_failed)
  const gone = apply(v, { type: "RunObserved", run_id: run.id, observation_id: "obs-g", status: "gone" }, T0 + 100, POLICY);
  assert.ok(gone.changes.some((c) => c.type === "run_state" && c.to === "failed" && c.patch.error_class === "gone"));
  assert.ok(!gone.changes.some((c) => c.type === "need_open" && c.kind === "run_failed"));

  // CancelConfirmed without cancel request is refused; with cancel request -> cancelled
  assert.equal(apply(v, { type: "CancelConfirmed", run_id: run.id }, T0 + 100, POLICY).reason, "no_cancel_requested");
  const vCancelling = mkView({ runs: [{ ...run, cancel_requested_at: T0 + 50, deadline_at: T0 + 50 + POLICY.deadlines.cancel }] });
  const cancelled = apply(vCancelling, { type: "CancelConfirmed", run_id: run.id }, T0 + 100, POLICY);
  assert.ok(cancelled.changes.some((c) => c.type === "run_state" && c.to === "cancelled"));

  // DeadlinePassed in running -> run_overdue + new running deadline
  const overdue = apply(v, { type: "DeadlinePassed", run_id: run.id, deadline_at: run.deadline_at! }, run.deadline_at!, POLICY);
  assert.ok(overdue.changes.some((c) => c.type === "need_open" && c.kind === "run_overdue"));
  assert.ok(overdue.changes.some((c) => c.type === "run_set" && c.patch.deadline_at === run.deadline_at! + POLICY.deadlines.running.work));

  // DeadlinePassed while cancelling -> cancel_unclear + new cancel deadline.
  const cancelLate = apply(vCancelling, { type: "DeadlinePassed", run_id: run.id, deadline_at: T0 + 50 + POLICY.deadlines.cancel }, T0 + 50 + POLICY.deadlines.cancel, POLICY);
  assert.ok(cancelLate.changes.some((c) => c.type === "need_open" && c.kind === "cancel_unclear"));
});

test("section 4: closed runs (succeeded, failed, cancelled) ignore every run fact and produce no due facts", () => {
  for (const state of ["succeeded", "failed", "cancelled"] as const) {
    const run = mkRun({ state, deadline_at: null });
    const v = mkView({ runs: [run] });
    const facts: Fact[] = [
      { type: "StartSending", run_id: run.id },
      { type: "StartConfirmed", run_id: run.id, external_ref: "a" },
      { type: "StartRefused", run_id: run.id, error_class: "transient" },
      { type: "StartUnclear", run_id: run.id },
      { type: "LookupFound", run_id: run.id, external_ref: "a", status: "active" },
      { type: "LookupNotFound", run_id: run.id },
      { type: "RunObserved", run_id: run.id, observation_id: "o1", status: "gone" },
      { type: "CancelConfirmed", run_id: run.id },
      { type: "DeadlinePassed", run_id: run.id, deadline_at: T0 },
      reportFact(run, { pr_number: 1, head_sha: SHA1, summary: "x" }),
    ];
    for (const fact of facts) {
      const res = apply(v, fact, T0, POLICY);
      assert.equal(res.changes.length, 0, `${fact.type} changed closed run (${state})`);
      assert.equal(res.reason, "late");
    }
    assert.deepEqual(due([{ id: run.id, state, deadline_at: T0 - 1 }], T0), []);
  }
});

// ============================================================================================================
// Section 5: Card stages table
// ============================================================================================================

test("section 5: up_next wants work when in running batch with done dependencies; first Granted moves to working", () => {
  // Blocked by open dependency
  const vDep = mkView({
    card: mkCard({ stage: "up_next" }),
    dependencies: [{ card_id: 2, stage: "working" }],
    membership: mkMember({ state: "queued" }),
  });
  const wDep = want(vDep, POLICY);
  assert.equal(wDep.need, "work");
  assert.equal(wDep.blocked, "dependency_open");

  // Dependency done -> wants work unblocked
  const vReady = mkView({
    card: mkCard({ stage: "up_next" }),
    dependencies: [{ card_id: 2, stage: "done" }],
    membership: mkMember({ state: "queued" }),
  });
  const wReady = want(vReady, POLICY);
  assert.equal(wReady.need, "work");
  assert.equal(wReady.blocked, null);
  assert.equal(wReady.run!.attempt, 1);

  // Granted moves up_next -> working and membership queued -> active
  const { launch_key } = wReady.run!;
  const res = apply(
    vReady,
    {
      type: "Granted",
      card_id: 1,
      batch_id: 1,
      kind: "work",
      attempt: 1,
      launch_key,
      parent_run_id: null,
      host_id: 1,
      slot_id: 1,
      agent_ref: null,
      runtime: "default",
      model: "default",
      effort: "default",
    },
    T0,
    POLICY,
  );
  assert.ok(res.changes.some((c) => c.type === "run_reserve" && c.kind === "work"));
  assert.ok(res.changes.some((c) => c.type === "card_stage" && c.from === "up_next" && c.to === "working"));
  assert.ok(res.changes.some((c) => c.type === "member_state" && c.from === "queued" && c.to === "active"));
});

test("section 5: working wants retry if no open run; work report with PR and head waits for independent verification", () => {
  const failedWork = mkRun({ id: 10, kind: "work", attempt: 1, state: "failed", deadline_at: null, error_class: "gone" });
  const vRetry = mkView({ card: mkCard({ stage: "working" }), runs: [failedWork] });
  const wRetry = want(vRetry, POLICY);
  assert.equal(wRetry.need, "work");
  assert.equal(wRetry.blocked, null);
  assert.equal(wRetry.run!.attempt, 2);

  const activeWork = mkRun({ id: 11, kind: "work", attempt: 2, state: "running" });
  const vRun = mkView({ card: mkCard({ stage: "working" }), runs: [failedWork, activeWork] });
  const res = apply(
    vRun,
    reportFact(activeWork, { pr_number: 77, head_sha: SHA1, summary: "implemented" }),
    T0,
    POLICY,
  );
  assert.ok(res.changes.some((c) => c.type === "card_publication" && c.run_id === activeWork.id));
  assert.ok(!res.changes.some((c) => c.type === "card_stage" || c.type === "card_pr"));
});

test("section 5: review approves current head -> merge + ready_to_merge; stale commit does not move (E17); changes -> fix (or fix_rounds_used)", () => {
  const workRun = mkRun({ id: 10, kind: "work", host_id: 1, external_ref: "w-1", state: "succeeded", deadline_at: null, head_sha: SHA1 });
  const vWant = mkView({ card: mkCard({ stage: "review", pr_number: 77, head_sha: SHA1 }), runs: [workRun] });
  const w = want(vWant, POLICY);
  assert.equal(w.need, "review");
  assert.equal(w.blocked, null);
  assert.equal(w.run!.exclude_host_id, 1);

  const revRun = mkRun({ id: 11, kind: "review", host_id: 2, slot_id: 4, state: "running", base_sha: SHA1 });
  const vRev = mkView({ card: mkCard({ stage: "review", pr_number: 77, head_sha: SHA1 }), runs: [workRun, revRun] });

  // A verdict for the sent head is stale once the PR moves.
  const stale = apply({ ...vRev, card: mkCard({ stage: "review", pr_number: 77, head_sha: SHA2 }) },
    reportFact(revRun, { verdict: "approve", reviewed_sha: SHA1, findings: [] }), T0, POLICY);
  assert.ok(stale.changes.some((c) => c.type === "run_state" && c.to === "succeeded"));
  assert.ok(!stale.changes.some((c) => c.type === "card_stage"));

  // Current head approval -> merge + ready_to_merge
  const approved = apply(vRev, reportFact(revRun, { verdict: "approve", reviewed_sha: SHA1, findings: [] }), T0, POLICY);
  assert.ok(approved.changes.some((c) => c.type === "card_stage" && c.from === "review" && c.to === "merge"));
  assert.ok(approved.changes.some((c) => c.type === "need_open" && c.kind === "ready_to_merge"));

  // Current head changes -> fix + finding_add
  const changes = apply(
    vRev,
    reportFact(revRun, { verdict: "changes", reviewed_sha: SHA1, findings: [{ severity: "major", title: "Handle null", location: "a.ts:5" }] }),
    T0,
    POLICY,
  );
  assert.ok(changes.changes.some((c) => c.type === "finding_add" && c.title === "Handle null"));
  assert.ok(changes.changes.some((c) => c.type === "card_stage" && c.from === "review" && c.to === "fix"));

  // When max_fix_rounds is exhausted, changes -> fix + opens fix_rounds_used
  const smallFixPolicy: Policy = { ...POLICY, max_fix_rounds: 1 };
  const priorFix = mkRun({ id: 12, kind: "fix", attempt: 1, host_id: 1, state: "succeeded", deadline_at: null, base_sha: SHA1, head_sha: SHA2 });
  const revRun2 = mkRun({ id: 13, kind: "review", attempt: 2, host_id: 2, state: "running", base_sha: SHA2 });
  const vMaxFix = mkView({ card: mkCard({ stage: "review", pr_number: 77, head_sha: SHA2 }), runs: [workRun, priorFix, revRun2] });
  const exhausted = apply(
    vMaxFix,
    reportFact(revRun2, { verdict: "changes", reviewed_sha: SHA2, findings: [{ severity: "minor", title: "More" }] }),
    T0,
    smallFixPolicy,
  );
  assert.ok(exhausted.changes.some((c) => c.type === "need_open" && c.kind === "fix_rounds_used"));
});

test("section 5: fix targets worker agent with open findings; new head moves to review, same head stays in fix", () => {
  const workRun = mkRun({ id: 10, kind: "work", host_id: 1, external_ref: "agent-w1", state: "succeeded", deadline_at: null, head_sha: SHA1 });
  const finding: FindingInfo = { id: 30, run_id: 11, severity: "major", title: "Bug", location: "x.ts:1", fixed_by_run_id: null };
  const vWant = mkView({ card: mkCard({ stage: "fix", pr_number: 77, head_sha: SHA1 }), runs: [workRun], findings: [finding] });
  const w = want(vWant, POLICY);
  assert.equal(w.need, "fix");
  assert.equal(w.blocked, null);
  assert.equal(w.run!.parent_run_id, workRun.id);
  assert.equal(w.run!.agent_host_id, 1);
  assert.equal(w.run!.agent_ref, "agent-w1");
  assert.deepEqual(w.run!.findings, [30]);

  const fixRun = mkRun({ id: 12, kind: "fix", parent_run_id: workRun.id, host_id: 1, state: "running", base_sha: SHA1 });
  const vFix = mkView({ card: mkCard({ stage: "fix", pr_number: 77, head_sha: SHA1 }), runs: [workRun, fixRun], findings: [finding] });

  // Same head commit does NOT move to review
  const sameHead = apply(vFix, reportFact(fixRun, { head_sha: SHA1, addressed: [30] }), T0, POLICY);
  assert.ok(sameHead.changes.some((c) => c.type === "run_state" && c.to === "succeeded"));
  assert.ok(!sameHead.changes.some((c) => c.type === "card_stage"));
  assert.ok(!sameHead.changes.some((c) => c.type === "finding_fixed"));
  const storedSameHead = mkView({
    ...vFix,
    card: mkCard({ stage: "fix", pr_number: 77, head_sha: SHA1, publication_run_id: fixRun.id, publication_deadline_at: T0 + 100 }),
    runs: [workRun, { ...fixRun, state: "succeeded", head_sha: SHA1, result: { head_sha: SHA1, addressed: [30] } }],
  });
  const sameHeadObservation = apply(storedSameHead, { type: "PullRequestObserved", card_id: storedSameHead.card!.id,
    state: "open", number: 77, head_sha: SHA1 }, T0, POLICY);
  assert.ok(!sameHeadObservation.changes.some((c) => c.type === "finding_fixed" || c.type === "card_stage"));

  const pending = apply(vFix, reportFact(fixRun, { head_sha: SHA2, addressed: [30] }), T0, POLICY);
  assert.ok(pending.changes.some((c) => c.type === "card_publication" && c.run_id === fixRun.id));
  assert.ok(!pending.changes.some((c) => c.type === "card_stage" || c.type === "finding_fixed"));

  const observed = mkView({ ...vFix, card: mkCard({ stage: "fix", pr_number: 77, head_sha: SHA2 }) });
  const newHead = apply(observed, reportFact(fixRun, { head_sha: SHA2, addressed: [30] }), T0, POLICY);
  assert.ok(newHead.changes.some((c) => c.type === "finding_fixed" && c.finding_id === 30 && c.fix_run_id === fixRun.id));
  assert.ok(newHead.changes.some((c) => c.type === "card_stage" && c.from === "fix" && c.to === "review"));
});

test("section 5: gate is skipped in slice 1; merge moves on merged -> done, head changed -> review, send_back -> fix; done/dropped are final", () => {
  // gate: slice 1 wants nothing
  const wGate = want(mkView({ card: mkCard({ stage: "gate" }) }), POLICY);
  assert.equal(wGate.need, "nothing");

  // merge
  const revRun = mkRun({ id: 11, kind: "review", host_id: 2, state: "succeeded", deadline_at: null, head_sha: SHA1 });
  const readyNeed = mkNeed({ id: 50, kind: "ready_to_merge" });
  const vMerge = mkView({
    card: mkCard({ stage: "merge", hold: "owner", hold_reason: "ready_to_merge", pr_number: 77, head_sha: SHA1 }),
    runs: [revRun],
    needs: [readyNeed],
  });
  assert.equal(want(vMerge, POLICY).need, "owner");

  // PR merged -> done + resolves ready_to_merge + finishes membership & batch
  const merged = apply(vMerge, { type: "PullRequestObserved", card_id: 1, number: 77, state: "merged", head_sha: SHA1 }, T0, POLICY);
  assert.ok(merged.changes.some((c) => c.type === "card_stage" && c.from === "merge" && c.to === "done"));
  assert.ok(merged.changes.some((c) => c.type === "need_resolve" && c.need_id === 50 && c.resolution === "merged"));
  assert.ok(merged.changes.some((c) => c.type === "member_state" && c.to === "finished"));
  assert.ok(merged.changes.some((c) => c.type === "batch_state" && c.to === "done"));

  // PR head changed -> review + resolves ready_to_merge
  const headMoved = apply(vMerge, { type: "PullRequestObserved", card_id: 1, number: 77, state: "open", head_sha: SHA2 }, T0, POLICY);
  assert.ok(headMoved.changes.some((c) => c.type === "card_stage" && c.from === "merge" && c.to === "review"));
  assert.ok(headMoved.changes.some((c) => c.type === "need_resolve" && c.need_id === 50 && c.resolution === "head_changed"));

  // Owner send_back -> finding added + moves to fix
  const decision: Fact = { type: "OwnerDecision", need_id: 50, option: "send_back",
    pull_request: { number: 77, headSha: SHA1 }, note: "Rename helper", user_id: 7 };
  const missing = { ...vMerge, card: { ...vMerge.card!, task_pull_request: JSON.stringify([77, "missing", null]) } };
  assert.deepEqual(apply(missing, decision, T0, POLICY), { reason: "pull_request_changed", changes: [] });
  const sentBack = apply(vMerge, decision, T0, POLICY);
  assert.ok(sentBack.changes.some((c) => c.type === "finding_add" && c.title === "Rename helper"));
  assert.ok(sentBack.changes.some((c) => c.type === "card_stage" && c.from === "merge" && c.to === "fix"));

  // done and dropped are final
  for (const finalStage of ["done", "dropped"] as const) {
    const vFinal = mkView({ card: mkCard({ stage: finalStage }), membership: null, batch: null });
    assert.equal(want(vFinal, POLICY).need, "nothing");
    assert.equal(apply(vFinal, { type: "PullRequestObserved", card_id: 1, number: 77, state: "merged", head_sha: SHA1 }, T0, POLICY).reason, "card_final");
    assert.equal(apply(vFinal, { type: "TaskChanged", card_id: 1, closed: true }, T0, POLICY).reason, "card_final");
  }

  // PR merged while a run is open: card moves to done and requests cancel, membership stays active until run closes (E15)
  const openRun = mkRun({ id: 20, kind: "review", state: "running" });
  const vOpen = mkView({ card: mkCard({ stage: "review", pr_number: 77, head_sha: SHA1 }), runs: [openRun] });
  const mergedWhileOpen = apply(vOpen, { type: "PullRequestObserved", card_id: 1, number: 77, state: "merged", head_sha: SHA1 }, T0, POLICY);
  assert.ok(mergedWhileOpen.changes.some((c) => c.type === "card_stage" && c.to === "done"));
  assert.ok(mergedWhileOpen.changes.some((c) => c.type === "outbox" && c.kind === "cancel"));
  assert.ok(!mergedWhileOpen.changes.some((c) => c.type === "member_state" && c.to === "finished"), "membership must wait for open run to close");
  assert.ok(!mergedWhileOpen.changes.some((c) => c.type === "batch_state" && c.to === "done"), "batch must not be done while run is open");
});

// ============================================================================================================
// Section 5: All 11 "needs you" entries table
// ============================================================================================================

test("section 5: every 'needs you' entry kind opens with recommended option first and handles all options", () => {
  // 1. ready_to_merge
  assert.deepEqual(NEED_OPTIONS.ready_to_merge, ["merge_on_github", "send_back"]);
  const readyNeed = mkNeed({ id: 1, kind: "ready_to_merge" });
  assert.equal(
    apply(mkView({ card: mkCard({ stage: "merge", hold: "owner" }), needs: [readyNeed] }), { type: "OwnerDecision", need_id: 1, option: "merge_on_github", user_id: 1 }, T0, POLICY).reason,
    "link_option",
  );

  // 2. run_overdue
  assert.deepEqual(NEED_OPTIONS.run_overdue, ["wait_longer", "cancel_retry", "cancel_hold"]);
  const running = mkRun({ id: 10, state: "running", deadline_at: T0 + 1000 });
  const vOverdue = mkView({ card: mkCard({ hold: "owner" }), runs: [running], needs: [mkNeed({ id: 2, kind: "run_overdue" })] });
  assert.ok(apply(vOverdue, { type: "OwnerDecision", need_id: 2, option: "wait_longer", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "run_set" && c.patch.deadline_at === T0 + POLICY.deadlines.running.work));
  assert.ok(apply(vOverdue, { type: "OwnerDecision", need_id: 2, option: "cancel_retry", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "outbox" && c.kind === "cancel"));
  const cHold = apply(vOverdue, { type: "OwnerDecision", need_id: 2, option: "cancel_hold", user_id: 1 }, T0, POLICY);
  assert.ok(cHold.changes.some((c) => c.type === "outbox" && c.kind === "cancel"));
  assert.ok(cHold.changes.some((c) => c.type === "card_hold" && c.hold === "blocked"));

  // 3. start_unclear
  assert.deepEqual(NEED_OPTIONS.start_unclear, ["look_again", "confirm_missing", "hold"]);
  const unk = mkRun({ id: 11, state: "unknown", deadline_at: T0 + 1000 });
  const vUnk = mkView({ card: mkCard({ hold: "owner" }), runs: [unk], needs: [mkNeed({ id: 3, kind: "start_unclear" })] });
  assert.ok(apply(vUnk, { type: "OwnerDecision", need_id: 3, option: "look_again", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "run_set" && c.patch.deadline_at === T0 + POLICY.deadlines.unknown));
  assert.ok(apply(vUnk, { type: "OwnerDecision", need_id: 3, option: "confirm_missing", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "run_state" && c.to === "failed" && c.patch.error_class === "not_found"));
  assert.ok(apply(vUnk, { type: "OwnerDecision", need_id: 3, option: "hold", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_hold" && c.hold === "blocked"));

  // 4. cancel_unclear
  assert.deepEqual(NEED_OPTIONS.cancel_unclear, ["look_again", "treat_as_gone"]);
  const cancelling = mkRun({ id: 12, state: "running", cancel_requested_at: T0 - 100, deadline_at: T0 + 100 });
  const vCancel = mkView({ card: mkCard({ hold: "owner" }), runs: [cancelling], needs: [mkNeed({ id: 4, kind: "cancel_unclear" })] });
  assert.ok(apply(vCancel, { type: "OwnerDecision", need_id: 4, option: "look_again", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "run_set" && c.patch.deadline_at === T0 + POLICY.deadlines.cancel));
  assert.ok(apply(vCancel, { type: "OwnerDecision", need_id: 4, option: "treat_as_gone", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "run_state" && c.to === "cancelled"));

  // 5. run_failed
  assert.deepEqual(NEED_OPTIONS.run_failed, ["retry", "hold", "drop"]);
  const failed = mkRun({ id: 13, state: "failed", deadline_at: null });
  const vFailed = mkView({ card: mkCard({ hold: "owner" }), runs: [failed], needs: [mkNeed({ id: 5, kind: "run_failed" })] });
  assert.ok(apply(vFailed, { type: "OwnerDecision", need_id: 5, option: "retry", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_hold" && c.hold === "none"));
  assert.ok(apply(vFailed, { type: "OwnerDecision", need_id: 5, option: "hold", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_hold" && c.hold === "blocked"));
  assert.ok(apply(vFailed, { type: "OwnerDecision", need_id: 5, option: "drop", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_stage" && c.to === "dropped"));

  // 6. attempts_used
  assert.deepEqual(NEED_OPTIONS.attempts_used, ["one_more", "hold", "drop"]);
  const rA1 = mkRun({ id: 14, attempt: 1, state: "failed", deadline_at: null });
  const rA2 = mkRun({ id: 15, attempt: 2, state: "starting" });
  const hitMax = apply(mkView({ runs: [rA1, rA2] }), { type: "StartRefused", run_id: 15, error_class: "transient" }, T0, POLICY);
  assert.ok(hitMax.changes.some((c) => c.type === "need_open" && c.kind === "attempts_used"));
  const vAttempts = mkView({ card: mkCard({ hold: "owner" }), runs: [rA1, { ...rA2, state: "failed", deadline_at: null }], needs: [mkNeed({ id: 6, kind: "attempts_used" })] });
  assert.ok(apply(vAttempts, { type: "OwnerDecision", need_id: 6, option: "one_more", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_hold" && c.hold === "none"));
  assert.ok(apply(vAttempts, { type: "OwnerDecision", need_id: 6, option: "drop", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_stage" && c.to === "dropped"));

  // 7. fix_rounds_used
  assert.deepEqual(NEED_OPTIONS.fix_rounds_used, ["one_more", "hold", "drop"]);
  const vFixMax = mkView({ card: mkCard({ stage: "fix", hold: "owner", pr_number: 77, head_sha: SHA1 }), needs: [mkNeed({ id: 7, kind: "fix_rounds_used" })] });
  assert.ok(apply(vFixMax, { type: "OwnerDecision", need_id: 7, option: "one_more", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_hold" && c.hold === "none"));
  assert.ok(apply(vFixMax, { type: "OwnerDecision", need_id: 7, option: "hold", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_hold" && c.hold === "blocked"));

  // 8. pr_closed
  assert.deepEqual(NEED_OPTIONS.pr_closed, ["drop", "continue_new_pr"]);
  const prClosed = apply(mkView({ card: mkCard({ stage: "review", pr_number: 77, head_sha: SHA1 }) }), { type: "PullRequestObserved", card_id: 1, number: 77, state: "closed", head_sha: SHA1 }, T0, POLICY);
  assert.ok(prClosed.changes.some((c) => c.type === "need_open" && c.kind === "pr_closed"));
  const vPrClosed = mkView({ card: mkCard({ stage: "review", hold: "owner", pr_number: 77, head_sha: SHA1 }), needs: [mkNeed({ id: 8, kind: "pr_closed" })] });
  assert.ok(apply(vPrClosed, { type: "OwnerDecision", need_id: 8, option: "continue_new_pr", pull_request: { number: 77, headSha: SHA1 }, user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_pr" && c.pr_number === null && c.head_sha === SHA1));
  assert.ok(apply(vPrClosed, { type: "OwnerDecision", need_id: 8, option: "drop", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_stage" && c.to === "dropped"));

  // 9. blocked (dropped dependency or cycle)
  assert.deepEqual(NEED_OPTIONS.blocked, ["remove_dependency", "drop"]);
  const droppedDep = apply(
    mkView({ card: mkCard({ stage: "up_next" }), dependencies: [{ card_id: 2, stage: "working" }] }),
    { type: "TaskChanged", card_id: 1, closed: false, dependencies: [{ card_id: 2, stage: "dropped" }] },
    T0,
    POLICY,
  );
  assert.ok(droppedDep.changes.some((c) => c.type === "need_open" && c.kind === "blocked"));
  const cycleDep = apply(
    mkView({ card: mkCard({ stage: "up_next" }) }),
    { type: "TaskChanged", card_id: 1, closed: false, dependencies: [{ card_id: 2, stage: "up_next", cycle: true }] },
    T0,
    POLICY,
  );
  assert.ok(cycleDep.changes.some((c) => c.type === "need_open" && c.kind === "blocked"));
  assert.ok(!cycleDep.changes.some((c) => c.type === "dependency_add"), "cycle dependency must not be stored");
  const vBlocked = mkView({ card: mkCard({ stage: "up_next", hold: "owner" }), dependencies: [{ card_id: 2, stage: "dropped" }], needs: [mkNeed({ id: 9, kind: "blocked", dependency_ids: [2] })] });
  assert.ok(apply(vBlocked, { type: "OwnerDecision", need_id: 9, option: "remove_dependency", user_id: 1 }, T0, POLICY).changes.some((c) => c.type === "card_hold" && c.hold === "none"));
  // An entry that names no dependency waives none: the dropped dependency asks again.
  const vUnnamed = mkView({ ...vBlocked, needs: [mkNeed({ id: 9, kind: "blocked" })] });
  const unnamed = apply(vUnnamed, { type: "OwnerDecision", need_id: 9, option: "remove_dependency", user_id: 1 }, T0, POLICY).changes;
  assert.ok(!unnamed.some((c) => c.type === "dependency_waive") && unnamed.some((c) => c.type === "need_open" && c.kind === "blocked"));

  // 10. cannot_place
  assert.deepEqual(NEED_OPTIONS.cannot_place, ["change_settings", "hold"]);
  const vWantWork = mkView({ card: mkCard({ stage: "up_next" }), membership: mkMember({ state: "queued" }) });
  const cp = apply(vWantWork, { type: "CannotPlace", card_id: 1, kind: "work", reason: "no_slot_of_role" }, T0, POLICY);
  assert.ok(cp.changes.some((c) => c.type === "need_open" && c.kind === "cannot_place"));
  const vCp = mkView({ card: mkCard({ stage: "up_next", hold: "owner" }), needs: [mkNeed({ id: 10, kind: "cannot_place" })] });
  assert.equal(apply(vCp, { type: "OwnerDecision", need_id: 10, option: "change_settings", user_id: 1 }, T0, POLICY).reason, "link_option");
  assert.ok(apply(vCp, { type: "HostChanged", host_id: 1, enabled: true }, T0, POLICY).changes.some((c) => c.type === "need_resolve" && c.need_id === 10 && c.resolution === "host_enabled"));

  // 11. batch_stuck
  assert.deepEqual(NEED_OPTIONS.batch_stuck, ["check_batch", "stop_batch"]);
  const vBatch = mkView({ card: null, membership: null });
  const stuck = apply(vBatch, { type: "BatchStuck", batch_id: 1, cards: [{ card_id: 1, reason: "dependency_open" }] }, T0, POLICY);
  assert.ok(stuck.changes.some((c) => c.type === "need_open" && c.kind === "batch_stuck" && c.batch_id === 1 && c.card_id === null));

  // Deduplication: a second cause of the same open entry kind adds nothing
  const dup = apply({ ...vPrClosed, card: { ...vPrClosed.card!, task_pull_request: JSON.stringify([77, "closed", SHA1]), waiting_on: "owner" } }, { type: "PullRequestObserved", card_id: 1, number: 77, state: "closed", head_sha: SHA1 }, T0, POLICY);
  assert.equal(dup.changes.length, 0);
});

// ============================================================================================================
// Section 6: Scheduler (assign)
// ============================================================================================================

function mkWant(overrides: Partial<Want> & { card_id: number; need: Want["need"] }): Want {
  const kind = overrides.need === "work" || overrides.need === "review" || overrides.need === "fix" ? overrides.need : null;
  const launch = kind === null ? "" : launchKey(POLICY.installation_id, overrides.card_id, kind, 1);
  return {
    batch_id: 1,
    position: 0,
    order_key: 0,
    blocked: null,
    on: "slot",
    run:
      kind === null
        ? null
        : {
            kind,
            attempt: 1,
            launch_key: launch,
            parent_run_id: null,
            base_sha: kind === "work" ? null : SHA1,
            agent_host_id: null,
            agent_ref: null,
            exclude_host_id: null,
            findings: [],
          },
    ...overrides,
  };
}

function mkSlot(id: number, hostId: number, hostName: string, role: SlotInfo["role"], hostEnabled = true, runId: number | null = null): SlotInfo {
  return { id, host_id: hostId, host_name: hostName, host_enabled: hostEnabled, role, run_id: runId };
}

function mkBatchLoad(overrides: Partial<BatchLoad> = {}): BatchLoad {
  return { id: 1, state: "running", parallel_limit: 2, open_runs: 0, unfinished: 2, open_needs: 0, ...overrides };
}

test("section 6: grant conditions 1-6 (batch state, hold, parallel_limit, role/enabled, review other server, fix agent server)", () => {
  const slots = [
    mkSlot(1, 1, "alpha", "worker"),
    mkSlot(2, 1, "alpha", "reviewer"),
    mkSlot(3, 2, "beta", "worker"),
    mkSlot(4, 2, "beta", "reviewer"),
  ];

  // Condition 1: paused/draft batches get no grants
  const paused = assign([mkWant({ card_id: 1, need: "work" })], slots, [mkBatchLoad({ state: "paused" })], POLICY);
  assert.equal(paused.grants.length, 0);
  assert.equal(paused.waits[0]!.reason, "batch_paused");

  // Condition 2: held card (blocked in want) is never granted
  const held = assign([mkWant({ card_id: 1, need: "work", blocked: "held", on: "owner" })], slots, [mkBatchLoad()], POLICY);
  assert.equal(held.grants.length, 0);

  // Condition 3: batch parallel_limit counts open_runs (including unknown)
  const atLimit = assign([mkWant({ card_id: 1, need: "work" })], slots, [mkBatchLoad({ parallel_limit: 1, open_runs: 1 })], POLICY);
  assert.equal(atLimit.grants.length, 0);
  assert.equal(atLimit.waits[0]!.reason, "batch_limit");

  // Condition 4: disabled server skipped; role matched (reviewer for review, worker for work/fix)
  const oneDisabled = [mkSlot(1, 1, "alpha", "worker", false), mkSlot(3, 2, "beta", "worker", true)];
  const onBeta = assign([mkWant({ card_id: 1, need: "work" })], oneDisabled, [mkBatchLoad()], POLICY);
  assert.equal(onBeta.grants[0]!.host_id, 2);

  // Condition 5: review excludes latest worker/fix server (E5)
  const revWant = mkWant({
    card_id: 1,
    need: "review",
    run: { kind: "review", attempt: 1, launch_key: launchKey("inst", 1, "review", 1), parent_run_id: null, base_sha: SHA1, agent_host_id: null, agent_ref: null, exclude_host_id: 1, findings: [] },
  });
  const revRes = assign([revWant], slots, [mkBatchLoad()], POLICY);
  assert.equal(revRes.grants[0]!.host_id, 2);
  // If beta reviewer slot is busy while alpha reviewer slot is free -> waits with reviewer_server_excluded (not impossible)
  const betaBusy = [mkSlot(2, 1, "alpha", "reviewer"), mkSlot(4, 2, "beta", "reviewer", true, 99)];
  const revBusy = assign([revWant], betaBusy, [mkBatchLoad()], POLICY);
  assert.equal(revBusy.grants.length, 0);
  assert.equal(revBusy.impossible.length, 0);
  assert.equal(revBusy.waits[0]!.reason, "reviewer_server_excluded");

  // Condition 6: fix prefers worker's agent server; busy -> fix_server_busy; disabled -> falls back to new agent
  const fixWant = mkWant({
    card_id: 1,
    need: "fix",
    run: { kind: "fix", attempt: 1, launch_key: launchKey("inst", 1, "fix", 1), parent_run_id: 10, base_sha: SHA1, agent_host_id: 2, agent_ref: "agent-10", exclude_host_id: null, findings: [1] },
  });
  const fixOnAgent = assign([fixWant], slots, [mkBatchLoad()], POLICY);
  assert.equal(fixOnAgent.grants[0]!.host_id, 2);
  assert.equal(fixOnAgent.grants[0]!.agent_ref, "agent-10");

  const agentBusy = [mkSlot(1, 1, "alpha", "worker"), mkSlot(3, 2, "beta", "worker", true, 99)];
  const fixWaits = assign([fixWant], agentBusy, [mkBatchLoad()], POLICY);
  assert.equal(fixWaits.grants.length, 0);
  assert.equal(fixWaits.waits[0]!.reason, "fix_server_busy");

  const agentDisabled = [mkSlot(1, 1, "alpha", "worker"), mkSlot(3, 2, "beta", "worker", false)];
  const fixFallback = assign([fixWant], agentDisabled, [mkBatchLoad()], POLICY);
  assert.equal(fixFallback.grants[0]!.host_id, 1);
  assert.equal(fixFallback.grants[0]!.agent_ref, null);
});

test("section 6: priority order (fix > review > work; position > order_key > card_id; server free slots > name) & results", () => {
  const customPolicy: Policy = {
    ...POLICY,
    routing: {
      work: { runtime: "rt-w", model: "m-w", effort: "low" },
      review: { runtime: "rt-r", model: "m-r", effort: "high" },
      fix: { runtime: "rt-f", model: "m-f", effort: "medium" },
    },
  };
  const slots = [
    mkSlot(1, 1, "zeta", "worker"),
    mkSlot(2, 2, "alpha", "worker"),
    mkSlot(3, 2, "alpha", "worker"),
    mkSlot(4, 1, "zeta", "reviewer"),
  ];

  // Priority 1: fix beats review beats work under parallel_limit=1 (E7)
  const wWork = mkWant({ card_id: 1, position: 0, need: "work" });
  const wRev = mkWant({ card_id: 2, position: 1, need: "review" });
  const wFix = mkWant({ card_id: 3, position: 2, need: "fix" });
  const p1 = assign([wWork, wRev, wFix], slots, [mkBatchLoad({ parallel_limit: 1 })], customPolicy);
  assert.equal(p1.grants.length, 1);
  assert.equal(p1.grants[0]!.card_id, 3);
  assert.equal(p1.grants[0]!.kind, "fix");
  assert.equal(p1.grants[0]!.runtime, "rt-f");
  assert.equal(p1.grants[0]!.model, "m-f");
  assert.equal(p1.grants[0]!.effort, "medium");
  // Server selection: alpha has 2 free worker slots > zeta's 1
  assert.equal(p1.grants[0]!.host_id, 2);

  // Priority 2: tie-break by position, then order_key, then card_id; server tie-break by name
  const equalSlots = [mkSlot(1, 1, "zeta", "worker"), mkSlot(2, 2, "alpha", "worker")];
  const tie = assign(
    [
      mkWant({ card_id: 10, position: 1, order_key: 0, need: "work" }),
      mkWant({ card_id: 20, position: 0, order_key: 5, need: "work" }),
      mkWant({ card_id: 30, position: 0, order_key: 2, need: "work" }),
      mkWant({ card_id: 25, position: 0, order_key: 2, need: "work" }),
    ],
    equalSlots,
    [mkBatchLoad({ parallel_limit: 1 })],
    POLICY,
  );
  assert.equal(tie.grants[0]!.card_id, 25);
  assert.equal(tie.grants[0]!.host_id, 2, "equal free slots break ties by host name (alpha < zeta)");

  // One grant per card per pass even if duplicate wants appear (E1)
  const dupCard = assign([mkWant({ card_id: 1, need: "work" }), mkWant({ card_id: 1, need: "work" })], equalSlots, [mkBatchLoad({ parallel_limit: 2 })], POLICY);
  assert.equal(dupCard.grants.length, 1);

  // Impossible wants: no_slot_of_role vs only_excluded_server
  const noRole = assign([mkWant({ card_id: 1, need: "review" })], [mkSlot(1, 1, "alpha", "worker")], [mkBatchLoad()], POLICY);
  assert.deepEqual(noRole.impossible, [{ type: "CannotPlace", card_id: 1, kind: "review", reason: "no_slot_of_role" }]);

  const onlyExcluded = assign(
    [
      mkWant({
        card_id: 1,
        need: "review",
        run: { kind: "review", attempt: 1, launch_key: launchKey("inst", 1, "review", 1), parent_run_id: null, base_sha: SHA1, agent_host_id: null, agent_ref: null, exclude_host_id: 1, findings: [] },
      }),
    ],
    [mkSlot(2, 1, "alpha", "reviewer")],
    [mkBatchLoad()],
    POLICY,
  );
  assert.deepEqual(onlyExcluded.impossible, [{ type: "CannotPlace", card_id: 1, kind: "review", reason: "only_excluded_server" }]);

  // Stuck batch: running, unfinished > 0, open_runs === 0, open_needs === 0, no grantable/impossible wants
  const stuckRes = assign(
    [mkWant({ card_id: 1, need: "work", blocked: "dependency_open", on: "dependency" })],
    equalSlots,
    [mkBatchLoad({ unfinished: 1, open_runs: 0, open_needs: 0 })],
    POLICY,
  );
  assert.deepEqual(stuckRes.stuck, [{ type: "BatchStuck", batch_id: 1, cards: [{ card_id: 1, reason: "dependency_open" }] }]);
});

// ============================================================================================================
// Focused rule checks: E8, E9, E18
// ============================================================================================================

test("E8: apply, want, assign, and due return identical output when input lists are shuffled", () => {
  const runs: RunInfo[] = [
    mkRun({ id: 1, kind: "work", attempt: 1, host_id: 1, external_ref: "a1", state: "succeeded", deadline_at: null, head_sha: SHA1 }),
    mkRun({ id: 2, kind: "review", attempt: 1, host_id: 2, external_ref: "a2", state: "succeeded", deadline_at: null, base_sha: SHA1, head_sha: SHA1 }),
    mkRun({ id: 3, kind: "fix", attempt: 1, host_id: 1, external_ref: "a1", state: "running", deadline_at: T0 + 5000, base_sha: SHA1 }),
  ];
  const findings: FindingInfo[] = [
    { id: 10, run_id: 2, severity: "major", title: "A", location: null, fixed_by_run_id: null },
    { id: 11, run_id: 2, severity: "minor", title: "B", location: null, fixed_by_run_id: null },
  ];
  const needs: NeedInfo[] = [
    mkNeed({ id: 50, kind: "run_overdue", resolved_at: T0 - 10, resolution: "wait_longer" }),
    mkNeed({ id: 51, kind: "pr_closed", resolved_at: T0 - 5, resolution: "continue_new_pr" }),
  ];
  const deps = [
    { card_id: 2, stage: "done" as CardStage },
    { card_id: 3, stage: "done" as CardStage },
  ];
  const v1 = mkView({ card: mkCard({ stage: "fix", pr_number: 10, head_sha: SHA1 }), runs, findings, needs, dependencies: deps });
  const v2 = mkView({
    card: mkCard({ stage: "fix", pr_number: 10, head_sha: SHA1 }),
    runs: [...runs].reverse(),
    findings: [...findings].reverse(),
    needs: [...needs].reverse(),
    dependencies: [...deps].reverse(),
  });

  assert.deepEqual(want(v1, POLICY), want(v2, POLICY));
  const fixReport: Fact = { type: "RunReported", card_id: 1, launch_key: runs[2]!.launch_key, result: { head_sha: SHA2, addressed: [11, 10] } };
  assert.deepEqual(apply(v1, fixReport, T0, POLICY), apply(v2, fixReport, T0, POLICY));

  const wants = [mkWant({ card_id: 1, position: 0, need: "work" }), mkWant({ card_id: 2, position: 1, need: "fix" }), mkWant({ card_id: 3, position: 0, need: "review" })];
  const slots = [mkSlot(1, 1, "alpha", "worker"), mkSlot(2, 2, "beta", "worker"), mkSlot(3, 1, "alpha", "reviewer"), mkSlot(4, 2, "beta", "reviewer")];
  const batches = [mkBatchLoad({ id: 1, parallel_limit: 2 }), mkBatchLoad({ id: 2, parallel_limit: 1 })];
  assert.deepEqual(assign(wants, slots, batches, POLICY), assign([...wants].reverse(), [...slots].reverse(), [...batches].reverse(), POLICY));

  const dueRuns: DueRun[] = [
    { id: 3, state: "running", deadline_at: T0 - 10 },
    { id: 1, state: "starting", deadline_at: T0 - 10 },
    { id: 2, state: "unknown", deadline_at: T0 - 50 },
  ];
  assert.deepEqual(due(dueRuns, T0), due([...dueRuns].reverse(), T0));
});

test("E9: applying the same fact twice equals applying it once across fact types", () => {
  const { w, b, c1 } = mkWorld(2);
  w.pass();
  const r1 = [...w.runs.values()][0]!;
  const sequence: Fact[] = [
    { type: "StartSending", run_id: r1.id },
    { type: "StartConfirmed", run_id: r1.id, external_ref: "agent-1" },
    { type: "RunObserved", run_id: r1.id, observation_id: "obs-1", status: "idle" },
    reportFact(r1, { pr_number: 101, head_sha: SHA1, summary: "done" }),
    { type: "PullRequestObserved", card_id: c1, number: 101, state: "open", head_sha: SHA2 },
    { type: "PullRequestObserved", card_id: c1, number: 101, state: "closed", head_sha: SHA2 },
    { type: "BatchCommand", batch_id: b, command: "pause" },
    { type: "BatchCommand", batch_id: b, command: "resume" },
    { type: "PullRequestObserved", card_id: c1, number: 101, state: "merged", head_sha: SHA2 },
  ];
  for (const fact of sequence) {
    const first = w.deliver(fact);
    assert.ok(first.changes.length > 0, `expected first ${fact.type} to apply`);
    const second = w.deliver(fact);
    assert.equal(second.changes.length, 0, `second ${fact.type} must change nothing`);
  }
});

test("E18: due is monotone in now, and apply is independent of now apart from stamped times and deadlines", () => {
  const runs: DueRun[] = [
    { id: 1, state: "reserved", deadline_at: 100 },
    { id: 2, state: "starting", deadline_at: 200 },
    { id: 3, state: "unknown", deadline_at: 200 },
    { id: 4, state: "running", deadline_at: 300 },
    { id: 5, state: "succeeded", deadline_at: 50 },
    { id: 6, state: "running", deadline_at: null },
  ];
  const times = [0, 99, 100, 150, 200, 299, 300, 500];
  for (let i = 0; i < times.length; i++) {
    const early = due(runs, times[i]!);
    for (let j = i; j < times.length; j++) {
      const lateSet = new Set(due(runs, times[j]!).map((f) => `${f.run_id}:${f.deadline_at}`));
      for (const f of early) assert.ok(lateSet.has(`${f.run_id}:${f.deadline_at}`), `due(${times[i]}) not subset of due(${times[j]})`);
    }
  }
  assert.deepEqual(due(runs, 100).map((f) => f.run_id), [1]);
  assert.deepEqual(due(runs, 200).map((f) => f.run_id), [1, 2, 3]);
  assert.deepEqual(due(runs, 300).map((f) => f.run_id), [1, 2, 3, 4]);

  // apply output (stripped of at/deadline_at/cancel_requested_at) is identical for past, present, and future now
  const workRun = mkRun({ id: 10, state: "starting", deadline_at: T0 + 1000 });
  const cases: { view: View; fact: Fact }[] = [
    { view: mkView({ runs: [workRun] }), fact: { type: "StartConfirmed", run_id: 10, external_ref: "a" } },
    { view: mkView({ runs: [workRun] }), fact: { type: "StartUnclear", run_id: 10 } },
    { view: mkView({ runs: [workRun] }), fact: { type: "DeadlinePassed", run_id: 10, deadline_at: workRun.deadline_at! } },
    { view: mkView({ runs: [{ ...workRun, state: "running" }] }), fact: reportFact(workRun, { pr_number: 5, head_sha: SHA3, summary: "s" }) },
    { view: mkView({ card: mkCard({ stage: "review", pr_number: 5, head_sha: SHA3 }) }), fact: { type: "PullRequestObserved", card_id: 1, number: 5, state: "merged", head_sha: SHA3 } },
  ];
  for (const { view, fact } of cases) {
    const base = stripTimes(apply(view, fact, T0, POLICY));
    for (const altNow of [0, T0 - 999_999, T0 + 999_999_999]) {
      assert.deepEqual(stripTimes(apply(view, fact, altNow, POLICY)), base, `${fact.type} depended on now=${altNow}`);
    }
  }
});
