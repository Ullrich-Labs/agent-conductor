// Named sample scenarios (docs/design/now-screen-data.md section 7). Invented names only.
// Every scenario takes the clock reading `now`; all other times are relative to it.

import type { Finding, Id, Project, Severity } from "../../../src/now/contract.ts";
import { makeCard, makeRun, MINUTE, POLICY, utcDayStart, type WCard, type World, type WRun, type WServer } from "./world.ts";

/** The one fixed clock of the sample data: 2026-03-10 14:10 UTC. */
export const FIXED_CLOCK = Date.UTC(2026, 2, 10, 14, 10, 0);

const SHOP: Project = { id: 1, name: "shop-web", repo: "example/shop-web", url: "https://github.com/example/shop-web" };
const BILLING: Project = {
  id: 2, name: "billing-api", repo: "example/billing-api", url: "https://github.com/example/billing-api",
};

function base(now: number, boot: string): World {
  return {
    boot, seq: 0, now, timezone: "UTC", dayStart: utcDayStart(now), role: "operator", roleRevision: 1,
    policy: structuredClone(POLICY),
    runtimes: [{ name: "T3 Code", state: "connected", checkedAt: now - 20_000 }],
    projects: [], batches: [], cards: [], needs: [], servers: [], activity: [],
  };
}

function server(id: Id, name: string, slots: [Id, "worker" | "reviewer" | "gate", number][],
  state: WServer["state"] = "ok"): WServer {
  return { id, name, enabled: state !== "disabled", state, slots: slots.map(([sid, role, slotNo]) => ({ id: sid, role, slotNo })) };
}

/** Helpers that number runs and findings in a fixed order, so ids are stable. */
function counters(now: number, firstRun: number, firstFinding: number) {
  let runId = firstRun;
  let findingId = firstFinding;
  const ago = (minutes: number) => now - minutes * MINUTE;
  const run = (kind: WRun["kind"], state: WRun["state"], fields: Partial<WRun>): WRun => {
    runId += 1;
    const closed = state === "succeeded" || state === "failed" || state === "cancelled";
    const tokens = closed && fields.startedAt != null ? {
      tokensIn: 40_000 + (runId % 7) * 9_000, tokensOut: 6_000 + (runId % 5) * 1_500,
      cost: Math.round((0.4 + (runId % 9) * 0.17) * 100) / 100,
    } : {};
    return makeRun(runId, kind, state, { ...tokens, ...fields });
  };
  const finding = (severity: Severity, title: string, location: string | null, fixedByRunId: Id | null = null): Finding => {
    findingId += 1;
    return { id: findingId, severity, title, location, fixedByRunId };
  };
  /** A run's id before it is created, for findings fixed by a later run. */
  const nextRunId = (offset = 1) => runId + offset;
  return { ago, run, finding, nextRunId };
}

const sha = (n: number) => (0x1a2b3c4 + n * 0x10f2b7).toString(16).padStart(7, "0").slice(-7);

// -----------------------------------------------------------------------------------------------------
// normal: a day like the UI draft, within slice 1. One running batch.

