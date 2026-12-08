import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  addCardToBatch, addSlot, all, getCard, getInstallationId, insertBatch, insertCard, insertHost, insertProject,
  openDatabase, reserveRun, setCardPullRequest, setCardStage, setHostRuntimeHealth, transaction, transitionRun,
  updateCardDetails, type Db, type RunRow,
} from "../src/db/index.ts";
import { recordRoutingContext } from "../src/db/routing-evidence.ts";
import { defaultPolicy, type Policy } from "../src/engine/index.ts";
import { DEFECT_FOLLOWUP_MS } from "../src/engine/policy.ts";
import type { InsightsSnapshot } from "../src/insights/contract.ts";
import { readRoutingHistory } from "../src/insights/routing-data.ts";
import { applyFact } from "../src/loop/facts.ts";
import { createConfiguredApp } from "../src/index.ts";
import { FakeT3CodeTransport, type ReportedRoutingSettings, type RuntimeRoutingSettings } from "../src/runtime/index.ts";
import { createApp } from "../src/server/app.ts";
import { readRoutingPreview } from "../src/server/routing-preview.ts";
import { dispatch, ORIGIN, session } from "./support/server-http.ts";

const DAY = 86_400_000;
const monday = Date.UTC(2026, 5, 1);
const wednesday = monday + 2 * DAY;
const workProfile = { runtime: "cli-ssh", model: "codex/worker", effort: "high", speed: "standard" };
const reviewProfile = { runtime: "cli-ssh", model: "claude/reviewer", effort: "medium", speed: "standard" };
const otherReviewer = { ...reviewProfile, model: "claude/other" };
const head = "a".repeat(40);
const earlierHead = "b".repeat(40);

function observe(db: Db, policy: Policy, run: RunRow, effective: RuntimeRoutingSettings, at: number, reference = run.external_ref!) {
  return transaction(db, () => applyFact(db, {
    type: "RunSettingsObserved", run_id: run.id, external_ref: reference, effective,
  }, at, policy, "test"));
}

