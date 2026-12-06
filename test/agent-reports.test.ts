import { updateCardTaskPullRequest } from "../src/db/task-source.ts";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { createAuthenticatedHandler, JSON_BODY_LIMIT } from "../src/auth/index.ts";
import {
  getRun, listCardHistory, listFindings, openDatabase, reserveRun, setCardPullRequest, setCardStage, transaction,
  transitionRun, type RunRow,
} from "../src/db/index.ts";
import { apply, defaultPolicy } from "../src/engine/index.ts";
import { openFindingsOf } from "../src/engine/want.ts";
import {
  createAgentReports, FakeT3CodeTransport, REPORT_PATH, reportedFact, reportInstructions, T3CodeRuntime, type AgentReport,
} from "../src/runtime/index.ts";
import { rawFixture } from "./support/db.ts";
import { cardViewFromDb } from "./support/engine-db.ts";

const HOST = "app.example";
const ORIGIN = ["https:", "", HOST].join("/");
const HEAD = "a".repeat(40);

interface RequestOptions {
  body: string | readonly Buffer[] | AsyncIterable<Buffer>;
  token?: string;
  path?: string;
  method?: string;
  headers?: Record<string, string | string[]>;
}

function fixture(t: TestContext) {
  const db = rawFixture(openDatabase(":memory:"));
  t.after(() => db.close());
  const signingKey = randomBytes(32);
  const reports = createAgentReports(db, signingKey, () => 30);
  const handle = createAuthenticatedHandler(db, { origins: [ORIGIN], bearerPost: reports.route }, (_req, res) => {
    res.writeHead(418).end();
  });

  function request(options: RequestOptions): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
    const chunks = typeof options.body === "string" ? [Buffer.from(options.body)] : options.body;
    const headers = {
      host: HOST,
      "content-type": "application/json",
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      ...options.headers,
    };
    const req = Object.assign(Readable.from(chunks), {
      url: options.path ?? REPORT_PATH,
      method: options.method ?? "POST",
      headers,
      headersDistinct: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value].flat()])),
    }) as unknown as IncomingMessage;
    return new Promise((resolve) => {
      let status = 200;
      const responseHeaders: Record<string, unknown> = {};
      const res = {
        headersSent: false,
        setHeader(name: string, value: unknown) {
          responseHeaders[name] = value;
        },
        writeHead(code: number) {
          status = code;
          res.headersSent = true;
          return res;
        },
        end(body = "") {
          resolve({ status, body, headers: responseHeaders });
        },
      };
      handle(req, res as unknown as ServerResponse);
    });
  }

  const first = transitionRun(db, 1, "starting", 10, "test");
  const second = reserveRun(db, { card_id: 2, kind: "review", deadline_at: 100, base_sha: HEAD }, 10);
  transitionRun(db, second.id, "starting", 11, "test");
  const workToken = reports.credential(first.id);
  const reviewToken = reports.credential(second.id);
  return { db, reports, request, signingKey, token: workToken, reviewToken, first, second };
}

function envelope(run: RunRow) {
  const { launch_key } = run;
  return { version: 1 as const, report_id: randomUUID(), run_id: run.id, card_id: run.card_id, launch_key };
}

function workReport(run: RunRow): AgentReport {
  return { ...envelope(run), role: "work", status: "done", result: { pr_number: 7, head_sha: HEAD, summary: "Ready for review" } };
}

function reviewReport(run: RunRow): AgentReport {
  return {
    ...envelope(run), role: "review", status: "done", result: {
      verdict: "changes", reviewed_sha: HEAD, findings: [
        { severity: "major", title: "Preserve the saved value", location: "src/example.ts:12" },
        { severity: "nit", title: "Clarify the label", location: null },
      ],
    },
  };
}

function signedBearer(signingKey: Uint8Array, runId: number, scope: readonly (number | string)[]): string {
  const signature = createHmac("sha256", signingKey).update(JSON.stringify(scope)).digest("base64url");
  return `${runId}.${signature}`;
}