export function normalWorld(now = FIXED_CLOCK, boot = "sample-normal-1"): World {
  const w = base(now, boot);
  const { ago, run, finding, nextRunId } = counters(now, 1000, 5000);
  w.projects = [SHOP];
  w.servers = [
    server(1, "linux-1", [[11, "worker", 1], [12, "worker", 2], [13, "reviewer", 1]]),
    server(2, "linux-2", [[21, "worker", 1]]),
    server(3, "mac-1", [[31, "worker", 1]]),
    server(4, "vm-1", [[41, "worker", 1], [42, "reviewer", 1], [43, "gate", 1]]),
  ];
  w.batches = [{ id: 7, projectId: 1, name: "Batch 7", state: "running", parallelLimit: 7, startedAt: ago(130), finishedAt: null }];
  const q = (position: number) => ({ id: 7, state: "queued" as const, position });
  const a = (position: number) => ({ id: 7, state: "active" as const, position });
  const f = (position: number) => ({ id: 7, state: "finished" as const, position });
  const C = (id: Id, n: number, title: string, fields: Partial<WCard>) => makeCard(id, 1, n, title, fields);

  const reviewOk = (srv: Id, start: number, end: number, head: string) =>
    run("review", "succeeded", { server: srv, model: "Model C", effort: "medium", startedAt: ago(start), endedAt: ago(end),
      verdict: "approve", reviewedSha: head });

  // Done today
  const done = (id: Id, n: number, title: string, closed: number, took: number, fixes: number, pos: number): WCard => {
    const runs = [run("work", "succeeded", { server: 2, startedAt: ago(closed + took), endedAt: ago(closed + took - 8) })];
    for (let i = 0; i < fixes; i += 1) {
      runs.push(run("review", "succeeded", { server: 1, model: "Model C", effort: "medium", startedAt: ago(closed + took - 9),
        endedAt: ago(closed + took - 12), verdict: "changes", reviewedSha: sha(id + i) }));
      runs.push(run("fix", "succeeded", { server: 2, startedAt: ago(closed + took - 13), endedAt: ago(closed + took - 18) }));
    }
    runs.push(reviewOk(1, closed + 6, closed + 3, sha(id + 9)));
    return C(id, n, title, {
      stage: "done", reason: "none", since: ago(closed), closedAt: ago(closed), batch: f(pos), runs,
      pr: { number: n + 30, headSha: sha(id + 9) },
      past: [["up_next", "slot", ago(closed + took + 5)], ["working", "agent", ago(closed + took)],
        ["review", "agent", ago(closed + 6)], ["merge", "owner", ago(closed + 3)]],
      line: fixes === 0 ? "merged · clean" : `merged · ${fixes} fix round${fixes > 1 ? "s" : ""}`,
    });
  };

  w.cards = [
    C(101, 433, "VAT number on invoice PDF", {
      size: "S", batch: q(1), reason: "no_free_slot", since: ago(40), waitText: "Every worker slot is busy.",
      line: "first in line · every worker slot is busy",
    }),
    C(102, 434, "Staffing table to Excel", {
      size: "S", batch: q(2), reason: "dependency_open", since: ago(40), deps: [101], line: "builds on #433",
    }),
    C(103, 436, "Timezone in weekly report", {
      size: "S", batch: q(3), reason: "no_free_slot", since: ago(40), waitText: "Every worker slot is busy.",
    }),
    C(104, 429, "Price rules migration", {
      size: "L", risk: "high", batch: q(4), reason: "dependency_open", since: ago(40), deps: [102], line: "builds on #434",
    }),
    C(111, 431, "Export invoices as CSV", {
      stage: "working", batch: a(5), reason: "agent_working", since: ago(18), past: [["up_next", "slot", ago(45)]],
      runs: [run("work", "running", { server: 2, slot: 21, startedAt: ago(18), deadlineAt: ago(-40) })],
      pr: null, line: "linux-2 · writing code",
    }),
    C(112, 432, "Customer search by phone", {
      stage: "working", batch: a(6), reason: "agent_working", since: ago(41), past: [["up_next", "slot", ago(48)]],
      runs: [run("work", "running", { server: 3, slot: 31, model: "Model B", effort: "medium", startedAt: ago(41), deadlineAt: ago(-17) })],
      happening: "Still writing code. You get an alert at the deadline if it is still working.",
    }),
    C(113, 435, "Order export filters", {
      stage: "working", batch: a(7), reason: "agent_working", since: ago(9), past: [["up_next", "slot", ago(30)]],
      runs: [run("work", "running", { server: 1, slot: 12, startedAt: ago(9), deadlineAt: ago(-50) })],
    }),
    C(114, 437, "Coupon code field", {
      stage: "working", batch: a(8), reason: "run_starting", since: ago(1), past: [["up_next", "slot", ago(25)]],
      runs: [run("work", "starting", { server: 4, slot: 41, deadlineAt: ago(-4) })],
    }),
    C(121, 430, "Cart badge count", {
      stage: "review", batch: a(9), reason: "agent_working", since: ago(4),
      past: [["up_next", "slot", ago(60)], ["working", "agent", ago(30)]],
      runs: [
        run("work", "succeeded", { server: 1, startedAt: ago(30), endedAt: ago(5) }),
        run("review", "running", { server: 4, slot: 42, model: "Model C", effort: "medium", startedAt: ago(4), deadlineAt: ago(-26) }),
      ],
      pr: { number: 452, headSha: sha(121) }, line: "Review 1 · vm-1",
    }),
    (() => {
      const work = run("work", "succeeded", { server: 1, startedAt: ago(75), endedAt: ago(52) });
      const fix1Id = nextRunId(2);
      const review1 = run("review", "succeeded", { server: 4, model: "Model C", effort: "medium", startedAt: ago(51), endedAt: ago(46),
        verdict: "changes", reviewedSha: sha(1221), findings: [
          finding("major", "Refund reason is not saved on partial refunds", "src/refunds/save.ts", fix1Id),
          finding("minor", "Reason list is not sorted", "src/refunds/reasons.ts", fix1Id),
        ] });
      const fix1 = run("fix", "succeeded", { server: 1, startedAt: ago(45), endedAt: ago(30) });
      const review2 = run("review", "succeeded", { server: 4, model: "Model C", effort: "medium", startedAt: ago(29), endedAt: ago(24),
        verdict: "changes", reviewedSha: sha(1222), findings: [
          finding("major", "Old reason codes break the export", "src/refunds/export.ts"),
          finding("major", "Missing migration for the new column", null),
        ] });
      const fix2 = run("fix", "running", { server: 1, slot: 11, startedAt: ago(6), deadlineAt: ago(-34) });
      return C(122, 428, "Refund reason codes", {
        stage: "fix", batch: a(10), reason: "agent_working", since: ago(6),
        past: [["up_next", "slot", ago(90)], ["working", "agent", ago(75)], ["review", "agent", ago(51)], ["fix", "agent", ago(45)],
          ["review", "agent", ago(29)], ["fix", "slot", ago(24)]],
        runs: [work, review1, fix1, review2, fix2], pr: { number: 450, headSha: sha(1222) },
        line: "Fix round 2 of 3 · 2 major findings",
      });
    })(),
    C(131, 427, "Checkout rounding", {
      stage: "merge", batch: a(11), hold: "owner", reason: "owner_decision", since: ago(6),
      past: [["up_next", "slot", ago(80)], ["working", "agent", ago(60)], ["review", "agent", ago(14)]],
      runs: [run("work", "succeeded", { server: 2, startedAt: ago(60), endedAt: ago(15) }), reviewOk(1, 14, 6, sha(131))],
      pr: { number: 455, headSha: sha(131) }, line: "Approved · ready to merge",
      happening: "The review approved the pull request. It waits for you to merge it on GitHub.",
    }),
    C(132, 426, "Order history paging", {
      stage: "merge", batch: a(12), hold: "owner", reason: "owner_decision", since: ago(12),
      past: [["up_next", "slot", ago(100)], ["working", "agent", ago(70)], ["review", "agent", ago(20)]],
      runs: [run("work", "succeeded", { server: 3, model: "Model B", effort: "medium", startedAt: ago(70), endedAt: ago(21) }),
        reviewOk(1, 20, 12, sha(132))],
      pr: { number: 454, headSha: sha(132) }, line: "Approved · ready to merge",
    }),
    done(141, 425, "Dark mode toggle", 18, 19, 0, 13),
    done(142, 424, "Invoice footer text", 39, 12, 0, 14),
    done(143, 423, "Stock sync retry", 65, 34, 1, 15),
    done(144, 419, "Login rate limit", 190, 26, 0, 16),
  ];
  // Eleven backlog cards: not in a batch, an open dependency on #429.
  for (let i = 0; i < 11; i += 1) {
    w.cards.push(C(160 + i, 440 + i, `Backlog item ${i + 1}`, { reason: "dependency_open", since: ago(300), deps: [104] }));
  }
  w.needs = [
    { id: 301, kind: "ready_to_merge", cardId: 132, batchId: null, openedAt: ago(12),
      summary: "The review approved the pull request. Merge it on GitHub, or send it back with a note." },
    { id: 302, kind: "ready_to_merge", cardId: 131, batchId: null, openedAt: ago(6),
      summary: "The review approved the pull request with no findings." },
  ];
  const texts = [
    "#431 work started on linux-2", "#428 review found 2 major issues, fix round 2 started", "#425 merged",
    "#430 review started on vm-1", "#427 approved, ready to merge", "#424 merged", "#435 work started on linux-1",
    "#426 approved, ready to merge", "#437 start sent to vm-1", "#432 reminder sent to the agent",
  ];
  for (let i = 0; i < 20; i += 1) {
    w.activity.push({ id: 500 + i, at: ago(200 - i * 10), cardId: null, text: texts[i % texts.length] });
  }
  w.activity[19].cardId = 114;
  return w;
}