function fixture(t: TestContext, t3 = false) {
  const db = openDatabase(":memory:");
  const now = () => at;
  let at = monday + DEFECT_FOLLOWUP_MS + 10;
  const admin = session(db, "routing-owner", "admin", at);
  const policy = defaultPolicy(getInstallationId(db));
  const options = { now, origins: [ORIGIN] };
  const encoded = randomBytes(32).toString("base64");
  const workerHosts = new Set<number>();
  const routingProfile = (id: number) => workerHosts.has(id) ? workProfile : undefined;
  const app = t3 ? createConfiguredApp(db, { ...options, createTransport: () => new FakeT3CodeTransport() }, { APP_REPORT_SIGNING_KEY: encoded })
    : createApp(db, { ...options, routingProfile });
  t.after(async () => { await app.close(); db.close(); });
  const project = insertProject(db, { name: "routing", repo: "example/routing" }, monday - DAY);
  function host(name: string, role: "worker" | "reviewer") {
    const id = insertHost(db, { name }, monday - DAY, null);
    addSlot(db, id, role, monday - DAY, null);
    setHostRuntimeHealth(db, id, "online", monday - DAY);
    if (role === "worker") workerHosts.add(id);
    return id;
  }
  const worker = host("first", "worker");
  const faster = host("second", "worker");
  const reviewer = host("reviewer", "reviewer");
  function card(number: number, at: number, projectId = project) {
    const source_key = `${number}`;
    return insertCard(db, { project_id: projectId, source_key, title: `Card ${number}`,
      url: `https://github.com/example/routing/issues/${number}`, size: "s", risk: "low",
      task_type: "feature", waiting_on: "slot" }, at, "test");
  }
  const pending = card(99, monday);
  const batch = insertBatch(db, { project_id: project, name: "Next" }, monday);
  addCardToBatch(db, { batch_id: batch, card_id: pending, position: 0 }, monday);

  function run(cardId: number, kind: "work" | "review" | "fix", hostId: number, at: number, options: {
    effective?: RuntimeRoutingSettings | null; number?: number; changes?: true; parent?: number; context?: Policy | null;
  } = {}) {
    const assigned = reserveRun(db, { card_id: cardId, kind, host_id: hostId, deadline_at: at + 60_000,
      base_sha: options.changes || kind === "fix" ? earlierHead : head, review_pr_number: options.number, parent_run_id: options.parent }, at);
    if (options.context !== null) recordRoutingContext(db, assigned, options.context ?? policy);
    transitionRun(db, assigned.id, "starting", at, "test");
    const ref = `fixture-${assigned.id}`;
    const running = transitionRun(db, assigned.id, "running", at, "test", { external_ref: ref });
    if (options.effective !== null) observe(db, policy, running, options.effective ?? (kind === "review" ? reviewProfile : workProfile), at);
    const reported = options.changes ? earlierHead : head;
    return transitionRun(db, assigned.id, "succeeded", at + 1, "test", {
      head_sha: reported,
      result: kind === "review" ? { verdict: options.changes ? "changes" : "approve", findings: [], reviewed_sha: reported } : { head_sha: reported },
    });
  }
  function close(id: number, number: number, poll: number, sourceMerge: number | null = monday) {
    const fact = { type: "PullRequestObserved", card_id: id, number, state: "merged", head_sha: head,
      ...(sourceMerge === null ? {} : { merged_at: sourceMerge }) } as const;
    return transaction(db, () => applyFact(db, fact, poll, policy, "github"));
  }
  function historical(number: number, hostId: number, options: {
    effectiveReviewer?: RuntimeRoutingSettings | null; effectiveWorker?: RuntimeRoutingSettings | null;
    context?: Policy; correction?: true; sourceMerge?: number | null; poll?: number; reviewAt?: number;
  } = {}) {
    const queued = monday - (hostId === worker ? 200_000 : 60_000);
    const id = card(number, queued);
    const work = run(id, "work", hostId, queued + 1, { context: options.context, effective: options.effectiveWorker });
    if (options.correction) {
      const changes = run(id, "review", reviewer, queued + 20, { number, changes: true });
      run(id, "fix", hostId, queued + 30, { parent: work.id, context: options.context });
      assert.ok(changes.result?.includes('"findings":[]'));
    }
    setCardPullRequest(db, id, { pr_number: number, head_sha: head });
    const reviewAt = options.reviewAt ?? queued + 40;
    const approved = run(id, "review", reviewer, reviewAt, { number, effective: options.effectiveReviewer, context: options.context });
    setCardStage(db, id, { stage: "merge", waiting_on: "merge", at: reviewAt + 2, actor: "test" });
    close(id, number, options.poll ?? monday, options.sourceMerge);
    return { id, work, approved };
  }
  function attest(id: number, defects: unknown[] = []) {
    return dispatch(app.handler, `/api/cards/${id}/command`, { ...admin, method: "POST", body: { command: "confirm_defect_followup", defects } });
  }
  async function preview() {
    const response = await dispatch(app.handler, "/api/insights", admin);
    assert.equal(response.statusCode, 200);
    return response.json<InsightsSnapshot>().routing.batches.find(({ name }) => name === "Next")!.cards[0];
  }
  return { db, policy, project, worker, faster, reviewer, host, card, run, historical, close, attest, preview,
    adminId: admin.id, now, routingProfile, setTime: (value: number) => { at = value; } };
}

for (const scenario of ["missing", "conflicting", "different", "work-conflicting", "work-different", "label-cleared", "policy-mismatch"] as const) {
  test(`routing review evidence handles ${scenario} settings or metadata`, async (t) => {
    const f = fixture(t);
    const rows = Array.from({ length: 6 }, (_, i) => f.historical(i + 1, i < 3 ? f.worker : f.faster, {
      effectiveReviewer: scenario === "missing" && i === 0 ? null : scenario === "different" && i >= 3 ? otherReviewer : undefined,
      effectiveWorker: scenario === "work-different" && i === 0 ? { ...workProfile, model: "codex/other" } : undefined,
      context: scenario === "policy-mismatch" && i >= 3 ? { ...f.policy, reviewer_other_server: false } : undefined,
    }));
    if (scenario === "missing" || scenario === "conflicting") rows.push(f.historical(7, f.worker));
    for (const { id } of rows) assert.equal((await f.attest(id)).statusCode, 202);
    if (scenario === "conflicting" || scenario === "work-conflicting") {
      const run = scenario === "conflicting" ? rows[0].approved : rows[0].work;
      observe(f.db, f.policy, run, otherReviewer, monday + 1);
    }
    if (scenario === "label-cleared") {
      const { id } = rows[0];
      const { title, url, size } = getCard(f.db, id)!;
      updateCardDetails(f.db, id, { title, url, size, risk: null, task_type: null });
    }
    const preview = await f.preview();
    assert.equal(preview.decision, scenario === "label-cleared" ? "suggest" : "keep_default");
    if (scenario !== "label-cleared") assert.equal(preview.evidence, "unknown");
  });
}