test("report route checks host, bearer, origin, method and run scope before writing", async (t) => {
  const { db, request, token, first, second, reviewToken } = fixture(t);
  const report = workReport(first);
  const body = JSON.stringify(report);
  assert.equal((await request({ body })).status, 401);
  assert.equal((await request({ body, token: `${token}x` })).status, 401);
  assert.equal((await request({ body, token, headers: { host: "other.example" } })).status, 421);
  assert.equal((await request({ body, token, headers: { origin: "null" } })).status, 403);
  assert.equal((await request({ body, token, path: "/api/auth/session", method: "GET" })).status, 401);
  assert.equal((await request({ body, token, method: "GET" })).status, 401);
  assert.equal((await request({ body, token, headers: { authorization: [`Bearer ${token}`, `Bearer ${token}`] } })).status, 401);

  assert.equal((await request({ body, token: reviewToken })).status, 403);
  assert.equal((await request({ body: JSON.stringify(reviewReport(second)), token })).status, 403);
  assert.equal((await request({ body: JSON.stringify({ ...report, card_id: second.card_id }), token })).status, 403);
  assert.equal((await request({ body: JSON.stringify({ ...report, launch_key: "wrong-key" }), token })).status, 403);
  assert.equal((await request({ body: JSON.stringify({ ...reviewReport(second), ...envelope(first) }), token })).status, 403);
  assert.equal(getRun(db, first.id)?.result, null);
  assert.equal(getRun(db, second.id)?.result, null);
});