// -----------------------------------------------------------------------------------------------------
// edges: every state of section 7.1 that can exist side by side, across two projects.

export function edgesWorld(now = FIXED_CLOCK, boot = "sample-edges-1"): World {
  const w = base(now, boot);
  const { ago, run, finding, nextRunId } = counters(now, 2000, 6000);
  w.projects = [SHOP, BILLING];
  w.runtimes = [{ name: "T3 Code", state: "degraded", checkedAt: ago(1) }];
  w.servers = [
    server(1, "linux-1", [[11, "worker", 1], [12, "worker", 2], [13, "reviewer", 1]]),
    server(2, "linux-2", [[21, "worker", 1], [22, "worker", 2], [23, "worker", 3]]),
    server(3, "linux-3", [[31, "worker", 1], [32, "worker", 2], [33, "worker", 3], [34, "reviewer", 1]]),
    server(4, "mac-1", [[41, "worker", 1], [42, "worker", 2]], "unreachable"),
    server(5, "vm-1", [[51, "worker", 1], [52, "reviewer", 1], [53, "gate", 1]]),
    server(6, "vm-2", [[61, "worker", 1]], "disabled"),
  ];
  w.batches = [
    { id: 7, projectId: 1, name: "Batch 7", state: "running", parallelLimit: 8, startedAt: ago(120), finishedAt: null },
    { id: 3, projectId: 2, name: "Batch 3", state: "running", parallelLimit: 2, startedAt: ago(100), finishedAt: null },
    { id: 4, projectId: 2, name: "Batch 4", state: "running", parallelLimit: 2, startedAt: ago(90), finishedAt: null },
    { id: 8, projectId: 1, name: "Batch 8", state: "paused", parallelLimit: 4, startedAt: ago(80), finishedAt: null },
    { id: 9, projectId: 1, name: "Batch 9", state: "draft", parallelLimit: 3, startedAt: null, finishedAt: null },
    { id: 5, projectId: 2, name: "Batch 5", state: "draft", parallelLimit: 2, startedAt: null, finishedAt: null },
    { id: 6, projectId: 1, name: "Batch 6", state: "done", parallelLimit: 3, startedAt: ago(400), finishedAt: ago(200) },
    { id: 2, projectId: 2, name: "Batch 2", state: "stopped", parallelLimit: 2, startedAt: ago(500), finishedAt: ago(300) },
  ];
  const m = (id: Id, state: "queued" | "active" | "finished" | "removed", position: number) => ({ id, state, position });
  const S = (id: Id, n: number, title: string, fields: Partial<WCard>) => makeCard(id, 1, n, title, fields);
  const B = (id: Id, n: number, title: string, fields: Partial<WCard>) => makeCard(id, 2, n, title, fields);
  const workOk = (srv: Id, start: number, end: number) => run("work", "succeeded", { server: srv, startedAt: ago(start), endedAt: ago(end) });
  const review = (srv: Id, start: number, end: number, verdict: "approve" | "changes", reviewed: string, findings: Finding[] = []) =>
    run("review", "succeeded", { server: srv, model: "Model C", effort: "medium", startedAt: ago(start), endedAt: ago(end),
      verdict, reviewedSha: reviewed, findings });
  const fixOk = (srv: Id, start: number, end: number) => run("fix", "succeeded", { server: srv, startedAt: ago(start), endedAt: ago(end) });

  w.cards = [
    // ---- Up next
    S(101, 433, "VAT number on invoice PDF", { size: "S", batch: m(7, "queued", 1), reason: "batch_limit", since: ago(60) }),
    S(102, 434, "Staffing table to Excel", { size: "S", batch: m(7, "queued", 2), reason: "dependency_open", since: ago(60),
      deps: [101, 190], line: "builds on #433 and #415" }),
    S(103, 438, "Shipping label size", { hold: "blocked", holdReason: "touches the same files as #431", reason: "held",
      since: ago(30) }),
    S(104, 439, "Gift card balance", { reason: "not_in_batch", since: ago(200), size: "S" }),
    S(105, 451, "Newsletter opt-in", { batch: m(8, "queued", 1), reason: "batch_paused", since: ago(50) }),
    B(106, 212, "Late fee wording", { size: "S", batch: m(5, "queued", 1), reason: "batch_draft", since: ago(20) }),
    S(107, 440, "Coupon stacking rules", { batch: m(7, "queued", 3), hold: "owner", reason: "owner_decision", since: ago(25),
      deps: [190], line: "blocked by #415 · needs you" }),
    S(108, 450, "Print layout for macOS", { batch: m(7, "queued", 4), hold: "owner", reason: "owner_decision", since: ago(15),
      line: "no server can take it · needs you" }),
    B(109, 214, "Dunning email schedule", { batch: m(4, "queued", 1), reason: "dependency_open", since: ago(90), deps: [191],
      line: "builds on #201" }),
    B(110, 216, "Currency rounding table", { batch: m(4, "queued", 2), hold: "blocked", holdReason: "waiting for a finance sign-off",
      reason: "held", since: ago(85) }),
    // ---- Working
    S(111, 431, "Export invoices as CSV", { stage: "working", batch: m(7, "active", 5), reason: "agent_working", since: ago(18),
      past: [["up_next", "slot", ago(60)]],
      runs: [run("work", "running", { server: 2, slot: 21, startedAt: ago(18), deadlineAt: ago(-22) })] }),
    S(112, 432, "Customer search by phone", { stage: "working", batch: m(7, "active", 6), reason: "agent_working", since: ago(41),
      past: [["up_next", "slot", ago(60)]], line: "reminded once · still working",
      runs: [run("work", "running", { server: 2, slot: 22, model: "Model B", effort: "medium", startedAt: ago(41), deadlineAt: ago(-5), nudges: 1 })] }),
    S(113, 441, "Refund export", { stage: "working", batch: m(7, "active", 7), reason: "run_starting", since: ago(1),
      past: [["up_next", "slot", ago(60)]], runs: [run("work", "reserved", { server: 1, slot: 11, deadlineAt: ago(-5) })] }),
    S(114, 442, "Address autocomplete", { stage: "working", batch: m(7, "active", 8), reason: "run_starting", since: ago(2),
      past: [["up_next", "slot", ago(60)], ["working", "agent", ago(50)], ["working", "slot", ago(8)]],
      line: "attempt 2 · starting",
      runs: [
        run("work", "failed", { server: 1, startedAt: ago(50), endedAt: ago(8), errorClass: "no_report" }),
        run("work", "starting", { server: 1, slot: 12, attempt: 2, deadlineAt: ago(-4) }),
      ] }),
    S(115, 443, "Saved carts", { stage: "working", batch: m(7, "active", 9), reason: "run_unclear", since: ago(6),
      past: [["up_next", "slot", ago(60)]], line: "start unclear · checking",
      runs: [run("work", "unknown", { server: 4, slot: 41, startedAt: ago(6), deadlineAt: ago(-9) })] }),
    S(116, 444, "Invoice PDF fonts", { stage: "working", batch: m(7, "active", 10), reason: "cancel_pending", since: ago(1),
      past: [["up_next", "slot", ago(60)], ["working", "agent", ago(30)]], line: "cancel sent · not confirmed",
      runs: [run("work", "running", { server: 2, slot: 23, startedAt: ago(30), deadlineAt: ago(-10), cancelRequestedAt: ago(1) })] }),
    S(117, 445, "Order notes field", { stage: "working", batch: m(8, "active", 2), hold: "owner", reason: "owner_decision",
      since: ago(5), past: [["up_next", "slot", ago(70)], ["working", "agent", ago(35)]], line: "start unclear · needs you",
      runs: [run("work", "unknown", { server: 4, slot: 42, startedAt: ago(35), deadlineAt: ago(5) })] }),
    S(118, 446, "Product image zoom", { stage: "working", batch: m(8, "active", 3), hold: "owner", reason: "owner_decision",
      since: ago(10), past: [["up_next", "slot", ago(75)], ["working", "agent", ago(60)], ["working", "agent", ago(25)]],
      line: "cancel unclear · needs you",
      runs: [run("work", "running", { server: 3, slot: 31, startedAt: ago(60), deadlineAt: ago(-20), cancelRequestedAt: ago(25) })] }),
    S(119, 447, "Search synonyms", { stage: "working", batch: m(8, "active", 4), hold: "owner", reason: "owner_decision",
      since: ago(10), past: [["up_next", "slot", ago(78)], ["working", "agent", ago(70)]], line: "past its deadline · needs you",
      runs: [run("work", "running", { server: 3, slot: 32, startedAt: ago(70), deadlineAt: ago(10) })] }),
    S(120, 448, "Wishlist sharing", { stage: "working", batch: m(7, "active", 11), hold: "owner", reason: "owner_decision",
      since: ago(12), past: [["up_next", "slot", ago(65)], ["working", "agent", ago(60)]], line: "run failed · needs you",
      runs: [run("work", "failed", { server: 1, startedAt: ago(60), endedAt: ago(12), errorClass: "no_report" })] }),
    S(121, 449, "Stock alerts", { stage: "working", batch: m(7, "active", 12), hold: "owner", reason: "owner_decision",
      since: ago(9), past: [["up_next", "slot", ago(110)], ["working", "agent", ago(100)], ["working", "agent", ago(55)]],
      line: "2 of 2 attempts failed · needs you",
      runs: [
        run("work", "failed", { server: 3, startedAt: ago(100), endedAt: ago(60), errorClass: "exit_nonzero" }),
        run("work", "failed", { server: 3, attempt: 2, startedAt: ago(55), endedAt: ago(9), errorClass: "no_report" }),
      ] }),
    // ---- Review and fix
    S(122, 430, "Cart badge count", { stage: "review", batch: m(7, "active", 13), reason: "agent_working", since: ago(4),
      past: [["up_next", "slot", ago(60)], ["working", "agent", ago(40)]],
      runs: [workOk(3, 40, 10), run("review", "running", { server: 1, slot: 13, model: "Model C", effort: "medium", startedAt: ago(4), deadlineAt: ago(-26) })],
      pr: { number: 452, headSha: sha(122) } }),
    S(123, 427, "Checkout rounding", { stage: "review", batch: m(8, "active", 5), reason: "agent_working", since: ago(7),
      past: [["up_next", "slot", ago(80)], ["working", "agent", ago(60)]],
      runs: [workOk(1, 60, 8), run("review", "running", { server: 3, slot: 34, model: "Model C", effort: "medium", startedAt: ago(7), deadlineAt: ago(-23) })],
      pr: { number: 455, headSha: sha(123) } }),
    (() => {
      const work = workOk(5, 95, 70);
      const fix1Id = nextRunId(2);
      const review1 = review(1, 68, 62, "changes", sha(1241),
        [finding("major", "Due date ignores the customer's time zone", "src/invoices/due.ts", fix1Id)]);
      const fix1 = fixOk(5, 60, 30);
      return B(124, 203, "Invoice due dates", { stage: "review", batch: m(3, "active", 1), reason: "reviewer_server_excluded",
        since: ago(29), past: [["up_next", "slot", ago(100)], ["working", "agent", ago(95)], ["review", "agent", ago(68)], ["fix", "agent", ago(60)]],
        runs: [work, review1, fix1], pr: { number: 88, headSha: sha(1242) }, line: "Review 2 waits for a reviewer slot" });
    })(),
    (() => {
      const work = workOk(3, 160, 140);
      const r1 = review(1, 138, 132, "changes", sha(1251), [
        finding("major", "Refund reason is not saved on partial refunds", "src/refunds/save.ts", nextRunId(2)),
        finding("minor", "Reason list is not sorted", "src/refunds/reasons.ts", nextRunId(2)),
      ]);
      const f1 = fixOk(3, 130, 110);
      const r2 = review(5, 108, 102, "changes", sha(1252), [finding("major", "Old reason codes break the export", "src/refunds/export.ts", nextRunId(2))]);
      const f2 = fixOk(3, 100, 80);
      const r3 = review(1, 78, 72, "changes", sha(1253), [finding("minor", "Typo in a reason label", "src/refunds/labels.ts", nextRunId(2))]);
      const f3 = fixOk(3, 70, 50);
      const r4 = review(5, 48, 40, "changes", sha(1254), [finding("major", "Missing migration for the new column", null)]);
      const f4 = run("fix", "running", { server: 3, slot: 33, startedAt: ago(6), deadlineAt: ago(-34) });
      return S(125, 428, "Refund reason codes", { stage: "fix", batch: m(7, "active", 14), reason: "agent_working", since: ago(6),
        past: [["up_next", "slot", ago(170)], ["working", "agent", ago(160)], ["review", "agent", ago(138)], ["fix", "agent", ago(130)],
          ["review", "agent", ago(108)], ["fix", "agent", ago(100)], ["review", "agent", ago(78)], ["fix", "agent", ago(70)],
          ["review", "agent", ago(48)], ["fix", "owner", ago(40)]],
        runs: [work, r1, f1, r2, f2, r3, f3, r4, f4], grantedFix: 1, pr: { number: 450, headSha: sha(1254) },
        line: "Fix round 4 of 4 · one more round granted" });
    })(),
    (() => {
      const work = workOk(2, 120, 100);
      const r1 = review(1, 98, 92, "changes", sha(1261), [
        finding("major", "Retries do not back off", "src/payments/retry.ts", nextRunId(2)),
        finding("minor", "Log line misses the payment id", "src/payments/retry.ts"),
      ]);
      const f1 = fixOk(2, 90, 60);
      const r2 = review(5, 58, 50, "changes", sha(1262), [
        finding("major", "A retry can charge twice after a timeout", "src/payments/charge.ts"),
        finding("nit", "Constant name", null),
      ]);
      return B(126, 205, "Payment retries", { stage: "fix", batch: m(3, "active", 2), reason: "fix_server_busy", since: ago(50),
        past: [["up_next", "slot", ago(125)], ["working", "agent", ago(120)], ["review", "agent", ago(98)], ["fix", "agent", ago(90)],
          ["review", "agent", ago(58)]],
        runs: [work, r1, f1, r2], pr: { number: 91, headSha: sha(1262) }, line: "Fix 2 waits for linux-2" });
    })(),
    (() => {
      const runs = [workOk(1, 200, 180)];
      for (let i = 0; i < 3; i += 1) {
        runs.push(review(5, 178 - i * 40, 172 - i * 40, "changes", sha(1270 + i)));
        runs.push(fixOk(1, 170 - i * 40, 150 - i * 40));
      }
      runs.push(review(5, 58, 52, "changes", sha(1279), [finding("major", "Page size is ignored on the last page", "src/orders/page.ts")]));
      return S(127, 426, "Order history paging", { stage: "fix", batch: m(7, "active", 15), hold: "owner", reason: "owner_decision",
        since: ago(52), past: [["up_next", "slot", ago(210)], ["working", "agent", ago(200)], ["review", "agent", ago(178)],
          ["fix", "agent", ago(170)], ["review", "agent", ago(58)]],
        runs, pr: { number: 449, headSha: sha(1279) }, line: "3 of 3 fix rounds used · needs you" });
    })(),
    // ---- Gate and merge (slice 1: merge by the owner)
    S(128, 425, "Dark mode toggle", { stage: "merge", batch: m(7, "active", 16), hold: "owner", reason: "owner_decision", since: ago(6),
      past: [["up_next", "slot", ago(70)], ["working", "agent", ago(50)], ["review", "agent", ago(15)]],
      runs: [workOk(2, 50, 16), review(5, 15, 6, "approve", sha(128))], pr: { number: 451, headSha: sha(128) },
      line: "Approved · ready to merge" }),
    S(129, 424, "Invoice footer text", { stage: "merge", batch: m(7, "active", 17), hold: "owner", reason: "owner_decision", since: ago(3),
      past: [["up_next", "slot", ago(90)], ["working", "agent", ago(80)], ["review", "agent", ago(40)], ["merge", "owner", ago(30)]],
      runs: [workOk(1, 80, 41), review(5, 40, 30, "approve", sha(129))], pr: { number: 447, headSha: sha(129) },
      line: "Pull request closed · needs you" }),
    // ---- Done today
    S(130, 423, "Stock sync retry", { stage: "done", batch: m(7, "finished", 18), since: ago(20), closedAt: ago(20),
      past: [["working", "agent", ago(45)], ["review", "agent", ago(30)], ["merge", "owner", ago(25)]],
      runs: [workOk(2, 45, 31), review(1, 30, 25, "approve", sha(130))], pr: { number: 446, headSha: sha(130) }, line: "merged · clean" }),
    S(131, 422, "Login rate limit", { stage: "done", batch: m(7, "finished", 19), since: ago(45), closedAt: ago(45),
      past: [["working", "agent", ago(150)], ["review", "agent", ago(120)], ["fix", "agent", ago(110)], ["review", "agent", ago(90)],
        ["fix", "agent", ago(80)], ["review", "agent", ago(60)], ["merge", "owner", ago(50)]],
      runs: [workOk(3, 150, 121), review(1, 120, 111, "changes", sha(1311)), fixOk(3, 110, 91), review(1, 90, 81, "changes", sha(1312)),
        fixOk(3, 80, 61), review(1, 60, 50, "approve", sha(1313))],
      pr: { number: 444, headSha: sha(1313) }, line: "merged · 2 fix rounds" }),
    S(132, 421, "Legacy export cleanup", { stage: "dropped", batch: m(7, "finished", 20), since: ago(70), closedAt: ago(70),
      past: [["up_next", "slot", ago(118)], ["working", "agent", ago(110)], ["working", "owner", ago(80)]],
      runs: [run("work", "failed", { server: 2, startedAt: ago(110), endedAt: ago(80), errorClass: "no_report" })], line: "dropped by you" }),
    S(133, 419, "Header search box", { stage: "done", batch: m(6, "finished", 1), since: ago(205), closedAt: ago(205),
      past: [["working", "agent", ago(260)], ["review", "agent", ago(230)], ["merge", "owner", ago(215)]],
      runs: [workOk(1, 260, 231), review(5, 230, 215, "approve", sha(133))], pr: { number: 440, headSha: sha(133) }, line: "merged · clean" }),
    B(134, 218, "Tax id validation", { stage: "done", batch: m(2, "finished", 1), since: ago(310), closedAt: ago(310),
      past: [["working", "agent", ago(380)], ["review", "agent", ago(340)], ["merge", "owner", ago(320)]],
      runs: [workOk(2, 380, 341), review(1, 340, 320, "approve", sha(134))], pr: { number: 80, headSha: sha(134) }, line: "merged · clean" }),
    // ---- Not on the board: backlog, and a card finished yesterday
    S(190, 415, "Tax table import", { reason: "dependency_open", since: ago(600), deps: [101] }),
    B(191, 201, "Ledger export format", { reason: "dependency_open", since: ago(600), deps: [110] }),
    S(192, 417, "Tax report totals", { reason: "dependency_open", since: ago(600), deps: [190] }),
    S(193, 418, "Tax report download", { reason: "dependency_open", since: ago(600), deps: [190] }),
    B(194, 219, "Credit note numbering", { batch: m(2, "removed", 2), reason: "dependency_open", since: ago(300), deps: [110] }),
    B(195, 220, "Credit note PDF", { batch: m(2, "removed", 3), reason: "dependency_open", since: ago(300), deps: [110] }),
    S(196, 410, "Footer links", { stage: "done", since: w.dayStart - 120 * MINUTE, closedAt: w.dayStart - 120 * MINUTE,
      runs: [run("work", "succeeded", { server: 1, startedAt: w.dayStart - 150 * MINUTE, endedAt: w.dayStart - 130 * MINUTE })] }),
  ];
  w.needs = [
    { id: 401, kind: "batch_stuck", cardId: null, batchId: 4, openedAt: ago(80),
      summary: "Batch 4 is running, but none of its cards can move. Each one waits for something outside the batch." },
    { id: 402, kind: "attempts_used", cardId: 121, batchId: null, openedAt: ago(9),
      summary: "Both attempts ended without a report. The second agent exited without writing one." },
    { id: 403, kind: "fix_rounds_used", cardId: 127, batchId: null, openedAt: ago(52),
      summary: "Three fix rounds are used and the review still finds a major issue." },
    { id: 404, kind: "run_overdue", cardId: 119, batchId: null, openedAt: ago(10),
      summary: "The agent passed its deadline and is still running." },
    { id: 405, kind: "cancel_unclear", cardId: 118, batchId: null, openedAt: ago(10),
      summary: "A cancel was sent 25 minutes before this entry, and the runtime still reports the run as running." },
    { id: 406, kind: "run_failed", cardId: 120, batchId: null, openedAt: ago(12),
      summary: "The agent stopped without a report. One more attempt is allowed." },
    { id: 407, kind: "start_unclear", cardId: 117, batchId: null, openedAt: ago(5),
      summary: "A start was sent to mac-1, which is unreachable. It is unclear whether the agent runs." },
    { id: 408, kind: "blocked", cardId: 107, batchId: null, openedAt: ago(25),
      summary: "It builds on #415, which is not in any batch." },
    { id: 409, kind: "cannot_place", cardId: 108, batchId: null, openedAt: ago(15),
      summary: "It needs a macOS worker. The only one, mac-1, is unreachable." },
    { id: 410, kind: "ready_to_merge", cardId: 128, batchId: null, openedAt: ago(6),
      summary: "The review approved the pull request. Merge it on GitHub, or send it back with a note." },
    { id: 411, kind: "pr_closed", cardId: 129, batchId: null, openedAt: ago(3),
      summary: "Someone closed the pull request without merging it." },
  ];
  const lines: [Id | null, string][] = [
    [134, "#218 merged"], [133, "#419 merged"], [null, "Batch 6 done"], [null, "Batch 2 stopped by you"],
    [132, "#421 dropped by you"], [131, "#422 merged"], [null, "mac-1 unreachable"], [130, "#423 merged"],
    [121, "#449 attempt 2 failed: no report"], [120, "#448 failed: no report"], [118, "#446 cancel sent"],
    [119, "#447 passed its deadline"], [128, "#425 approved, ready to merge"], [117, "#445 start unclear"],
    [129, "#424 pull request closed"], [125, "#428 fix round 4 started on linux-3"], [null, "T3 Code degraded"],
  ];
  lines.forEach(([cardId, text], i) => w.activity.push({ id: 700 + i, at: ago(320 - i * 18), cardId, text }));
  return w;
}