test("defect follow-up uses Monday's source merge when the engine learns of it on Wednesday", async (t) => {
  const f = fixture(t);
  const { id } = f.historical(1, f.worker, { poll: wednesday });
  const defect = { id: "issue-42", severity: "major", foundAt: monday + DAY };
  assert.equal((await f.attest(id, [defect])).statusCode, 202);
  assert.deepEqual(all<{ window_start: number }>(f.db, "SELECT window_start FROM routing_defect_followup")
    .map(({ window_start }) => window_start), [monday]);
  assert.equal(getCard(f.db, id)?.closed_at, wednesday);
});

for (const unavailable of ["conflicting settings", "unknown settings", "review started after merge", "approval arrived after merge"] as const) {
  test(`Insights withholds a comparison when the fourth card has ${unavailable}`, async (t) => {
    const f = fixture(t);
    const rows = Array.from({ length: 6 }, (_, i) => f.historical(i + 1, i < 3 ? f.worker : f.faster));
    const fourth = f.historical(7, f.worker, {
      effectiveWorker: unavailable === "unknown settings" ? null : undefined,
      reviewAt: unavailable === "review started after merge" ? monday + 10 : unavailable === "approval arrived after merge" ? monday : undefined,
      poll: wednesday,
    });
    if (unavailable === "conflicting settings") observe(f.db, f.policy, fourth.work, { ...workProfile, speed: "fast" }, monday);
    for (const { id } of [...rows, fourth]) assert.equal((await f.attest(id)).statusCode, 202);
    const preview = await f.preview();
    assert.equal(preview.decision, "keep_default");
    assert.equal(preview.reason, "evidence_incomplete");
    assert.equal(preview.defaultRoute?.comparableCards, 3);
    const reason = unavailable === "conflicting settings" ? "settings_conflicting" : unavailable === "unknown settings"
      ? "settings_unknown" : "acceptance_unverified";
    assert.equal(preview.exclusions[String(f.worker)]?.[reason], 1);
    assert.equal(preview.screenedCards, 7);
    if (reason === "acceptance_unverified") {
      const history = readRoutingHistory(f.db, [f.project], monday - DAY, wednesday + 1);
      assert.equal(history?.find((row) => row.card_id === fourth.id && row.kind === "review")?.elapsed_ms, 1);
    }
  });
}

test("a T3 Code host keeps routing evidence unknown even with verified CLI history", async (t) => {
  const f = fixture(t, true);
  for (let i = 0; i < 6; i++) {
    const { id } = f.historical(i + 1, i < 3 ? f.worker : f.faster);
    assert.equal((await f.attest(id)).statusCode, 202);
  }
  const preview = await f.preview();
  assert.equal(preview.decision, "keep_default");
  assert.equal(preview.reason, "comparison_facts_unknown");
  assert.equal(preview.evidence, "unknown");
});

test("unknown merge time leaves follow-up unknown", async (t) => {
  const f = fixture(t);
  const { id } = f.historical(1, f.worker, { sourceMerge: null });
  assert.equal((await f.attest(id)).statusCode, 409);
});

test("a new source merge supports a fresh attestation after the card reopens", async (t) => {
  const f = fixture(t);
  const { id } = f.historical(1, f.worker);
  assert.equal((await f.attest(id)).statusCode, 202);
  setCardStage(f.db, id, { stage: "merge", waiting_on: "merge", at: monday + DAY, actor: "test" });
  setCardPullRequest(f.db, id, { pr_number: 2, head_sha: head });
  f.close(id, 2, wednesday, wednesday);
  f.setTime(wednesday + DEFECT_FOLLOWUP_MS + 1);
  assert.equal((await f.attest(id, [{ id: "issue-43", severity: "minor", foundAt: wednesday + 1 }])).statusCode, 202);
  assert.deepEqual(all<{ window_start: number }>(f.db, "SELECT window_start FROM routing_defect_followup ORDER BY id")
    .map(({ window_start }) => window_start), [monday, wednesday]);
});