test("report route rejects malformed, unknown, and oversized inputs", async (t) => {
  const { db, request, token, reviewToken, first, second } = fixture(t);
  const work = workReport(first);
  const review = reviewReport(second);
  for (const body of [
    "{", "[]", "null", JSON.stringify({ ...work, version: 2 }), JSON.stringify({ ...work, extra: true }),
    JSON.stringify({ ...work, report_id: "bad-id" }), JSON.stringify({ ...work, status: "complete" }),
    JSON.stringify({ ...work, result: { ...work.result, pr_number: -1 } }),
    JSON.stringify({ ...work, result: { ...work.result, head_sha: "a".repeat(39) } }),
    JSON.stringify({ ...work, result: { ...work.result, extra: true } }),
    JSON.stringify({ ...work, result: { ...work.result, summary: "é".repeat(1025) } }),
  ]) {
    assert.equal((await request({ body, token })).status, 400);
  }
  const invalidUtf8 = Buffer.from([0x7b, 0x22, 0xc3, 0x22, 0x3a, 0x31, 0x7d]);
  assert.equal((await request({ body: [invalidUtf8], token })).status, 400);
  const findings = [{ severity: "major", title: "Clarify", unexpected: true }];
  assert.equal((await request({
    body: JSON.stringify({ ...review, result: { ...review.result, findings } }), token: reviewToken,
  })).status, 400);
  assert.equal((await request({
    body: JSON.stringify({ ...review, result: { ...review.result, findings: [{ severity: "high", title: "Clarify" }] } }),
    token: reviewToken,
  })).status, 400);
  assert.equal((await request({ body: "{}", token, headers: { "content-length": String(JSON_BODY_LIMIT + 1) } })).status, 413);
  const chunk = Buffer.alloc(JSON_BODY_LIMIT / 2, 32);
  assert.equal((await request({ body: [chunk, chunk, Buffer.from(" ")], token })).status, 413);
  assert.equal((await request({ body: "{}", token, headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal(getRun(db, first.id)?.result, null);
  assert.deepEqual(listFindings(db, second.id), []);
});

test("report credentials bind the card, launch key, and role separately from the run ID", async (t) => {
  const { request, signingKey, first } = fixture(t);
  const purpose = "agent-report-v1";
  const body = JSON.stringify(workReport(first));
  const send = (scope: readonly (number | string)[]) => {
    const bearer = signedBearer(signingKey, first.id, scope);
    return request({ body, token: bearer });
  };
  const { card_id, kind, launch_key } = first;

  assert.equal((await send([purpose, first.id])).status, 401);
  assert.equal((await send([purpose, first.id, card_id + 1, launch_key, kind])).status, 401);
  assert.equal((await send([purpose, first.id, card_id, "another-launch", kind])).status, 401);
  assert.equal((await send([purpose, first.id, card_id, launch_key, "review"])).status, 401);
  assert.equal((await send([purpose, first.id, card_id, launch_key, kind])).status, 204);
});

test("report credentials require the report purpose label", async (t) => {
  const { request, signingKey, first } = fixture(t);
  const scope = [first.id, first.card_id, first.launch_key, first.kind];
  const body = JSON.stringify(workReport(first));
  const send = (fields: readonly (number | string)[]) => {
    const bearer = signedBearer(signingKey, first.id, fields);
    return request({ body, token: bearer });
  };

  assert.equal((await send(scope)).status, 401);
  assert.equal((await send(["other-purpose", ...scope])).status, 401);
  assert.equal((await send(["agent-report-v1", ...scope])).status, 204);
});

test("report text rejects lone surrogates, controls, and bidirectional overrides", async (t) => {
  const { db, request, first, token, second, reviewToken } = fixture(t);
  const work = workReport(first);
  const review = reviewReport(second);
  const blocked = { ...envelope(first), role: "work", status: "blocked" };
  const send = (value: object, bearer = token) => request({ token: bearer, body: JSON.stringify(value) });
  for (const invalid of ["broken \uD800", "control \u0000 here", "bidi \u202E here"]) {
    assert.equal((await send({ ...work, result: { ...work.result, summary: invalid } })).status, 400);
    assert.equal((await send({ ...blocked, result: { reason: invalid } })).status, 400);
    assert.equal((await send({
      ...review, result: { ...review.result, findings: [{ severity: "major", title: invalid }] },
    }, reviewToken)).status, 400);
    assert.equal((await send({
      ...review, result: { ...review.result, findings: [{ severity: "major", title: "ok", location: invalid }] },
    }, reviewToken)).status, 400, "locations are checked like titles");
  }
  assert.equal(getRun(db, first.id)?.report_id, null);
  assert.deepEqual(listFindings(db, second.id), []);

  const title = "Legitimate Unicode \u{1F642}";
  assert.equal((await send({
    ...review, result: { ...review.result, findings: [{ severity: "major", title }] },
  }, reviewToken)).status, 204);
  assert.equal(listFindings(db, second.id)[0]?.title, title);
});

test("accepted review reports store the result and findings once and feed the engine and adapter", async (t) => {
  const { db, reports, request, signingKey, reviewToken, second } = fixture(t);
  setCardPullRequest(db, second.card_id, { pr_number: 7, head_sha: HEAD });
  updateCardTaskPullRequest(db, second.card_id, JSON.stringify([7, "open", HEAD]));
  setCardStage(db, second.card_id, { stage: "review", waiting_on: "agent", at: 20, actor: "test" });
  transitionRun(db, second.id, "unknown", 21, "test");
  const report = reviewReport(second);
  const body = JSON.stringify(report);
  const submit = () => request({ body, token: reviewToken });
  assert.deepEqual((await Promise.all([submit(), submit()])).map(({ status }) => status), [204, 204]);
  assert.equal(createAgentReports(db, signingKey).credential(second.id), reviewToken);
  assert.equal(getRun(db, second.id)?.report_id, report.report_id);
  assert.equal(getRun(db, second.id)?.result, JSON.stringify(report.result));
  assert.deepEqual(listFindings(db, second.id).map(({ severity, title, location }) => ({ severity, title, location })), [
    { severity: "major", title: "Preserve the saved value", location: "src/example.ts:12" },
    { severity: "nit", title: "Clarify the label", location: null },
  ]);
  const events = listCardHistory(db, second.card_id).filter((event) => event.kind === "RunReported");
  assert.equal(events.length, 1);
  assert.equal(events[0].data, null);
  assert.deepEqual(reports.result(second.launch_key), report);

  const runtime = new T3CodeRuntime(new FakeT3CodeTransport(), reports.result);
  const handle = await runtime.start({ launchKey: second.launch_key, project: "example", prompt: "Review." });
  assert.deepEqual(await runtime.result(handle), report);

  const outcome = apply(cardViewFromDb(db, second.card_id), reportedFact(report), 30, defaultPolicy("test"));
  assert.ok(outcome.changes.some((change) => change.type === "card_stage" && change.to === "fix"));
  assert.ok(!outcome.changes.some((change) => change.type === "finding_add"));
  const closed = outcome.changes.find((change) => change.type === "run_state");
  assert.ok(closed?.type === "run_state");
  transitionRun(db, second.id, closed.to, 31, "test", closed.patch);
  assert.equal(openFindingsOf(cardViewFromDb(db, second.card_id)).length, 2);
  assert.equal((await submit()).status, 204);
  assert.equal((await request({ body: JSON.stringify({ ...report, report_id: randomUUID() }), token: reviewToken })).status, 409);
});

test("findings from a stale review are kept in history without feeding a fix", async (t) => {
  const { db, reports, request, reviewToken, second } = fixture(t);
  setCardPullRequest(db, second.card_id, { pr_number: 7, head_sha: "b".repeat(40) });
  setCardStage(db, second.card_id, { stage: "review", waiting_on: "agent", at: 20, actor: "test" });
  const report = reviewReport(second);
  assert.equal((await request({ token: reviewToken, body: JSON.stringify(report) })).status, 204);

  const view = cardViewFromDb(db, second.card_id);
  assert.deepEqual(openFindingsOf(view), []);
  const outcome = apply(view, reportedFact(report), 30, defaultPolicy("test"));
  const closed = outcome.changes.find((change) => change.type === "run_state");
  assert.ok(closed?.type === "run_state");
  assert.equal(closed.to, "succeeded");
  assert.equal(closed.patch?.error_class, "stale_commit");
  transitionRun(db, second.id, closed.to, 31, "test", closed.patch);
  assert.deepEqual(reports.result(second.launch_key), report);
  assert.equal(listFindings(db, second.id).length, 2);
  assert.deepEqual(openFindingsOf(cardViewFromDb(db, second.card_id)), []);
});

test("conflicting replays fail and a reserved run cannot submit a report", async (t) => {
  const { db, reports, request, token, reviewToken, first, second } = fixture(t);
  const report = workReport(first);
  const send = (value: object, bearer = token) => request({ token: bearer, body: JSON.stringify(value) });
  assert.equal((await send(report)).status, 204);
  assert.equal((await send({ ...report, result: { ...report.result, summary: "Changed text" } })).status, 409);
  assert.equal((await send({ ...reviewReport(second), report_id: report.report_id }, reviewToken)).status, 409);
  assert.equal(getRun(db, first.id)?.result, JSON.stringify(report.result));
  const reserved = reserveRun(db, { card_id: 3, kind: "work", deadline_at: 100 }, 10);
  assert.equal((await send(workReport(reserved), reports.credential(reserved.id))).status, 409);
  assert.deepEqual(listFindings(db, second.id), []);
});

test("a second report on an open run returns a conflict", async (t) => {
  const { db, reports, request, token, first } = fixture(t);
  const report = workReport(first);
  const send = (value: object) => request({ token, body: JSON.stringify(value) });
  assert.equal((await send(report)).status, 204);
  assert.equal(getRun(db, first.id)?.state, "starting");
  assert.equal((await send({ ...report, report_id: randomUUID() })).status, 409);
  assert.deepEqual(reports.pending(), [report]);
});

test("bridge bearers only authorize one report while their run is open", async (t) => {
  const { db, reports, request, first, second, signingKey } = fixture(t);
  const firstBearer = reports.bridgeCredential(first.id);
  const reviewCap = reports.bridgeCredential(second.id);
  const report = workReport(first);
  const submit = (token: string, value: object = report) => request({ token, body: JSON.stringify(value) });

  assert.equal(createAgentReports(db, signingKey).bridgeCredential(first.id), firstBearer);
  assert.equal((await submit(firstBearer.replace(/^bridge\./, ""))).status, 401);
  assert.equal((await submit(reviewCap)).status, 403);
  assert.equal((await submit(firstBearer)).status, 204);
  assert.equal((await submit(firstBearer)).status, 204);
  assert.equal((await submit(firstBearer, { ...report, report_id: randomUUID() })).status, 409);
  transitionRun(db, first.id, "cancelled", 31, "CancelConfirmed");
  assert.deepEqual(reports.route.authenticate(firstBearer), { id: first.id, scope: "bridge" });
  assert.equal((await submit(firstBearer)).status, 401);
  assert.throws(() => reports.bridgeCredential(first.id), /unavailable/);

  const closeWhileReading = async function* () {
    transitionRun(db, second.id, "cancelled", 31, "CancelConfirmed");
    yield Buffer.from(JSON.stringify(reviewReport(second)));
  };
  assert.equal((await request({ token: reviewCap, body: closeWhileReading() })).status, 401);
  assert.equal(reports.result(second.launch_key), undefined);
  assert.deepEqual(reports.pending(), [report]);
});

test("a report received before cancellation stays pending until the engine consumes it", async (t) => {
  const { db, reports, request, token, first, signingKey } = fixture(t);
  const report = workReport(first);
  const submit = () => request({ token, body: JSON.stringify(report) });
  assert.equal((await submit()).status, 204);
  transitionRun(db, first.id, "cancelled", 31, "CancelConfirmed");

  const restarted = createAgentReports(db, signingKey);
  assert.deepEqual(restarted.pending(), [report]);
  assert.equal((await submit()).status, 204);
  assert.equal(getRun(db, first.id)?.report_applied_at, null);
  const outcome = apply(cardViewFromDb(db, first.card_id), reportedFact(restarted.pending()[0]), 32, defaultPolicy("test"));
  assert.equal(outcome.reason, "late");
  assert.deepEqual(outcome.changes, []);

  assert.throws(() => transaction(db, () => {
    assert.equal(restarted.markApplied(report.report_id, 32), true);
    throw new Error("Engine transaction rolled back.");
  }), /Engine transaction rolled back/);
  assert.deepEqual(reports.pending(), [report]);
  assert.equal(restarted.markApplied(report.report_id, 33), true);
  assert.equal(restarted.markApplied(report.report_id, 34), false);
  assert.equal(getRun(db, first.id)?.report_applied_at, 33);
  assert.deepEqual(reports.pending(), []);
  assert.equal((await submit()).status, 204);
});

test("the first report after confirmed cancellation is kept and audited as late", async (t) => {
  const { db, reports, request, second, reviewToken } = fixture(t);
  const previous = { summary: "Existing result" };
  transitionRun(db, second.id, "cancelled", 20, "CancelConfirmed", { result: previous });
  const report = reviewReport(second);
  const submit = () => request({ body: JSON.stringify(report), token: reviewToken });
  assert.equal((await submit()).status, 204);
  assert.equal((await submit()).status, 204);
  assert.deepEqual(reports.pending(), [report]);
  assert.deepEqual(reports.result(second.launch_key), report);
  assert.equal(getRun(db, second.id)?.result, JSON.stringify(previous));
  assert.equal(getRun(db, second.id)?.state, "cancelled");
  assert.deepEqual(listFindings(db, second.id), []);
  const events = listCardHistory(db, second.card_id).filter((event) => event.kind.startsWith("RunReported"));
  assert.deepEqual(events.map(({ kind, run_id, data }) => ({ kind, run_id, data })), [
    { kind: "RunReportedLate", run_id: second.id, data: null },
  ]);
});

test("a blocked report becomes a run failure fact, and report storage rolls back on failure", async (t) => {
  const { db, reports, request, first, token, second, reviewToken } = fixture(t);
  const blocked: AgentReport = {
    ...envelope(first), role: "work", status: "blocked", result: { reason: "Waiting for a required decision." },
  };
  assert.equal((await request({ token, body: JSON.stringify(blocked) })).status, 204);
  assert.deepEqual(reports.result(first.launch_key), blocked);
  const outcome = apply(cardViewFromDb(db, first.card_id), reportedFact(blocked), 30, defaultPolicy("test"));
  assert.ok(outcome.changes.some((change) => change.type === "run_state" && change.to === "failed" &&
    change.patch?.error_class === "agent_blocked"));
  assert.ok(outcome.changes.some((change) => change.type === "need_open" && change.kind === "run_failed"));

  const review = reviewReport(second);
  db.exec(`CREATE TEMP TRIGGER refuse_second_finding BEFORE INSERT ON review_finding
    WHEN NEW.severity = 'nit' BEGIN SELECT RAISE(ABORT, 'private storage detail'); END`);
  const post = () => request({ token: reviewToken, body: JSON.stringify(review) });
  const failure = await post();
  assert.equal(failure.status, 500);
  assert.equal(failure.body, "");
  assert.ok(!JSON.stringify(failure.headers).includes(reviewToken));
  assert.equal(getRun(db, second.id)?.report_id, null);
  assert.equal(getRun(db, second.id)?.result, null);
  assert.deepEqual(listFindings(db, second.id), []);
  assert.equal(listCardHistory(db, second.card_id).filter((event) => event.kind === "RunReported").length, 0);
  db.exec("DROP TRIGGER refuse_second_finding");
  assert.equal((await post()).status, 204);
  assert.equal(listFindings(db, second.id).length, 2);
});

test("a fix report supplies a full commit and distinct addressed findings", async (t) => {
  const { db, reports, request } = fixture(t);
  const fix = reserveRun(db, { card_id: 3, kind: "fix", deadline_at: 100 }, 10);
  transitionRun(db, fix.id, "starting", 11, "test");
  const fixToken = reports.credential(fix.id);
  const report: AgentReport = {
    ...envelope(fix), role: "fix", status: "done", result: { head_sha: HEAD, addressed: [2, 1] },
  };
  const invalid = { ...report, result: { ...report.result, addressed: [1, 1] } };
  assert.equal((await request({ token: fixToken, body: JSON.stringify(invalid) })).status, 400);
  assert.equal((await request({ token: fixToken, body: JSON.stringify(report) })).status, 204);
  assert.deepEqual(reports.result(fix.launch_key)?.result, { head_sha: HEAD, addressed: [1, 2] });
});

test("instructions include the run identity and role payload without its delivery credential", (t) => {
  const { second, reviewToken } = fixture(t);
  const { id, card_id, launch_key } = second;
  const instructions = reportInstructions({ run_id: id, card_id, launch_key, role: "review" });
  assert.ok(instructions.includes(second.launch_key));
  assert.match(instructions, /reviewed_sha/);
  assert.match(instructions, /report_id/);
  assert.doesNotMatch(instructions, /APP_REPORT_TOKEN|APP_REPORT_URL|node --input-type/);
  assert.match(instructions, /Use the appended report command/);
  assert.match(instructions, /HTTP 400, fix the report/);
  assert.match(instructions, /HTTP 401, 403, 409, or 410, stop sending/);
  assert.match(instructions, /HTTP 5xx or an unclear reply, retry with the same report and report_id/);
  assert.ok(!instructions.includes(reviewToken));
});