// -----------------------------------------------------------------------------------------------------

/** The normal day as seen by the role viewer: every option, command and card action is disabled. */
export function viewerWorld(now = FIXED_CLOCK, boot = "sample-viewer-1"): World {
  return { ...normalWorld(now, boot), role: "viewer" };
}

/** Cards but no entries; empty lanes; a card with no runs yet. */
export function quietWorld(now = FIXED_CLOCK, boot = "sample-quiet-1"): World {
  const w = base(now, boot);
  const { ago, run } = counters(now, 3000, 7000);
  w.projects = [SHOP];
  w.servers = [server(1, "linux-1", [[11, "worker", 1], [12, "reviewer", 1]]), server(2, "vm-1", [[21, "worker", 1]])];
  w.batches = [{ id: 1, projectId: 1, name: "Batch 1", state: "running", parallelLimit: 2, startedAt: ago(40), finishedAt: null }];
  w.cards = [
    makeCard(201, 1, 12, "Contact form", { size: "S", batch: { id: 1, state: "queued", position: 3 }, reason: "batch_limit", since: ago(40) }),
    makeCard(202, 1, 10, "About page", { stage: "working", batch: { id: 1, state: "active", position: 1 }, reason: "agent_working",
      since: ago(25), past: [["up_next", "slot", ago(40)]],
      runs: [run("work", "running", { server: 1, slot: 11, startedAt: ago(25), deadlineAt: ago(-35) })] }),
    makeCard(203, 1, 11, "Price list", { stage: "working", batch: { id: 1, state: "active", position: 2 }, reason: "run_starting",
      since: ago(1), past: [["up_next", "slot", ago(40)]], runs: [run("work", "reserved", { server: 2, slot: 21, deadlineAt: ago(-5) })] }),
  ];
  w.activity = [
    { id: 1, at: ago(40), cardId: null, text: "Batch 1 started" },
    { id: 2, at: ago(25), cardId: 202, text: "#10 work started on linux-1" },
  ];
  return w;
}

/** A fresh installation: no projects, cards, batches, entries or servers. */
export function emptyWorld(now = FIXED_CLOCK, boot = "sample-empty-1"): World {
  const w = base(now, boot);
  w.runtimes = [{ name: "T3 Code", state: "down", checkedAt: now - 30_000 }];
  return w;
}

export const SCENARIOS = {
  normal: normalWorld,
  edges: edgesWorld,
  viewer: viewerWorld,
  quiet: quietWorld,
  empty: emptyWorld,
} as const;

export type ScenarioName = keyof typeof SCENARIOS;