test("a completed correction cycle records rework even with no review findings", (t) => {
  const f = fixture(t);
  const { id } = f.historical(1, f.worker, { correction: true });
  const history = readRoutingHistory(f.db, [f.project], monday - DAY, monday + DAY);
  assert.equal(history?.find((row) => row.card_id === id && row.kind === "work")?.findings, 1);
});

test("effective settings pass through an audited engine change and require the exact launch reference", (t) => {
  const f = fixture(t);
  const { work } = f.historical(1, f.worker);
  const accepted = observe(f.db, f.policy, work, otherReviewer, monday + 2);
  assert.equal(accepted.changes[0]?.type, "run_effective_settings");
  const foreign = observe(f.db, f.policy, work, reviewProfile, monday + 3, "");
  assert.equal(foreign.changes.length, 0);
  assert.equal(all(f.db, "SELECT id FROM routing_run_settings WHERE run_id = :id", { id: work.id }).length, 2);
  const audit = all(f.db, "SELECT id FROM event WHERE kind = 'RunSettingsObserved' AND run_id = :id AND json_extract(data, '$.outcome') = 'applied'", { id: work.id });
  assert.equal(audit.length, 2);
  assert.throws(() => f.db.exec(`INSERT INTO routing_run_settings (run_id, runtime, model, effort, speed, observed_at, event_id)
    SELECT ${work.id}, 'cli-ssh', 'codex/bypass', 'high', 'standard', ${monday}, id FROM event WHERE kind = 'card.created' LIMIT 1`),
  /Effective settings require a dispatched routing run/);
});

type RoutingFixture = ReturnType<typeof fixture>;

async function probe(t: TestContext, extra: (f: RoutingFixture) => number, attestExtra = true) {
  const f = fixture(t);
  const rows = Array.from({ length: 6 }, (_, i) => f.historical(i + 1, i < 3 ? f.worker : f.faster));
  const id = extra(f);
  for (const { id } of rows) assert.equal((await f.attest(id)).statusCode, 202);
  if (attestExtra) assert.equal((await f.attest(id)).statusCode, 202);
  return { f, id, preview: await f.preview() };
}

function finishProbe(f: RoutingFixture, id: number, queued: number) {
  setCardPullRequest(f.db, id, { pr_number: 7, head_sha: head });
  f.run(id, "review", f.reviewer, queued + 40, { number: 7 });
  setCardStage(f.db, id, { stage: "merge", waiting_on: "merge", at: queued + 42, actor: "test" });
  f.close(id, 7, monday);
  return id;
}

function assertIncomplete(preview: Awaited<ReturnType<RoutingFixture["preview"]>>, host: number, reason: string) {
  assert.equal(preview.decision, "keep_default");
  assert.equal(preview.reason, "evidence_incomplete");
  assert.equal(preview.screenedCards, 7);
  assert.equal(preview.exclusions[String(host)]?.[reason], 1);
}

test("Insights retains a failed work attempt followed by a successful retry", async (t) => {
  const { f, preview } = await probe(t, (f) => {
    const queued = monday - 60_000;
    const id = f.card(7, queued);
    const failed = reserveRun(f.db, { card_id: id, kind: "work", host_id: f.faster, deadline_at: queued + 60_000, base_sha: head }, queued + 1);
    recordRoutingContext(f.db, failed, f.policy);
    transitionRun(f.db, failed.id, "starting", queued + 1, "test");
    transitionRun(f.db, failed.id, "running", queued + 1, "test", { external_ref: `failed-${failed.id}` });
    transitionRun(f.db, failed.id, "failed", queued + 5, "test", { error_class: "agent_error" });
    f.run(id, "work", f.faster, queued + 6);
    return finishProbe(f, id, queued);
  });
  assertIncomplete(preview, f.faster, "repeated_attempt");
});

test("Insights counts a changes verdict followed by a manual push as rework", async (t) => {
  const { f, id, preview } = await probe(t, (f) => {
    const queued = monday - 60_000;
    const id = f.card(7, queued);
    f.run(id, "work", f.faster, queued + 1);
    setCardPullRequest(f.db, id, { pr_number: 7, head_sha: earlierHead });
    f.run(id, "review", f.reviewer, queued + 20, { number: 7, changes: true });
    return finishProbe(f, id, queued);
  });
  const history = readRoutingHistory(f.db, [f.project], monday - DAY, monday + DAY)!;
  assert.equal(history.find((row) => row.card_id === id && row.kind === "work")?.findings, 1);
  assertIncomplete(preview, f.faster, "repeated_attempt");
});

for (const missing of ["type", "risk", "context"] as const) {
  test(`Insights keeps a card with missing reservation ${missing} in the screened cohort`, async (t) => {
    const { f, preview } = await probe(t, (f) => {
      const queued = monday - 60_000;
      const id = f.card(7, queued);
      const { title, url, size } = getCard(f.db, id)!;
      updateCardDetails(f.db, id, { title, url, size, risk: missing === "risk" ? null : "low", task_type: missing === "type" ? null : "feature" });
      f.run(id, "work", f.faster, queued + 1, missing === "context" ? { context: null, effective: null } : {});
      updateCardDetails(f.db, id, { title, url, size, risk: "low", task_type: "feature" });
      return finishProbe(f, id, queued);
    });
    assertIncomplete(preview, f.faster, "unknown_card_facts");
  });
}

test("Insights treats an unknown reserved type as incomplete even on a different effective route", async (t) => {
  const { f, preview } = await probe(t, (f) => {
    const queued = monday - 60_000;
    const id = f.card(7, queued);
    const { title, url } = getCard(f.db, id)!;
    updateCardDetails(f.db, id, { title, url, size: "s", risk: "low", task_type: null });
    f.run(id, "work", f.faster, queued + 1, { effective: { ...workProfile, model: "codex/other" } });
    return finishProbe(f, id, queued);
  });
  assertIncomplete(preview, f.faster, "unknown_card_facts");
});

test("Insights retains a reopened card and counts it once as a repeat", async (t) => {
  const { f, preview } = await probe(t, (f) => {
    const { id } = f.historical(7, f.faster);
    setCardStage(f.db, id, { stage: "review", waiting_on: "slot", at: monday + DAY, actor: "test" });
    return id;
  }, false);
  assertIncomplete(preview, f.faster, "repeated_attempt");
});

test("Insights retains a reclosed card even when no new run was reserved", async (t) => {
  const { f, preview } = await probe(t, (f) => {
    const { id } = f.historical(7, f.faster);
    setCardStage(f.db, id, { stage: "merge", waiting_on: "merge", at: monday + DAY, actor: "test" });
    f.close(id, 7, wednesday, wednesday);
    f.setTime(wednesday + DEFECT_FOLLOWUP_MS + 10);
    return id;
  });
  assertIncomplete(preview, f.faster, "repeated_attempt");
});

test("Insights screens a run whose card has yet to complete", async (t) => {
  const { f, preview } = await probe(t, (f) => {
    const queued = monday - 60_000;
    const id = f.card(7, queued);
    f.run(id, "work", f.faster, queued + 1);
    return id;
  }, false);
  assertIncomplete(preview, f.faster, "outcome_incomplete");
});

test("Insights compares a seventh card with complete evidence on the faster server", async (t) => {
  const { preview } = await probe(t, (f) => f.historical(7, f.faster).id);
  assert.equal(preview.decision, "suggest");
  assert.equal(preview.screenedCards, 7);
  assert.equal(preview.alternative?.comparableCards, 4);
});

test("Insights screens a known different route without blocking the comparable routes", async (t) => {
  const { f, preview } = await probe(t, (f) => f.historical(7, f.faster, {
    effectiveWorker: { ...workProfile, model: "codex/other" },
  }).id);
  assert.equal(preview.decision, "suggest");
  assert.equal(preview.screenedCards, 7);
  assert.equal(preview.alternative?.comparableCards, 3);
  assert.equal(preview.exclusions[String(f.faster)]?.different_card_facts, 1);
});

test("Insights withholds a suggestion when an offline candidate has unconfirmed follow-up", async (t) => {
  let offline: number;
  const { preview } = await probe(t, (f) => {
    offline = f.host("offline", "worker");
    const { id } = f.historical(7, offline);
    setHostRuntimeHealth(f.db, offline, "offline", monday);
    return id;
  }, false);
  assertIncomplete(preview, offline!, "followup_unknown");
});

const settingVariants = ["same", "missing", "different", "conflict", "partial-model", "partial-provider",
  "partial-effort", "partial-speed", "partial-agreement", "same", "same", "same"] as const;
type SettingVariant = typeof settingVariants[number];

function routingScenario(seed: number) {
  let state = seed;
  function draw(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * n);
  }
  draw(100);
  draw(100);
  const flag = (n = 8) => draw(n) === 0;
  return {
    outside: flag(4), roleOnly: flag(6), third: flag(3), offline: flag(2), differentType: flag(),
    unknownType: flag(), unknownRisk: flag(), retry: flag(), reopen: flag(), twoReviews: flag(),
    changes: flag(), fix: flag(2), workerSettings: settingVariants[draw(settingVariants.length)]!,
    reviewerSettings: settingVariants[draw(settingVariants.length)]!, duplicate: flag(2),
    noAttestation: flag(), unknownMerge: flag(), lateReview: flag(), defect: flag(), sameHost: flag(12),
  };
}

type RoutingScenario = ReturnType<typeof routingScenario>;

function shouldSuggest(scenario: RoutingScenario) {
  if (scenario.outside || scenario.roleOnly) return true;
  if (scenario.unknownType || scenario.unknownRisk) return false;
  if (scenario.differentType || (scenario.workerSettings === "different" && !scenario.retry)) return true;
  const verified = (variant: SettingVariant) => variant === "same" || variant === "partial-agreement";
  // The third server has no seed cards. Its single verified reviewer cannot mix with an existing reviewer profile.
  const reviewerMatches = verified(scenario.reviewerSettings) || (scenario.third && scenario.reviewerSettings === "different");
  return !scenario.retry && !scenario.reopen && !scenario.twoReviews && !scenario.changes &&
    verified(scenario.workerSettings) && reviewerMatches && !scenario.noAttestation &&
    !scenario.unknownMerge && !scenario.lateReview && !scenario.defect && !scenario.sameHost;
}

function seededRun(f: RoutingFixture, id: number, kind: "work" | "review", host: number, at: number,
  variant: SettingVariant, duplicate: boolean) {
  const profile = kind === "work" ? workProfile : reviewProfile;
  const effective = variant === "missing" ? null : variant === "different" ? { ...profile, model: "codex/other" } : profile;
  const run = f.run(id, kind, host, at, { effective, number: kind === "review" ? 7 : undefined });
  if (duplicate && effective) observe(f.db, f.policy, run, effective, at + 2);
  if (variant === "conflict") observe(f.db, f.policy, run, { ...profile, speed: "fast" }, at + 2);
  const partial: ReportedRoutingSettings = { runtime: profile.runtime, model: null, effort: null, speed: null };
  const reports: Partial<Record<SettingVariant, ReportedRoutingSettings>> = {
    "partial-model": { ...partial, model: "other" },
    "partial-provider": { ...partial, provider: "other" },
    "partial-effort": { ...partial, effort: "low" },
    "partial-speed": { ...partial, speed: "fast" },
    "partial-agreement": { ...partial, model: profile.model.split("/")[1]! },
  };
  const report = reports[variant];
  if (report) {
    const fact = { type: "RunSettingsConflicted", run_id: run.id, external_ref: run.external_ref!, effective: report } as const;
    for (let read = 0; read < (duplicate ? 2 : 1); read++) {
      transaction(f.db, () => applyFact(f.db, fact, at + 2 + read, f.policy, "seeded-test"));
    }
  }
  return run;
}

test("Insights agrees with the candidate-universe oracle across 3,072 seeded histories", async (t) => {
  const f = fixture(t);
  const third = f.host("third worker", "worker");
  const secondReviewer = f.host("second reviewer", "reviewer");
  const other = insertProject(f.db, { name: "other", repo: "example/other" }, monday - DAY);
  // Keep both projects in the history query so the test exercises per-card preview isolation.
  const otherBatch = insertBatch(f.db, { project_id: other, name: "Other project" }, monday);
  addCardToBatch(f.db, { batch_id: otherBatch, card_id: f.card(99, monday, other), position: 0 }, monday);
  for (let i = 0; i < 6; i++) {
    assert.equal((await f.attest(f.historical(i + 1, i < 3 ? f.worker : f.faster).id)).statusCode, 202);
  }
  let violations = 0;
  let scopeAbstentions = 0;
  let outOfScope = 0;
  const examples: unknown[] = [];
  for (let seed = 1; seed <= 3072; seed++) {
    const scenario = routingScenario(seed);
    f.db.exec("SAVEPOINT seeded_history");
    try {
      const host = scenario.third ? third : f.faster;
      const queued = monday - 60_000;
      const id = f.card(7, queued, scenario.outside ? other : f.project);
      if (scenario.third && scenario.offline) setHostRuntimeHealth(f.db, third, "offline", monday);
      const { title, url, size } = getCard(f.db, id)!;
      updateCardDetails(f.db, id, { title, url, size, risk: scenario.unknownRisk ? null : "low",
        task_type: scenario.unknownType ? null : scenario.differentType ? "bug" : "feature" });
      if (scenario.roleOnly) {
        f.run(id, "review", host, queued + 2, { number: 7, effective: null });
      } else {
        if (scenario.retry) {
          const failed = reserveRun(f.db, { card_id: id, kind: "work", host_id: host, deadline_at: monday, base_sha: head }, queued);
          recordRoutingContext(f.db, failed, f.policy);
          transitionRun(f.db, failed.id, "starting", queued, "test");
          transitionRun(f.db, failed.id, "failed", queued + 1, "test", { error_class: "agent_error" });
        }
        const work = seededRun(f, id, "work", host, queued + 3, scenario.workerSettings, scenario.duplicate);
        if (scenario.twoReviews || scenario.changes) f.run(id, "review", secondReviewer, queued + 8, {
          number: 7, changes: scenario.changes ? true : undefined,
        });
        if (scenario.changes && scenario.fix) f.run(id, "fix", host, queued + 12, { parent: work.id });
        setCardPullRequest(f.db, id, { pr_number: 7, head_sha: head });
        const reviewAt = scenario.lateReview ? monday : queued + 16;
        seededRun(f, id, "review", scenario.sameHost ? host : f.reviewer, reviewAt, scenario.reviewerSettings, scenario.duplicate);
        setCardStage(f.db, id, { stage: "merge", waiting_on: "merge", at: reviewAt + 2, actor: "test" });
        f.close(id, 7, wednesday, scenario.unknownMerge ? null : monday);
        if (!scenario.noAttestation && !scenario.unknownMerge) {
          const defects = scenario.defect ? [{ id: "confirmed-defect", severity: "major" as const, foundAt: monday }] : [];
          const confirmedAt = f.now();
          const fact = { type: "DefectFollowup", card_id: id, user_id: f.adminId, confirmed_at: confirmedAt, defects } as const;
          const outcome = transaction(f.db, () => applyFact(f.db, fact, confirmedAt, f.policy, "seeded-test"));
          assert.equal(outcome.reason, "applied", `attestation for seed ${seed}`);
        }
        if (scenario.reopen) setCardStage(f.db, id, { stage: "review", waiting_on: "slot", at: wednesday + 1, actor: "test" });
      }

      const history = { from: monday - DAY, until: f.now() };
      const preview = readRoutingPreview(f.db, () => f.policy, history, null, f.routingProfile)
        .batches.find(({ name }) => name === "Next")!.cards[0];
      const expected = shouldSuggest(scenario) ? "suggest" : "keep_default";
      const expectedScreened = scenario.outside || scenario.roleOnly ? 6 : 7;
      if (expectedScreened === 6) {
        outOfScope++;
        if (preview.decision !== "suggest") scopeAbstentions++;
      }
      if (preview.decision !== expected || preview.screenedCards !== expectedScreened ||
          (expected === "keep_default" && preview.reason !== "evidence_incomplete")) {
        violations++;
        if (examples.length < 3) examples.push({ seed, scenario, expected, expectedScreened, preview });
      }
    } finally {
      f.db.exec("ROLLBACK TO seeded_history; RELEASE seeded_history");
    }
  }
  t.diagnostic(`3,072 cases, ${violations} violations, ${scopeAbstentions} false abstentions in ${outOfScope} cross-project or cross-role cases`);
  assert.equal(violations, 0, JSON.stringify(examples, null, 2));
});
