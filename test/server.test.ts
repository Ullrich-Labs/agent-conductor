import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { bootstrapAdmin, createAuthenticatedHandler } from "../src/auth/index.ts";
import {
  acquireLease, addCardToBatch, addSlot, enqueueOutbox, getCard, getInstallationId, getNeedsOwner, getOpenRun, getRun,
  getSecretRevision, getSettingValue, insertBatch, insertCard, insertHost, insertProject, listActiveSlots, listAudit, listCardRuns,
  listBatches, listOpenNeedsOwner, listOutboxInState, listOwnerActions, moveOutbox, openDatabase, openNeedsOwner, putSecret, readTransaction,
  recordEvent, reserveRun, setCardHold, setCardPullRequest, setCardStage, setCardWaitingOn, setPublication, setProjectEnabled, transitionRun, writeSettingValue, type Db,
} from "../src/db/index.ts";
import { updateCardTaskPullRequest } from "../src/db/task-source.ts";
import { acquireLoopOwner } from "../src/db/loop-owner.ts";
import { createConfiguredApp } from "../src/index.ts";
import {
  createAgentReports, FakeAgentRuntime, FakeT3CodeTransport, REPORT_PATH, T3CodeBridge, type ReportRelayRecovery, type RuntimeStart,
} from "../src/runtime/index.ts";
import { applyFact, applyTaskFact } from "../src/loop/facts.ts";
import type { LoopOptions } from "../src/loop/index.ts";
import { GitHubTaskSource, syncProjectTasks } from "../src/task-source/index.ts";
import { defaultPolicy } from "../src/engine/index.ts";
import { applyOps } from "../src/now/apply.ts";
import type { NowSnapshot, StreamMessage } from "../src/now/contract.ts";
import { checkSnapshot } from "./fixtures/now/rules.ts";
import { FIXED_CLOCK, SCENARIOS } from "./fixtures/now/scenarios.ts";
import { assemble as sampleNow } from "./fixtures/now/world.ts";
import { applySettingsOps } from "../src/settings/apply.ts";
import type { SettingsMessage, SettingsSnapshot } from "../src/settings/contract.ts";
import { SETTINGS_SCENARIOS } from "./fixtures/settings/scenarios.ts";
import { assemble as sampleSettings, CHOICES } from "./fixtures/settings/world.ts";
import { CONNECTIONS, TEST_TIMEOUT_MS } from "../src/server/settings-data.ts";
import { stopServing } from "../src/server/shutdown.ts";
import { storedTaskSource } from "../src/server/task-source.ts";
import { dayStartAt } from "../src/server/now-view.ts";
import { renderSettingsPage } from "../src/web/settings-view.ts";
import { cursor, dispatch, fixture, ORIGIN, session } from "./support/server-http.ts";
import { databaseNowWorld, seedNow, seedSettings } from "./support/server-worlds.ts";

for (const [name, make] of Object.entries(SCENARIOS)) {
  test(`Now ${name} follows the snapshot contract with scenario rows in SQLite`, async (t) => {
    const world = databaseNowWorld(make());
    const { app, request, viewer } = fixture(t, world.now, (db) => seedNow(db, world), {}, world.role);
    if (world.runtimes.length) app.setRuntimeHealth(world.runtimes);
    const s = (await request("/api/now", viewer)).json<NowSnapshot>();
    assert.deepEqual(checkSnapshot(s), []);
    const expected = sampleNow(world);
    assert.deepEqual(s.cards.map((c) => c.id).sort(), expected.cards.map((c) => c.id).sort());
    assert.deepEqual(s.lanes, expected.lanes);
    assert.deepEqual(s.servers, expected.servers);
    assert.deepEqual(s.status, expected.status);
    assert.deepEqual(s.needs, expected.needs.map((n) => ({
      ...n, options: n.options.map((o) => o.id === "wait_longer" ? { ...o, label: "Wait longer" } : o),
      stuck: n.stuck?.map((item) => ({ ...item, waiting: { ...item.waiting,
        text: s.cards.find((c) => c.id === item.cardId)!.waiting.text } })) ?? null,
    })));
    for (const card of s.cards) {
      const original = expected.cards.find((c) => c.id === card.id)!;
      assert.deepEqual(card.rounds, original.rounds);
      assert.deepEqual(card.openFindings, original.openFindings);
      assert.equal(card.stageSince, original.stageSince);
      assert.equal(card.detail.firstStartedAt, original.detail.firstStartedAt);
      assert.equal(card.pr?.number, original.pr?.number);
      assert.deepEqual(card.detail.intervals, original.detail.intervals);
    }
  });
}

for (const [name, make] of Object.entries(SETTINGS_SCENARIOS)) {
  test(`Settings ${name} derives state, counts and permissions from SQLite`, async (t) => {
    const world = make();
    const f = fixture(t, world.now, (db) => seedSettings(db, world), { choices: CHOICES }, world.role);
    const s = (await f.request("/api/settings", f.viewer)).json<SettingsSnapshot>();
    const expected = sampleSettings(world);
    assert.deepEqual(s.checklist, expected.checklist);
    assert.deepEqual(s.create, expected.create);
    assert.deepEqual(s.choices, expected.choices);
    assert.equal(s.connections.find((c) => c.kind === "owner_alert")?.ownerAlerts?.enabled, false);
    assert.deepEqual(s.connections.filter((c) => c.kind !== "owner_alert").map((c) => [c.id, c.state, c.keys, c.test?.state, c.commands]),
      expected.connections.map((c) => [c.id, c.state, c.keys, c.test?.state, c.commands]));
    assert.deepEqual(s.projects.map((p) => [p.id, p.rules, p.enabled, p.test?.state, p.commands]),
      expected.projects.map((p) => [p.id, p.rules, p.enabled, p.test?.state, p.commands]));
    assert.deepEqual(s.servers.map((h) => [h.id, h.state, h.slots, h.test?.state, h.commands]),
      expected.servers.map((h) => [h.id, h.state, h.slots, h.test?.state, h.commands]));
    assert.deepEqual(s.audit.map((a) => [a.id, a.user]), expected.audit.map((a) => [a.id, a.user]));
  });
}

test("the real auth boundary surrounds every app route, and checks Host, Origin and JSON", async (t) => {
  const at = FIXED_CLOCK;
  const f = fixture(t, at, undefined, { asset: (path) => path === "/" ? { type: "text/html", body: "page" } : undefined });
  for (const [path, method] of [
    ["/", "GET"], ["/settings", "GET"], ["/static/styles.css", "GET"], ["/app/web/main.js", "GET"],
    ["/favicon.ico", "GET"], ["/api/now", "GET"], ["/api/settings", "GET"],
    ["/api/now/stream", "GET"], ["/api/settings/stream", "GET"], ["/api/needs/1/decide", "POST"],
    ["/api/batches/1/command", "POST"], ["/api/settings/command", "POST"], ["/api/other", "HEAD"],
  ]) {
    assert.equal((await f.request(path, { method })).statusCode, 401, path);
  }
  assert.equal((await f.request("/", { ...f.admin, headers: { host: "foreign" } })).statusCode, 421);
  assert.equal((await f.request("/", f.admin)).chunks.join(""), "page");
  assert.equal((await f.request("/api/settings/command", {
    ...f.admin, method: "POST", body: {}, headers: { origin: "null" },
  })).statusCode, 403);
  assert.equal((await f.request("/api/settings/command", {
    ...f.admin, method: "POST", raw: "anything", headers: { "content-type": "text/plain" },
  })).statusCode, 400);
  assert.deepEqual((await f.request("/api/settings/command", {
    ...f.admin, method: "POST", raw: "{",
  })).json(), { error: "Send a JSON object.", field: null });
});

test("unauthenticated screen redirects honor the client's HTML preference", async (t) => {
  const f = fixture(t, FIXED_CLOCK, undefined, {
    asset: (path) => path === "/sign-in" ? { type: "text/html", body: "Sign in" } : undefined,
  });
  for (const [path, location] of [["/", "/sign-in"], ["/settings", "/sign-in?next=/settings"]]) {
    for (const accept of [
      "text/html;q=0",
      "application/json, text/html;q=0.000, */*;q=1",
      'text/html;profile="a,b";q=0',
      String.raw`text/html;profile="a\",b";q=0`,
    ]) {
      const response = await f.request(path, { headers: { accept } });
      assert.equal(response.statusCode, 401, `${path} with ${accept}`);
      assert.equal(response.headers.has("location"), false);
      assert.deepEqual(response.chunks, []);
    }
    for (const accept of [
      "text/html",
      "application/json, text/html;q=0.5",
      'text/html;profile="a;q=0;b";q=0.5',
      String.raw`application/json;profile="a\\", text/html;q=0.5`,
    ]) {
      const response = await f.request(path, { headers: { accept } });
      assert.equal(response.statusCode, 302, `${path} with ${accept}`);
      assert.equal(response.headers.get("location"), location);
    }
  }
  for (const path of ["/api/now", "/api/settings"]) {
    const response = await f.request(path, { headers: { accept: "text/html" } });
    assert.equal(response.statusCode, 401, path);
    assert.equal(response.headers.has("location"), false);
    assert.deepEqual(response.chunks, []);
  }
});

test("offline bootstrap creates the only first admin and that account can sign in", async (t) => {
  const passphrase = randomBytes(24).toString("hex");
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const id = await bootstrapAdmin(db, "first-admin", passphrase, FIXED_CLOCK);
  assert.equal(id, 1);
  await assert.rejects(() => bootstrapAdmin(db, "another-admin", passphrase, FIXED_CLOCK), /Bootstrap unavailable/);
  const handler = createAuthenticatedHandler(db, { origins: [ORIGIN], now: () => FIXED_CLOCK },
    (_req, res) => { res.writeHead(204).end(); });
  const signedIn = await dispatch(handler, "/api/auth/session", { method: "POST", body: { name: "first-admin", password: passphrase } });
  assert.equal(signedIn.statusCode, 204);
  const cookie = String(signedIn.headers.get("set-cookie")).split(";")[0];
  assert.equal((await dispatch(handler, "/", { cookie })).statusCode, 204);
});

function newCard(db: Db, at: number, number: number, projectId = 1): number {
  const sourceKey = String(number);
  return insertCard(db, {
    project_id: projectId, source_key: sourceKey, title: `Work item ${number}`,
    url: `https://github.com/example/work/issues/${number}`,
  }, at, "fixture");
}

test("a commit publishes both views atomically and a rollback consumes no sequence", async (t) => {
  const f = fixture(t, FIXED_CLOCK);
  const board = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  const settings = (await f.request("/api/settings", f.admin)).json<SettingsSnapshot>();
  assert.equal(board.seq, 0);
  assert.equal(settings.seq, 0);
  assert.notEqual(board.boot, settings.boot);
  const a = await f.request(cursor("now", board), f.admin);
  const b = await f.request(cursor("settings", settings), f.admin);
  assert.equal(a.writableEnded, false);
  assert.equal(b.writableEnded, false);
  assert.throws(() => f.app.write(() => {
    insertProject(f.db, { name: "aborted", repo: "example/aborted" }, FIXED_CLOCK);
    throw new Error("abort");
  }), /abort/);
  assert.throws(() => f.app.write(() => {
    f.db.exec("PRAGMA defer_foreign_keys = ON");
    insertProject(f.db, { name: "invalid", repo: "example/invalid" }, FIXED_CLOCK);
    enqueueOutbox(f.db, { kind: "alert", dedupe_key: "bad-row", payload: {}, card_id: 9001 }, FIXED_CLOCK);
  }), /FOREIGN KEY/);
  f.app.write(() => {
    insertProject(f.db, { name: "work", repo: "example/work" }, FIXED_CLOCK, f.admin.id);
    newCard(f.db, FIXED_CLOCK, 1);
    newCard(f.db, FIXED_CLOCK, 2);
  });
  f.app.write(() => f.db.exec("UPDATE project SET task_sync_revision = task_sync_revision + 1"));
  const changes = a.messages<StreamMessage>();
  const updates = b.messages<SettingsMessage>();
  assert.equal(changes.length, 1);
  assert.equal(updates.length, 1);
  assert.equal(changes[0].type, "change");
  assert.equal(updates[0].type, "change");
  assert.equal(changes[0].seq, 1);
  assert.equal(updates[0].seq, 1);
  assert.deepEqual({ ...applyOps(board, changes[0].ops), seq: 1 }, (await f.request("/api/now", f.admin)).json());
  assert.deepEqual({ ...applySettingsOps(settings, updates[0].ops), seq: 1 }, (await f.request("/api/settings", f.admin)).json());
});

test("replay resumes from the last applied sequence after a disconnect mid-replay", async (t) => {
  const f = fixture(t, FIXED_CLOCK, (db) => { insertProject(db, { name: "work", repo: "example/work" }, FIXED_CLOCK); });
  const start = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  for (let i = 1; i <= 3; i++) f.app.write(() => newCard(f.db, FIXED_CLOCK, i));
  const interrupted = await f.request(cursor("now", start), { ...f.admin, blockAfter: 1 });
  f.app.write(() => newCard(f.db, FIXED_CLOCK, 4));
  const applied = interrupted.messages<StreamMessage>();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].type, "change");
  let snapshot = { ...applyOps(start, applied[0].ops), seq: applied[0].seq };
  interrupted.destroy();
  const next = await f.request(cursor("now", snapshot), { ...f.admin, blockAfter: 1 });
  f.app.write(() => newCard(f.db, FIXED_CLOCK, 5));
  next.drain();
  const replay = next.messages<StreamMessage>().filter((m) => m.type === "change");
  assert.deepEqual(replay.map((m) => m.seq), [2, 3, 4, 5]);
  for (const change of replay) snapshot = { ...applyOps(snapshot, change.ops), seq: change.seq };
  assert.deepEqual(snapshot, (await f.request("/api/now", f.admin)).json());
  const otherBoot = await f.request(cursor("now", { ...start, boot: "old-boot" }), f.admin);
  assert.deepEqual(otherBoot.messages(), [{ type: "reload", boot: start.boot }]);
  assert.equal(otherBoot.writableEnded, true);
});

test("a stale Add to a new draft batch action refuses a disabled project", async (t) => {
  const f = fixture(t, FIXED_CLOCK);
  const { project, card, need } = f.app.write(() => {
    const project = insertProject(f.db, { name: "Example", repo: "example/tasks" }, FIXED_CLOCK);
    const card = insertCard(f.db, { project_id: project, source_key: "1", title: "Task",
      url: "https://github.com/example/tasks/issues/1" }, FIXED_CLOCK, "test");
    setCardStage(f.db, card, { stage: "working", waiting_on: "slot", at: FIXED_CLOCK, actor: "test" });
    const cause = recordEvent(f.db, { kind: "test", card_id: card, at: FIXED_CLOCK, actor: "test" });
    const need = openNeedsOwner(f.db, { card_id: card, kind: "wait_overdue", reason: "Work is outside a batch.",
      options: ["add_to_new_batch"], cause_event_id: cause }, FIXED_CLOCK);
    return { project, card, need };
  });
  const snapshot = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  assert.ok(snapshot.needs.find(({ id }) => id === need)?.options.some(({ id }) => id === "add_to_new_batch"));
  f.app.write(() => setProjectEnabled(f.db, project, false, FIXED_CLOCK));
  const response = await f.request(`/api/needs/${need}/decide`, {
    ...f.admin, method: "POST", body: { optionId: "add_to_new_batch" },
  });
  assert.equal(response.statusCode, 409);
  assert.match(response.chunks.join(""), /Enable the project/);
  assert.deepEqual(listBatches(f.db, project), []);
  assert.equal(getNeedsOwner(f.db, need)?.resolved_at, null);
  assert.equal(getCard(f.db, card)?.stage, "working");
});

test("the replay window reloads on gaps and accepts its exact oldest cursor", async (t) => {
  const f = fixture(t, FIXED_CLOCK);
  const s = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  for (let i = 0; i < 501; i++) {
    f.app.setRuntimeHealth([{ name: "Runtime", state: "connected", checkedAt: FIXED_CLOCK + i }]);
  }
  const missing = await f.request(cursor("now", s), f.admin);
  assert.deepEqual(missing.messages(), [{ type: "reload", boot: s.boot }]);
  assert.equal(missing.writableEnded, true);
  assert.deepEqual((await f.request(cursor("now", s, 502), f.admin)).messages(), [{ type: "reload", boot: s.boot }]);
  const earliest = await f.request(cursor("now", s, 1), f.admin);
  const replay = earliest.messages<StreamMessage>().filter((message) => message.type === "change");
  assert.equal(replay.length, 500);
  assert.equal(replay[0].seq, 2);
  assert.equal(replay[499].seq, 501);
  f.app.tick();
  assert.deepEqual(earliest.messages().at(-1), { type: "beat", boot: s.boot, seq: 501, serverTime: FIXED_CLOCK });
});

test("role and session changes close both streams, and only the current access can replay", async (t) => {
  const f = fixture(t, FIXED_CLOCK, undefined, {}, "operator");
  const s = (await f.request("/api/now", f.viewer)).json<NowSnapshot>();
  const settings = (await f.request("/api/settings", f.viewer)).json<SettingsSnapshot>();
  const a = await f.request(cursor("now", s), f.viewer);
  const b = await f.request(cursor("settings", settings), f.viewer);
  f.app.write(() => {
    const project = insertProject(f.db, { name: "work", repo: "example/work" }, FIXED_CLOCK);
    insertBatch(f.db, { name: "First batch", project_id: project }, FIXED_CLOCK);
    newCard(f.db, FIXED_CLOCK, 1);
  });
  const change = a.messages<StreamMessage>()[0];
  assert.equal(change.type, "change");
  assert.equal(change.ops.find((op) => op.op === "card.put")?.card.detail.actions[0].enabled, true);
  const crossSession = await f.request(cursor("now", s), f.admin);
  assert.deepEqual(crossSession.messages(), [{ type: "reload", boot: s.boot }]);
  assert.equal((await f.request(`/api/auth/users/${f.viewer.id}/role`, {
    ...f.admin, method: "PUT", body: { role: "viewer" },
  })).statusCode, 204);
  assert.equal(a.writableEnded, true);
  assert.equal(b.writableEnded, true);
  assert.deepEqual((await f.request(cursor("now", s), f.viewer)).messages(), [{ type: "reload", boot: s.boot }]);
  const current = (await f.request("/api/now", f.viewer)).json<NowSnapshot>();
  const newSettings = (await f.request("/api/settings", f.viewer)).json<SettingsSnapshot>();
  const replay = await f.request(cursor("now", current, s.seq), f.viewer);
  const member = replay.messages<StreamMessage>()[0];
  assert.equal(member.type, "change");
  assert.equal(member.ops.find((op) => op.op === "card.put")?.card.detail.actions[0].enabled, false);
  assert.equal(newSettings.create.project.enabled, false);
  assert.equal((await f.request("/api/settings/command", { ...f.viewer, method: "POST", body: { command: "test" } })).statusCode, 403);
  assert.equal((await f.request("/api/auth/session", { ...f.viewer, method: "DELETE" })).statusCode, 204);
  assert.equal(replay.writableEnded, true);
  assert.equal((await f.request(cursor("now", current), f.viewer)).statusCode, 401);
  assert.equal((await f.request("/api/settings", f.viewer)).statusCode, 401);
});

test("day rollover drops yesterday's cards and batches with the new lane metadata", async (t) => {
  const world = databaseNowWorld(SCENARIOS.edges());
  const f = fixture(t, world.now, (db) => seedNow(db, world));
  const s = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  const stream = await f.request(cursor("now", s), f.admin);
  f.setTime(s.dayStart + 86_400_000);
  assert.equal((await f.request("/api/now", f.admin)).json<NowSnapshot>().dayStart, s.dayStart);
  f.app.tick();
  const message = stream.messages<StreamMessage>()[0];
  assert.equal(message.type, "change");
  for (const op of ["day.put", "card.drop", "batch.drop", "lanes.put"]) assert.ok(message.ops.some((value) => value.op === op));
  const current = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  assert.deepEqual({ ...applyOps(s, message.ops), serverTime: current.serverTime, seq: message.seq }, current);
  // The local date boundary moved from 05:00 UTC to 04:00 UTC at the spring change.
  const tz = "America/New_York";
  assert.equal(dayStartAt(Date.UTC(2026, 2, 8, 20), tz), Date.UTC(2026, 2, 8, 5));
  assert.equal(dayStartAt(Date.UTC(2026, 2, 9, 20), tz), Date.UTC(2026, 2, 9, 4));
});

test("Now commands go through engine facts and queue any required outside action", async (t) => {
  const world = databaseNowWorld(SCENARIOS.edges());
  const f = fixture(t, world.now, (db) => seedNow(db, world));
  const post = (path: string, body: unknown) => f.request(path, { ...f.admin, method: "POST", body });
  const s = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  const stream = await f.request(cursor("now", s), f.admin);
  assert.equal((await post("/api/batches/7/command", { command: "remove", cardId: 102 })).statusCode, 202);
  assert.equal((await post("/api/batches/7/command", { command: "remove", cardId: 102 })).statusCode, 409);
  const removed = stream.messages<StreamMessage>()[0];
  assert.equal(removed.type, "change");
  assert.ok(removed.ops.some((op) => op.op === "card.drop" && op.id === 102));
  assert.ok(removed.ops.some((op) => op.op === "lanes.put"));
  assert.equal((await post("/api/needs/410/decide", { optionId: "send_back" })).statusCode, 422);
  assert.equal((await post("/api/needs/410/decide", { optionId: "send_back", note: "Please cover the anonymous state.", pullRequest: s.needs.find((need) => need.id === 410)?.pullRequest })).statusCode, 202);
  assert.equal(getCard(f.db, 128)?.stage, "fix");
  assert.equal(getNeedsOwner(f.db, 410)?.resolved_by, f.admin.id);
  assert.equal(listOwnerActions(f.db, 128).length, 1);
  assert.equal((await post("/api/needs/404/decide", { optionId: "cancel_retry" })).statusCode, 202);
  assert.ok(listOutboxInState(f.db, "pending").some((row) => row.kind === "cancel"));
  assert.equal((await post("/api/batches/9/command", { command: "start" })).statusCode, 409);
  assert.equal((await post("/api/batches/9/command", { command: "add", cardId: 104 })).statusCode, 202);
  assert.equal((await post("/api/batches/9/command", { command: "start" })).statusCode, 202);
  assert.equal((await post("/api/batches/9/command", { command: "pause" })).statusCode, 202);
  assert.equal((await post("/api/batches/9/command", { command: "resume" })).statusCode, 202);
  assert.equal((await post("/api/batches/9/command", { command: "stop" })).statusCode, 202);
});

test("settings writes audit atomically, keep keys out of payloads, and queue tests with correlation", async (t) => {
  const f = fixture(t, FIXED_CLOCK, undefined, { masterKeys: { current: 1, versions: new Map([[1, randomBytes(32)]]) } });
  const start = (await f.request("/api/settings", f.admin)).json<SettingsSnapshot>();
  const stream = await f.request(cursor("settings", start), f.admin);
  const post = (body: unknown) => f.request("/api/settings/command", { ...f.admin, method: "POST", body });
  const value = randomBytes(24).toString("hex");
  assert.equal((await post({ command: "test", target: "connection", id: "github" })).statusCode, 409);
  assert.equal((await post({ command: "key.replace", connectionId: "github", key: "token", value, commandId: "install-key" })).statusCode, 202);
  const copied = await post({ command: "key.replace", connectionId: "github", key: "token", value, commandId: value });
  assert.equal(copied.statusCode, 400);
  const invalid = await post({ command: "key.replace", connectionId: "github", key: "token", value: value + "\n" });
  assert.equal(invalid.statusCode, 422);
  assert.equal((await post({ command: "test", target: "connection", id: "github", commandId: "check" })).statusCode, 202);
  assert.equal((await post({ command: "test", target: "connection", id: "github" })).statusCode, 409);
  const row = listOutboxInState(f.db, "pending")[0];
  assert.equal(row.kind, "settings_test");
  f.app.write(() => moveOutbox(f.db, row.id, "pending", "sending"));
  f.app.completeTest(row.id, "passed");
  let current = (await f.request("/api/settings", f.admin)).json<SettingsSnapshot>();
  assert.equal(current.connections[0].state, "connected");
  assert.deepEqual(stream.messages<SettingsMessage>().filter((m) => m.type === "change").map((m) => m.commandId),
    ["install-key", "check", "check"]);
  assert.equal((await post({ command: "key.replace", connectionId: "github", key: "token", value })).statusCode, 202);
  current = (await f.request("/api/settings", f.admin)).json<SettingsSnapshot>();
  assert.equal(current.connections[0].state, "untested");
  assert.equal((await post({ command: "test", target: "connection", id: "github", commandId: "expires" })).statusCode, 202);
  f.setTime(FIXED_CLOCK + 60_000);
  f.app.tick();
  assert.equal((await f.request("/api/settings", f.admin)).json<SettingsSnapshot>().connections[0].test?.state, "failed");
  assert.equal(listAudit(f.db).length, 2);
  const fromDisk = f.db.prepare("SELECT ciphertext FROM secret").get()!.ciphertext as Uint8Array;
  assert.ok(!Buffer.from(fromDisk).includes(Buffer.from(value)));
  for (const data of [stream.chunks, stream.messages(), current, invalid.chunks, copied.chunks, listAudit(f.db), row]) {
    assert.ok(!JSON.stringify(data).includes(value));
    assert.ok(!JSON.stringify(data).includes("ciphertext"));
  }
});

test("settings validates duplicates, no-op edits and slot retirement without closing open runs", async (t) => {
  const f = fixture(t, FIXED_CLOCK, undefined, {}, "operator");
  const post = (body: unknown, actor = f.admin) => f.request("/api/settings/command", { ...actor, method: "POST", body });
  const rules = { parallelLimit: 2, maxFixRounds: 4, workModel: "default", reviewModel: "default" };
  const project = { command: "project.add", repo: "example/work", defaultBranch: "main", rules };
  assert.equal((await post({ ...project, defaultBranch: "feat/.hidden" })).statusCode, 422);
  assert.equal((await post(project, f.viewer)).statusCode, 403);
  assert.equal((await post(project)).statusCode, 202);
  assert.equal((await post(project)).statusCode, 409);
  const editProject = { command: "project.edit", id: 1, defaultBranch: "next", enabled: true, rules };
  assert.equal((await post(editProject)).statusCode, 202);
  assert.equal((await post(editProject)).statusCode, 409);
  const addServer = { command: "server.add", name: "worker-1", slots: { worker: 3, reviewer: 0, gate: 0 } };
  assert.equal((await post(addServer)).statusCode, 202);
  const third = listActiveSlots(f.db).find((slot) => slot.slot_no === 3)!;
  const run = f.app.write(() => {
    const card = newCard(f.db, FIXED_CLOCK, 1);
    const created = reserveRun(f.db, { card_id: card, kind: "work", host_id: 1, deadline_at: FIXED_CLOCK + 60_000 }, FIXED_CLOCK);
    acquireLease(f.db, third.id, created.id, FIXED_CLOCK);
    setCardWaitingOn(f.db, card, "agent", FIXED_CLOCK);
    return created;
  });
  const editServer = { command: "server.edit", id: 1, slots: { worker: 1, reviewer: 0, gate: 0 } };
  assert.equal((await post({ ...editServer, slots: { ...editServer.slots, worker: 0 } })).statusCode, 409);
  assert.equal((await post(editServer)).statusCode, 202);
  assert.deepEqual(listActiveSlots(f.db).map((slot) => slot.id), [third.id]);
  assert.equal((await post({ command: "server.set_enabled", id: 1, enabled: false }, f.viewer)).statusCode, 202);
  const before = (await f.request("/api/settings", f.admin)).json<SettingsSnapshot>();
  assert.equal(before.servers[0].slots.worker.busy, 1);
  const a = await f.request(cursor("settings", before), f.admin);
  f.app.write(() => {
    transitionRun(f.db, run.id, "cancelled", FIXED_CLOCK, "fixture");
    setCardWaitingOn(f.db, run.card_id, "slot", FIXED_CLOCK);
  });
  const message = a.messages<SettingsMessage>()[0];
  assert.equal(message.type, "change");
  assert.deepEqual({ ...applySettingsOps(before, message.ops), seq: message.seq }, (await f.request("/api/settings", f.admin)).json());
  assert.equal(listAudit(f.db).length, 5);
  assert.equal((await post({ ...project, repo: "another/work", defaultBranch: "topic+one/part" })).statusCode, 202);
  const projects = (await f.request("/api/settings", f.admin)).json<SettingsSnapshot>().projects;
  assert.deepEqual(projects.map((p) => [p.name, p.repo]), [["work", "example/work"], ["work", "another/work"]]);
});

test("read transactions reject writes and an actual host insertion publishes both streams", async (t) => {
  const f = fixture(t, FIXED_CLOCK);
  const now = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  const settings = (await f.request("/api/settings", f.admin)).json<SettingsSnapshot>();
  const a = await f.request(cursor("now", now), f.admin);
  const b = await f.request(cursor("settings", settings), f.admin);
  const stmt = f.db.prepare("INSERT INTO host (name, created_at) VALUES (?, ?) RETURNING id");

  assert.throws(() => readTransaction(f.db, () => insertHost(f.db, { name: "forbidden" }, FIXED_CLOCK, f.admin.id)), /readonly/);
  assert.throws(() => readTransaction(f.db, () => stmt.get("also-forbidden", FIXED_CLOCK)), /readonly/);
  assert.throws(() => readTransaction(f.db, () => {
    f.db.exec("PRAGMA query_only = OFF");
    insertHost(f.db, { name: "rolled-back" }, FIXED_CLOCK, f.admin.id);
  }), /read transaction attempted a write/);
  assert.deepEqual((await f.request("/api/now", f.admin)).json<NowSnapshot>(), now);

  insertHost(f.db, { name: "worker-one" }, FIXED_CLOCK, f.admin.id);
  const [change] = a.messages<StreamMessage>();
  const [settingsChange] = b.messages<SettingsMessage>();
  assert.equal(change.type, "change");
  assert.equal(settingsChange.type, "change");
  assert.equal(change.seq, now.seq + 1);
  assert.equal(settingsChange.seq, settings.seq + 1);
  assert.deepEqual({ ...applyOps(now, change.ops), seq: change.seq }, (await f.request("/api/now", f.admin)).json());
  assert.deepEqual({ ...applySettingsOps(settings, settingsChange.ops), seq: settingsChange.seq },
    (await f.request("/api/settings", f.admin)).json());
});

test("configured startup exposes report intake exclusively to the scoped bearer over the app boundary", async (t) => {
  const db = openDatabase(":memory:");
  const admin = session(db, "report-admin", "admin", FIXED_CLOCK);
  insertProject(db, { name: "work", repo: "example/work" }, FIXED_CLOCK);
  const card = newCard(db, FIXED_CLOCK, 1);
  const reserved = reserveRun(db, { card_id: card, kind: "work", deadline_at: FIXED_CLOCK + 60_000 }, FIXED_CLOCK);
  transitionRun(db, reserved.id, "starting", FIXED_CLOCK, "fixture");
  const signingMaterial = randomBytes(32);
  const encoded = signingMaterial.toString("base64");
  const app = createConfiguredApp(db, { origins: [ORIGIN], now: () => FIXED_CLOCK }, { APP_REPORT_SIGNING_KEY: encoded });
  t.after(() => { app.close(); db.close(); });
  const authorization = "Bearer " + createAgentReports(db, signingMaterial).credential(reserved.id);
  const before = (await dispatch(app.handler, "/api/now", admin)).json<NowSnapshot>();
  const stream = await dispatch(app.handler, cursor("now", before), admin);
  const { launch_key } = reserved;
  const body = {
    version: 1, report_id: randomUUID(), run_id: reserved.id, card_id: card, launch_key,
    role: "work", status: "done", result: { pr_number: 1, head_sha: "3".repeat(40), summary: "Ready for review" },
  };
  assert.equal((await dispatch(app.handler, REPORT_PATH, { ...admin, method: "POST", body })).statusCode, 401);
  assert.equal((await dispatch(app.handler, REPORT_PATH, {
    method: "POST", body, headers: { authorization, origin: "null" },
  })).statusCode, 403);
  assert.equal((await dispatch(app.handler, REPORT_PATH, {
    method: "POST", body, headers: { authorization }, sendOrigin: false,
  })).statusCode, 204);
  assert.equal(getRun(db, reserved.id)?.report_id, body.report_id);
  assert.equal(stream.messages<StreamMessage>()[0]?.type, "change");
  assert.equal((await dispatch(app.handler, "/api/now", { headers: { authorization } })).statusCode, 401);
});

test("a configured thread-link adapter exposes the selected run and drawer link", async (t) => {
  const world = databaseNowWorld(SCENARIOS.normal());
  const f = fixture(t, world.now, (db) => seedNow(db, world), {
    agentLink: (runtime, ref) => runtime === "T3 Code" ? `https://github.com/example/threads/${ref}` : null,
  });
  const snapshot = (await f.request("/api/now", f.admin)).json<NowSnapshot>();
  const wCard = world.cards.find((c) => c.stage === "working" && c.runs.some((r) => r.kind === "work" && r.state === "running"))!;
  const card = snapshot.cards.find((c) => c.id === wCard.id)!;
  const expected = `https://github.com/example/threads/ref-${card.run!.id}`;
  assert.equal(card.run?.agentUrl, expected);
  assert.equal(card.detail.runs.find((r) => r.id === card.run?.id)?.agentUrl, expected);
  assert.deepEqual(card.detail.actions.find((action) => action.kind === "open_agent"), {
    kind: "open_agent", label: "Open agent thread", href: expected, enabled: true, disabledText: null,
  });
});

test("startup consumes queued Settings tests and reports missing runtime configuration immediately", async (t) => {
  const db = openDatabase(":memory:");
  const admin = session(db, "checks-admin", "admin", FIXED_CLOCK);
  const master = randomBytes(32).toString("base64");
  const baseEnv = { APP_SECRET_KEYS: JSON.stringify({ 1: master }), APP_SECRET_KEY_VERSION: "1" };
  const calls: { path: string; headers: Headers }[] = [];
  const fetcher: typeof fetch = async (input, options) => {
    assert.ok(input instanceof URL);
    const headers = new Headers(options?.headers);
    assert.ok(headers.has("authorization"));
    assert.ok(options?.signal);
    assert.ok(["error", "manual"].includes(options?.redirect ?? ""));
    calls.push({ path: input.pathname, headers });
    return new Response(null, { status: 204 });
  };
  const options = { origins: [ORIGIN], now: () => FIXED_CLOCK };
  let app = createConfiguredApp(db, options, baseEnv, fetcher);
  t.after(() => { app.close(); db.close(); });
  async function snapshot() {
    return (await dispatch(app.handler, "/api/settings", admin)).json<SettingsSnapshot>();
  }
  const post = (body: unknown) => dispatch(app.handler, "/api/settings/command", { ...admin, method: "POST", body });
  const firstValue = randomBytes(24).toString("hex");
  const secondValue = randomBytes(24).toString("hex");
  assert.equal((await post({ command: "key.replace", connectionId: "github", key: "token", value: firstValue })).statusCode, 202);
  assert.equal((await post({ command: "key.replace", connectionId: "runtime.t3code", key: "token", value: secondValue })).statusCode, 202);
  let stream = await dispatch(app.handler, cursor("settings", await snapshot()), admin);
  const run = (id: string, commandId: string) => post({ command: "test", target: "connection", id, commandId });
  assert.equal((await run("github", "github-check")).statusCode, 202);
  assert.equal((await run("runtime.t3code", "runtime-check")).statusCode, 202);
  await new Promise<void>((done) => setImmediate(done));
  let current = await snapshot();
  assert.equal(current.connections[0].state, "connected");
  assert.match(current.connections[1].test?.text ?? "", /runtime is not connected/);
  assert.deepEqual(calls.map((c) => c.path), ["/user"]);
  assert.deepEqual(stream.messages<SettingsMessage>().flatMap((m) => m.type === "change" ? [m.commandId] : []),
    ["github-check", "github-check", "runtime-check", "runtime-check"]);

  app.close();
  enqueueOutbox(db, { kind: "settings_test", dedupe_key: "resume", payload: {
    target: "connection", id: "runtime.t3code", keyRevision: getSecretRevision(db, "runtime.t3code.token"), commandId: "restart",
  } }, FIXED_CLOCK);
  const endpoint = [ORIGIN, "/readiness"].join("");
  app = createConfiguredApp(db, options, { ...baseEnv, APP_T3CODE_HEALTH_URL: endpoint }, fetcher);
  stream = await dispatch(app.handler, cursor("settings", await snapshot()), admin);
  await new Promise<void>((done) => setImmediate(done));
  current = await snapshot();
  assert.deepEqual(current.checklist.slice(0, 2).map((item) => item.done), [true, true]);
  assert.deepEqual(calls.map((call) => call.path), ["/user", "/readiness"]);
  assert.equal(calls[1].headers.get("authorization"), "Bearer " + secondValue);
  assert.ok(stream.messages<SettingsMessage>().some((m) => m.type === "change" && m.commandId === "restart"));
  assert.ok(stream.chunks.every((chunk) => !chunk.includes(firstValue) && !chunk.includes(secondValue)));
});

function settingsChecksFixture(t: TestContext, fetcher: typeof fetch, config: NodeJS.ProcessEnv, seed: (db: Db) => void) {
  const db = openDatabase(":memory:");
  let now = FIXED_CLOCK;
  seed(db);
  const admin = session(db, "checks-admin", "admin", now);
  const material = randomBytes(32).toString("base64");
  const app = createConfiguredApp(db, { origins: [ORIGIN], now: () => now }, {
    ...config, APP_SECRET_KEYS: JSON.stringify({ 1: material }), APP_SECRET_KEY_VERSION: "1",
  }, fetcher);
  t.after(() => { app.close(); db.close(); });

  return {
    request: (path: string) => dispatch(app.handler, path, admin),
    post: (body: unknown) => dispatch(app.handler, "/api/settings/command", { ...admin, method: "POST", body }),
    advance: () => ++now,
  };
}

test("confirmed outages and recovery update host and runtime reachability in Settings and Now", async (t) => {
  let reply = (): Response => new Response(null, { status: 204 });
  const settings = settingsChecksFixture(t, async () => reply(), {
    APP_T3CODE_HEALTH_URL: ORIGIN + "/runtime-health",
    APP_T3CODE_SERVER_HEALTH_URL: ORIGIN + "/server-health",
  }, (db) => { insertHost(db, { name: "worker-one" }, FIXED_CLOCK, null); });
  const replacement = randomBytes(24).toString("hex");
  assert.equal((await settings.post({
    command: "key.replace", connectionId: "runtime.t3code", key: "token", value: replacement,
  })).statusCode, 202);

  async function checks() {
    const at = settings.advance();
    assert.equal((await settings.post({ command: "test", target: "server", id: 1 })).statusCode, 202);
    assert.equal((await settings.post({ command: "test", target: "connection", id: "runtime.t3code" })).statusCode, 202);
    await new Promise<void>((done) => setImmediate(done));
    const board = (await settings.request("/api/now")).json<NowSnapshot>();
    const view = (await settings.request("/api/settings")).json<SettingsSnapshot>();
    return { at, board, host: view.servers[0], runtime: view.connections.find((c) => c.id === "runtime.t3code")! };
  }

  function reachability(result: Awaited<ReturnType<typeof checks>>, serverState: "ok" | "unreachable", checkedAt: number) {
    assert.equal(result.board.status.runtimes[0]?.state, serverState === "ok" ? "connected" : "down");
    assert.equal(result.board.status.runtimes[0]?.checkedAt, checkedAt);
    assert.equal(result.board.servers[0].state, serverState);
    assert.equal(result.board.status.serversReachable, serverState === "ok" ? 1 : 0);
    assert.equal(result.host.state, serverState);
    assert.equal(result.host.checkedAt, checkedAt);
  }

  let current = await checks();
  reachability(current, "ok", current.at);
  const stream = await settings.request(cursor("now", current.board));
  const lastReachable = current.at;
  for (const [status, text] of [[401, /credentials/], [404, /configuration/]] as const) {
    reply = () => new Response(null, { status });
    current = await checks();
    reachability(current, "ok", lastReachable);
    assert.match(current.host.test?.text ?? "", text);
    assert.match(current.runtime.test?.text ?? "", text);
  }

  const refused = new TypeError("Fetch failed", { cause: Object.assign(new Error("Hidden provider detail"), { code: "ECONNREFUSED" }) });
  for (const unavailable of [
    () => new Response(null, { status: 503 }),
    () => { throw new DOMException("Hidden provider detail", "TimeoutError"); },
    () => { throw refused; },
  ]) {
    reply = unavailable;
    current = await checks();
    reachability(current, "unreachable", current.at);
    assert.equal(current.runtime.state, "failing");
    assert.match(current.runtime.test?.text ?? "", /unreachable/);
    assert.match(current.host.test?.text ?? "", /unreachable/);
    assert.ok(!JSON.stringify(current).includes("Hidden provider detail"));

    reply = () => new Response(null, { status: 204 });
    current = await checks();
    reachability(current, "ok", current.at);
    assert.equal(current.runtime.state, "connected");
  }
  const messages = stream.messages<StreamMessage>();
  assert.ok(messages.some((m) => m.type === "change" && m.ops.some((op) =>
    op.op === "status.put" && op.status.runtimes[0]?.state === "down")));
  assert.ok(messages.some((m) => m.type === "change" && m.ops.some((op) =>
    op.op === "server.put" && op.server.state === "unreachable")));
});

test("a project check verifies issue reads and displays that scope on the Projects screen", async (t) => {
  const requests: string[] = [];
  const f = settingsChecksFixture(t, async (input, options) => {
    assert.ok(input instanceof URL);
    assert.equal(input.hostname, "api.github.com");
    assert.equal(options?.method, "GET");
    requests.push(input.pathname + input.search);
    return Response.json([]);
  }, {}, (db) => { insertProject(db, { name: "work", repo: "example/work" }, FIXED_CLOCK); });

  assert.equal((await f.post({
    command: "key.replace", connectionId: "github", key: "token", value: randomBytes(24).toString("hex"),
  })).statusCode, 202);
  assert.equal((await f.post({ command: "test", target: "project", id: 1 })).statusCode, 202);
  await new Promise<void>((done) => setImmediate(done));
  const s = (await f.request("/api/settings")).json<SettingsSnapshot>();
  assert.deepEqual(requests, ["/repos/example/work/issues?per_page=1"]);
  assert.equal(s.projects[0].test?.state, "passed");
  const html = renderSettingsPage({
    view: "board", state: s, connection: { kind: "live" }, now: FIXED_CLOCK, clockOffset: 0, section: "projects",
    form: null, pending: new Map(), brand: "",
  });
  assert.match(html, /Can read issues in this repository/i);
  assert.match(html, /Test issue read access for work/);
  assert.doesNotMatch(html, /read and write/i);
});

test("the configured server starts the engine and consumes scoped reports through its inbox", async (t) => {
  for (const configuredBridge of [false, true]) {
    await t.test(configuredBridge ? "configured T3 adapter" : "injected fake runtime", async (t) => {
      const db = openDatabase(":memory:");
      const admin = session(db, "engine-admin", "admin", FIXED_CLOCK);
      const project = insertProject(db, { name: "work", repo: "example/work" }, FIXED_CLOCK);
      const card = newCard(db, FIXED_CLOCK, 1);
      const worker = insertHost(db, { name: "worker" }, FIXED_CLOCK, null);
      addSlot(db, worker, "worker", FIXED_CLOCK, null);
      const batch = insertBatch(db, { project_id: project, name: "Batch", parallel_limit: 1 }, FIXED_CLOCK);
      addCardToBatch(db, { batch_id: batch, card_id: card, position: 0 }, FIXED_CLOCK);
      const material = randomBytes(32);
      const encoded = material.toString("base64");
      const runtime = new FakeAgentRuntime();
      const transport = new FakeT3CodeTransport(runtime);
      const ensureRun = transport.ensureRun.bind(transport);
      let request: RuntimeStart | undefined;
      transport.ensureRun = (start) => { request = start; return ensureRun(start); };
      const app = createConfiguredApp(db, {
        origins: [ORIGIN], now: () => FIXED_CLOCK,
        ...(configuredBridge ? { createTransport: (host) => {
          assert.equal(host.id, worker);
          return transport;
        } } : { engine: { runtime } }),
      }, { APP_REPORT_SIGNING_KEY: encoded });
      t.after(async () => { await app.close(); db.close(); });
      await app.start();
      assert.equal((await dispatch(app.handler, `/api/batches/${batch}/command`, {
        ...admin, method: "POST", body: { command: "start" },
      })).statusCode, 202);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const run = getOpenRun(db, card)!;
      assert.equal(run.state, "running");
      assert.equal(runtime.starts, 1);
      const reports = createAgentReports(db, material);
      const capability = configuredBridge ? reports.bridgeCredential(run.id) : reports.credential(run.id);
      if (configuredBridge) {
        assert.equal(request?.reporting?.url, ORIGIN + REPORT_PATH);
        assert.ok(request?.reporting?.token === capability);
        assert.ok(!request.prompt.includes(capability));
      }
      const { launch_key } = run;
      const authorization = "Bearer " + capability;
      assert.equal((await dispatch(app.handler, REPORT_PATH, {
        method: "POST", headers: { authorization }, sendOrigin: false,
        body: {
          version: 1, report_id: randomUUID(), run_id: run.id, card_id: card, launch_key, role: "work",
          status: "done", result: { pr_number: 4, head_sha: "4".repeat(40), summary: "Ready for review" },
        },
      })).statusCode, 204);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(getRun(db, run.id)?.report_applied_at, FIXED_CLOCK);
      assert.equal(getRun(db, run.id)?.state, "succeeded");
      assert.equal(getCard(db, card)?.pr_number, null);
      assert.equal(getCard(db, card)?.publication_run_id, run.id);
    });
  }
});

test("configured review publication creates a summary with only the task source credential", async (t) => {
  await checkConfiguredReviewPublication(t, false);
});

test("configured native approval uses a separate write-only Settings key when supplied", async (t) => {
  await checkConfiguredReviewPublication(t, true);
});

async function checkConfiguredReviewPublication(t: TestContext, nativeApproval: boolean) {
  const db = openDatabase(":memory:");
  const at = FIXED_CLOCK;
  const admin = session(db, "publication-admin", "admin", at);
  const project = insertProject(db, { name: "work", repo: "example/work" }, at);
  const card = newCard(db, at, 1, project);
  const commit = "3".repeat(40);
  setCardStage(db, card, { stage: "review", waiting_on: "agent", at, actor: "test" });
  setCardPullRequest(db, card, { pr_number: 4, head_sha: commit });
  updateCardTaskPullRequest(db, card, JSON.stringify([4, "open", commit]));
  const review = reserveRun(db, { card_id: card, kind: "review", base_sha: commit, deadline_at: at + 60_000 }, at);
  transitionRun(db, review.id, "starting", at, "test");
  transitionRun(db, review.id, "running", at, "test");

  const material = randomBytes(32);
  const encoded = material.toString("base64");
  const tasks = randomBytes(20).toString("hex");
  const reviewer = randomBytes(20).toString("hex");
  const submissions: string[] = [];
  const fetcher: typeof fetch = async (input, options) => {
    const path = new URL(String(input)).pathname;
    const account = new Headers(options?.headers).get("authorization");
    if (path === "/user") {
      assert.equal(account, `Bearer ${reviewer}`);
      return Response.json({ id: 2 });
    }
    if (path === "/repos/example/work/pulls/4") {
      return Response.json({ number: 4, state: "open", head: { sha: commit }, user: { id: 1 } });
    }
    if (options?.method === "POST") {
      const { body, event, commit_id } = JSON.parse(String(options.body));
      if (path === "/repos/example/work/issues/4/comments") {
        assert.equal(account, `Bearer ${tasks}`);
        assert.match(body, /Approved/);
        submissions.push("summary");
        return Response.json({ id: 11, body }, { status: 201 });
      }
      assert.equal(path, "/repos/example/work/pulls/4/reviews");
      assert.equal(account, `Bearer ${reviewer}`);
      assert.equal(event, "APPROVE");
      assert.equal(commit_id, commit);
      submissions.push("approval");
      return Response.json({ id: 12, body, commit_id, state: "APPROVED", user: { id: 2 } });
    }
    return Response.json([]);
  };
  const app = createConfiguredApp(db, { origins: [ORIGIN], now: () => at, engine: { runtime: new FakeAgentRuntime() } }, {
    APP_REPORT_SIGNING_KEY: encoded,
    APP_SECRET_KEYS: JSON.stringify({ 1: randomBytes(32).toString("base64") }),
    APP_SECRET_KEY_VERSION: "1",
    APP_GITHUB_REVIEW_PUBLICATION: "1",
  }, fetcher);
  t.after(async () => { await app.close(); db.close(); });
  const postSettings = (body: unknown) => dispatch(app.handler, "/api/settings/command", { ...admin, method: "POST", body });
  assert.equal((await postSettings({ command: "key.replace", connectionId: "github", key: "token", value: tasks })).statusCode, 202);
  if (nativeApproval) {
    assert.equal((await postSettings({ command: "key.replace", connectionId: "github.reviewer", key: "token", value: reviewer })).statusCode, 202);
    assert.equal((await postSettings({ command: "test", target: "connection", id: "github.reviewer" })).statusCode, 202);
  }
  await app.start();
  const capability = createAgentReports(db, material).credential(review.id);
  const { launch_key } = review;
  assert.equal((await dispatch(app.handler, REPORT_PATH, {
    method: "POST", headers: { authorization: `Bearer ${capability}` }, sendOrigin: false,
    body: {
      version: 1, report_id: randomUUID(), run_id: review.id, card_id: card, launch_key, role: "review",
      status: "done", result: { verdict: "approve", reviewed_sha: commit, findings: [] },
    },
  })).statusCode, 204);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const settings = (await dispatch(app.handler, "/api/settings", admin)).json<SettingsSnapshot>();
  assert.equal(settings.connections.find(({ id }) => id === "github.reviewer")?.state, nativeApproval ? "connected" : "not_set_up");
  const now = (await dispatch(app.handler, "/api/now", admin)).json<NowSnapshot>();
  assert.deepEqual(now.cards[0].detail.runs[0].reviewPublications, [
    { kind: "summary", text: "Published on GitHub." },
    ...(nativeApproval ? [{ kind: "approval", text: "Published on GitHub." }] : []),
  ]);
  assert.deepEqual(submissions, nativeApproval ? ["summary", "approval"] : ["summary"]);
  assert.ok(!JSON.stringify({ settings, now }).includes(reviewer));
  assert.ok(!JSON.stringify({ settings, now }).includes(tasks));
}

test("configured startup re-derives report capabilities only for the transport's open runs", async (t) => {
  const db = openDatabase(":memory:");
  insertProject(db, { name: "work", repo: "example/work" }, FIXED_CLOCK);
  const host = insertHost(db, { name: "worker" }, FIXED_CLOCK, null);
  const otherHost = insertHost(db, { name: "second worker" }, FIXED_CLOCK, null);
  const makeRun = (number: number, hostId: number) => {
    const card = newCard(db, FIXED_CLOCK, number);
    const run = reserveRun(db, { card_id: card, kind: "work", host_id: hostId, deadline_at: FIXED_CLOCK + 60_000 },
      FIXED_CLOCK);
    transitionRun(db, run.id, "starting", FIXED_CLOCK, "test");
    return run;
  };
  const open = makeRun(1, host);
  const closed = makeRun(2, host);
  const other = makeRun(3, otherHost);
  transitionRun(db, closed.id, "failed", FIXED_CLOCK, "test");
  const signing = randomBytes(32);
  const encoded = signing.toString("base64");
  const reports = createAgentReports(db, signing);
  const transports: number[] = [];
  class RestorableTransport extends FakeT3CodeTransport {
    constructor(run: typeof open) {
      super();
      this.run = run;
    }

    readonly run: typeof open;

    async restoreReportRelays(recover: ReportRelayRecovery) {
      transports.push(this.run.host_id!);
      const reporting = recover(this.run.launch_key);
      assert.equal(reporting?.url, ORIGIN + REPORT_PATH);
      assert.ok(reporting?.token === reports.bridgeCredential(this.run.id));
      assert.equal(recover(closed.launch_key), undefined);
      assert.equal(recover((this.run.id === open.id ? other : open).launch_key), undefined);
      return [];
    }
  }
  const app = createConfiguredApp(db, {
    origins: [ORIGIN], now: () => FIXED_CLOCK,
    createTransport: (target) => new RestorableTransport(target.id === host ? open : other),
  }, { APP_REPORT_SIGNING_KEY: encoded });
  t.after(async () => { await app.close(); db.close(); });
  await app.start();
  assert.deepEqual(transports, [host, otherHost]);
});

test("startup serves while report relays are pending and Settings warns about an open unverified turn", async (t) => {
  const db = openDatabase(":memory:");
  const at = FIXED_CLOCK;
  const admin = session(db, "engine-admin", "admin", at);
  insertProject(db, { name: "work", repo: "example/work" }, at);
  const host = insertHost(db, { name: "worker" }, at, null);
  const card = newCard(db, at, 1);
  const run = reserveRun(db, { card_id: card, kind: "work", host_id: host, deadline_at: at + 60_000 }, at);
  transitionRun(db, run.id, "starting", at, "test");
  const material = randomBytes(32).toString("base64");
  let finish!: (blocked: readonly string[]) => void;
  const pending = new Promise<readonly string[]>((resolve) => { finish = resolve; });
  class SlowTransport extends FakeT3CodeTransport {
    async restoreReportRelays() { return pending; }
  }
  const app = createConfiguredApp(db, { origins: [ORIGIN], now: () => at, createTransport: () => new SlowTransport() },
    { APP_REPORT_SIGNING_KEY: material });
  const watchdog = new AbortController();
  t.after(async () => {
    finish([]);
    watchdog.abort();
    await app.close();
    db.close();
  });
  await Promise.race([
    app.start(),
    delay(1_000, undefined, { signal: watchdog.signal }).then(() => assert.fail("Startup waited for relay verification")),
  ]);
  watchdog.abort();
  const settings = async () => (await dispatch(app.handler, "/api/settings", admin))
    .json<SettingsSnapshot>().servers[0]!.line;
  assert.doesNotMatch(await settings(), /Report relay recovery could not verify/);
  finish([run.launch_key]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(await settings(), /Report relay recovery could not verify an open run/);
  app.write(() => transitionRun(db, run.id, "failed", at, "test"));
  assert.doesNotMatch(await settings(), /Report relay recovery could not verify/);
});

test("restarting with a new signing key warns in Settings and leaves the open relay closed", async (t) => {
  const db = openDatabase(":memory:");
  const store = new DatabaseSync(":memory:");
  const reportDirectory = mkdtempSync(join(tmpdir(), "report-key-rotation-"));
  const at = FIXED_CLOCK;
  const admin = session(db, "engine-admin", "admin", at);
  insertProject(db, { name: "work", repo: "example/work" }, at);
  const host = insertHost(db, { name: "worker" }, at, null);
  const card = newCard(db, at, 1);
  const run = reserveRun(db, { card_id: card, kind: "work", host_id: host, deadline_at: at + 60_000 }, at);
  transitionRun(db, run.id, "starting", at, "test");
  const originalKey = randomBytes(32);
  const originalBearer = createAgentReports(db, originalKey).bridgeCredential(run.id);
  const replacement = randomBytes(32).toString("base64");
  const installationId = getInstallationId(db);
  const options = { endpoint: new URL("https://api.github.com"), bearer: "test-session", reportDirectory, store, installationId };
  const bridge = new T3CodeBridge(options);
  const reference = createHash("sha256").update(JSON.stringify([installationId, run.launch_key])).digest("hex");
  store.prepare(`INSERT INTO t3_bridge_launch
    (launch_key, reference, project, report_digest, delivery) VALUES (?, ?, 'project', ?, 'accepted')`)
    .run(run.launch_key, reference, createHash("sha256").update(originalBearer).digest("hex"));
  let projectionFetches = 0;
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    if (input.pathname.startsWith("/api/orchestration/threads/")) projectionFetches++;
    if (input.pathname === "/.well-known/t3/environment") return Response.json({ environmentId: "test-environment" });
    return Response.json({});
  });
  const log = t.mock.method(console, "error", () => {});
  const app = createConfiguredApp(db, { origins: [ORIGIN], now: () => at, createTransport: () => bridge },
    { APP_REPORT_SIGNING_KEY: replacement });
  t.after(async () => { await app.close(); db.close(); store.close(); rmSync(reportDirectory, { recursive: true, force: true }); });
  await app.start();

  const snapshot = (await dispatch(app.handler, "/api/settings", admin)).json<SettingsSnapshot>();
  assert.match(snapshot.servers[0]!.line, /Report relay recovery could not verify an open run/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments),
    [["T3 Code report relay recovery could not verify stored credentials. Affected relays remain closed."]]);
  assert.equal(projectionFetches, 0);
  assert.deepEqual(readdirSync(reportDirectory), []);
});

test("Settings pairing ignores a misrouted first probe and audits a passing re-pair after restart", async (t) => {
  const db = openDatabase(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "runtime-pair-"));
  const file = join(directory, "bridge.db");
  const host = insertHost(db, { name: "worker" }, FIXED_CLOCK, null);
  const operator = session(db, "engine-operator", "operator", FIXED_CLOCK);
  const viewer = session(db, "engine-viewer", "viewer", FIXED_CLOCK);
  const signing = Buffer.alloc(32, 2).toString("base64");
  let environmentId = "misrouted";
  let shellAvailable = true;
  let at = FIXED_CLOCK;
  t.mock.method(globalThis, "fetch", (url: URL) => {
    if (url.pathname === "/.well-known/t3/environment") return Response.json({ environmentId });
    assert.equal(url.pathname, "/api/orchestration/shell");
    return shellAvailable ? Response.json({}) : new Response(null, { status: 503 });
  });
  t.mock.method(console, "error", () => {});
  let store: DatabaseSync | undefined;
  let app: ReturnType<typeof createConfiguredApp> | undefined;
  async function close() {
    await app?.close();
    store?.close();
    app = undefined;
    store = undefined;
  }
  t.after(async () => { await close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  async function start() {
    store = new DatabaseSync(file);
    const bridge = new T3CodeBridge({ store, installationId: "pairing-fixture", reportDirectory: directory,
      endpoint: new URL("https://api.github.com"), bearer: "test-session" });
    app = createConfiguredApp(db, { origins: [ORIGIN], now: () => at, createTransport: () => bridge },
      { APP_REPORT_SIGNING_KEY: signing });
    await app.start();
    await settle();
  }
  const post = (actor = operator, headers?: Record<string, string>) => dispatch(app!.handler, "/api/settings/command",
    { ...actor, method: "POST", headers, body: { command: "server.pair", id: host } });
  const snapshot = async () => (await dispatch(app!.handler, "/api/settings", operator)).json<SettingsSnapshot>();
  const fingerprint = () => db.prepare("SELECT runtime_identity_fingerprint AS identity FROM host").get()?.identity;

  await start();
  assert.equal(fingerprint(), null, "background startup checks may never establish trust");
  await close();
  environmentId = "correct-first";
  await start();
  assert.equal((await snapshot()).servers[0]?.identityState, "unpaired");
  assert.equal((await post(viewer)).statusCode, 403);
  assert.equal((await post(operator, { origin: "https://github.com" })).statusCode, 403);
  assert.equal(fingerprint(), null);
  assert.equal((await post()).statusCode, 202);
  await settle();
  const first = createHash("sha256").update(environmentId).digest("hex");
  assert.equal(fingerprint(), first);
  assert.equal((await snapshot()).servers[0]?.identityState, "paired");

  // Simulate a store from the prior bridge release, with a pin and no confirmation column.
  await close();
  const previous = new DatabaseSync(file);
  previous.prepare("UPDATE t3_bridge_host_evidence SET identity = ? WHERE id = 1").run(first);
  previous.exec("ALTER TABLE t3_bridge_host_evidence DROP COLUMN identity_confirmed");
  previous.close();
  db.exec("UPDATE host SET runtime_identity_fingerprint = NULL");
  environmentId = "correct-replacement";
  await start();
  assert.equal(store!.prepare("SELECT identity FROM t3_bridge_host_evidence").get()?.identity, first);
  assert.equal(store!.prepare("SELECT identity_confirmed FROM t3_bridge_host_evidence").get()?.identity_confirmed, 1);
  const mismatched = await snapshot();
  assert.equal(mismatched.servers[0]?.identityState, "mismatch");
  assert.equal(mismatched.servers[0]?.state, "unreachable");
  assert.match(renderSettingsPage({ view: "board", state: mismatched, connection: { kind: "live" },
    now: FIXED_CLOCK, clockOffset: 0, section: "servers", form: null, pending: new Map(), brand: "" }), /Pair again/);
  shellAvailable = false;
  at += 30_000;
  assert.equal((await post()).statusCode, 202);
  await settle();
  assert.equal(store!.prepare("SELECT identity FROM t3_bridge_host_evidence").get()?.identity, first);
  assert.equal(fingerprint(), null);
  shellAvailable = true;
  at += 30_000;
  assert.equal((await post()).statusCode, 202);
  await settle();
  assert.equal(fingerprint(), createHash("sha256").update(environmentId).digest("hex"));
  assert.equal((await snapshot()).servers[0]?.identityState, "paired");
  const entry = listAudit(db, 30).find((row) => row.action === "host.paired")!;
  assert.equal(entry.user_id, operator.id);
  assert.deepEqual(JSON.parse(entry.detail!), { reason: "replace_identity" });
});

for (const timeoutBy of ["queue tick", "probe settlement"]) test(`late pairing success cannot replace the trusted pin (${timeoutBy})`, async (t) => {
  // Control when the queue tick can expire the job.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const expected = "b".repeat(64);
  let release!: (passed: boolean) => void;
  let began!: () => void;
  const probing = new Promise<void>((resolve) => { began = resolve; });
  const pending = new Promise<boolean>((resolve) => { release = resolve; });
  const f = fixture(t, FIXED_CLOCK, undefined, {
    settingsChecks: { github: () => "passed", project: () => () => "passed", pairing: {
      scope: () => "test-environment",
      async identify() { return expected; },
      async verify(_host, identity) { assert.equal(identity, expected); began(); return pending; },
    } },
  });
  const host = insertHost(f.db, { name: "pair-worker" }, FIXED_CLOCK, null);
  const original = "a".repeat(64);
  f.db.prepare("UPDATE host SET runtime_identity_fingerprint = ? WHERE id = ?").run(original, host);
  const post = await f.request("/api/settings/command", { ...f.admin, method: "POST", body: { command: "server.pair", id: host } });
  assert.equal(post.statusCode, 202);
  await probing;
  const job = () => f.db.prepare("SELECT state, last_error FROM outbox WHERE kind = 'settings_test'").get();
  assert.equal(job()?.state, "sending");
  f.setTime(FIXED_CLOCK + TEST_TIMEOUT_MS + 1);
  if (timeoutBy === "queue tick") f.app.tick();
  release(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.db.prepare("SELECT runtime_identity_fingerprint AS fingerprint FROM host").get()?.fingerprint, original);
  assert.equal(job()?.state, "failed");
  assert.equal(job()?.last_error, "test_timeout");
  assert.equal(listAudit(f.db, 20).filter((row) => row.action === "host.pair_failed").length, 1);
  assert.equal(listAudit(f.db, 20).filter((row) => row.action === "host.paired").length, 0);
});

test("standalone server ticks re-raise dismissed failed pairing while it remains unresolved", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let job: number;
  const f = fixture(t, FIXED_CLOCK, (db) => {
    const host = insertHost(db, { name: "worker" }, FIXED_CLOCK, null);
    job = enqueueOutbox(db, { kind: "settings_test", dedupe_key: "pairing",
      payload: { target: "server", id: host, pairing: { by: null, reason: "initial_pairing" } },
    }, FIXED_CLOCK)!;
    moveOutbox(db, job, "pending", "sending");
  });
  f.app.completeTest(job!, "pairing_failed");
  const pending = async () => (await f.request("/api/now", f.admin)).json<NowSnapshot>().needs
    .find((need) => need.kind === "wait_overdue" && need.summary.includes("pairing"));
  const original = await pending();
  assert.ok(original);
  assert.equal((await f.request(`/api/needs/${original.id}/decide`, {
    ...f.admin, method: "POST", body: { optionId: "dismiss" },
  })).statusCode, 202);
  f.app.tick();
  assert.equal(await pending(), undefined);
  f.setTime(FIXED_CLOCK + TEST_TIMEOUT_MS);
  t.mock.timers.tick(TEST_TIMEOUT_MS);
  assert.ok(await pending());
  assert.notEqual((await pending())?.id, original.id);
});

test("startup cannot bind an untouched pairing request issued by the previous process", async (t) => {
  let probes = 0;
  const f = fixture(t, FIXED_CLOCK, (db) => {
    const host = insertHost(db, { name: "pair-worker" }, FIXED_CLOCK, null);
    const operator = session(db, "pair-operator", "operator", FIXED_CLOCK);
    enqueueOutbox(db, { kind: "settings_test", dedupe_key: "old-pairing", payload: {
      target: "server", id: host, keyRevision: null,
      pairing: { by: operator.id, reason: "initial_pairing", issuer: "previous-process" },
    } }, FIXED_CLOCK);
  }, { settingsChecks: { github: () => "passed", project: () => () => "passed", pairing: {
    scope: () => "test-environment",
    async identify() { probes++; return "b".repeat(64); },
    async verify() { return true; },
  } } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(probes, 0);
  assert.equal(f.db.prepare("SELECT state FROM outbox WHERE kind = 'settings_test'").get()?.state, "failed");
  assert.equal(f.db.prepare("SELECT runtime_identity_fingerprint AS fingerprint FROM host").get()?.fingerprint, null);
});

for (const changed of [false, true]) test(`a crash between pairing settlement writes rolls back the pin and replays ${changed ? "against a changed environment" : "the same identity once"}`, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "runtime-pair-crash-"));
  const file = join(directory, "bridge.db");
  const appFile = join(directory, "app.db");
  let db = openDatabase(appFile);
  const host = insertHost(db, { name: "worker" }, FIXED_CLOCK, null);
  const operator = session(db, "engine-operator", "operator", FIXED_CLOCK);
  const signing = Buffer.alloc(32, 2).toString("base64");
  const original = "a".repeat(64);
  db.prepare("UPDATE host SET runtime_identity_fingerprint = ? WHERE id = ?").run(original, host);
  db.exec(`CREATE TRIGGER interrupt_pairing BEFORE INSERT ON audit
    WHEN NEW.action = 'host.paired' BEGIN SELECT RAISE(ABORT, 'pair settlement interrupted'); END`);
  let environmentId = "first-probed";
  t.mock.method(globalThis, "fetch", (url: URL) => url.pathname === "/.well-known/t3/environment"
    ? Response.json({ environmentId }) : Response.json({}));
  const errorLog = t.mock.method(console, "error", () => {});
  let store: DatabaseSync | undefined;
  let app: ReturnType<typeof createConfiguredApp> | undefined;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  async function close() {
    await app?.close();
    store?.close();
    app = undefined;
    store = undefined;
  }
  t.after(async () => { await close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  async function start() {
    store = new DatabaseSync(file);
    const bridge = new T3CodeBridge({ store, installationId: "pair-crash", reportDirectory: directory,
      endpoint: new URL("https://api.github.com"), bearer: "test-session" });
    app = createConfiguredApp(db, { origins: [ORIGIN], now: () => FIXED_CLOCK, createTransport: () => bridge },
      { APP_REPORT_SIGNING_KEY: signing });
    await app.start();
    await settle();
  }
  const fingerprint = () => db.prepare("SELECT runtime_identity_fingerprint AS fingerprint FROM host").get()?.fingerprint;
  const job = () => db.prepare(`SELECT state, last_error, json_extract(payload, '$.pairing.expectedIdentity') AS expected
    FROM outbox WHERE kind = 'settings_test'`).get();
  await start();
  assert.equal((await dispatch(app!.handler, "/api/settings/command",
    { ...operator, method: "POST", body: { command: "server.pair", id: host } })).statusCode, 202);
  await settle();
  assert.equal(fingerprint(), original);
  assert.equal(store!.prepare("SELECT identity FROM t3_bridge_host_evidence").get()?.identity, original);
  assert.equal(job()?.state, "sending");
  const expected = createHash("sha256").update(environmentId).digest("hex");
  assert.equal(job()?.expected, expected);
  assert.equal(listAudit(db, 20).filter((row) => row.action === "host.paired").length, 0);
  assert.ok(errorLog.mock.calls.some(({ arguments: args }) => String(args[0]).includes("Settings test queue")));
  await close();
  db.close();
  db = openDatabase(appFile);
  db.exec("DROP TRIGGER interrupt_pairing");
  if (changed) environmentId = "different-after-restart";
  await start();
  assert.equal(job()?.state, changed ? "failed" : "sent");
  assert.equal(job()?.last_error, changed ? "pairing_failed" : null);
  assert.equal(fingerprint(), changed ? original : expected);
  await close();
  await start();
  assert.equal(listAudit(db, 20).filter((row) => row.action.startsWith("host.pair")).length, 1);
});

test("pairing cooldown and UTC daily cap share one refusal counter for the configured environment", async (t) => {
  const expected = "a".repeat(64);
  const f = fixture(t, FIXED_CLOCK, undefined, {
    settingsChecks: { github: () => "passed", project: () => () => "passed", pairing: {
      scope: (host) => host === 3 ? "separate" : "shared",
      async identify() { return expected; },
      async verify() { return true; },
    } },
  });
  const hosts = ["test-worker", "test-alias", "other-worker"].map((name) => insertHost(f.db, { name }, FIXED_CLOCK, null));
  const post = (id: number) => f.request("/api/settings/command", { ...f.admin, method: "POST", body: { command: "server.pair", id } });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  let at = FIXED_CLOCK;
  assert.equal((await post(hosts[0]!)).statusCode, 202);
  const cooling = await post(hosts[1]!);
  assert.equal(cooling.statusCode, 429);
  assert.match(cooling.json<{ error: string }>().error, /Wait 30 seconds/);
  await settle();
  assert.equal((await post(hosts[2]!)).statusCode, 202);
  await settle();
  for (let attempt = 1; attempt < 5; attempt++) {
    at += 30_000;
    f.setTime(at);
    assert.equal((await post(hosts[1]!)).statusCode, 202);
    await settle();
  }
  f.setTime(at + 30_000);
  for (let refused = 0; refused < 3; refused++) {
    const response = await post(hosts[0]!);
    assert.equal(response.statusCode, 429);
    assert.match(response.json<{ error: string }>().error, /daily pairing limit/);
  }
  const usage = getSettingValue<{ accepted: number; refused: number }>(f.db, "runtime.pairing_limit:shared");
  assert.equal(usage?.accepted, 5);
  assert.equal(usage?.refused, 4);
  assert.equal(listAudit(f.db, 30).filter((row) => row.action.startsWith("host.pair")).length, 6);
  f.setTime((Math.floor(at / 86_400_000) + 1) * 86_400_000);
  assert.equal((await post(hosts[0]!)).statusCode, 202);
  await settle();
  assert.equal(getSettingValue<{ accepted: number }>(f.db, "runtime.pairing_limit:shared")?.accepted, 1);
});

for (const hook of ["restoreReportRelays", "recoverPendingStart"] as const) {
  test(`configured startup fails when the T3 Code transport is missing ${hook}`, async (t) => {
    const db = openDatabase(":memory:");
    const host = insertHost(db, { name: "worker" }, FIXED_CLOCK, null);
    const material = randomBytes(32).toString("base64");
    const transport = new FakeT3CodeTransport();
    Object.defineProperty(transport, hook, { value: undefined });
    const app = createConfiguredApp(db, {
      origins: [ORIGIN], now: () => FIXED_CLOCK,
      createTransport: (target) => {
        assert.equal(target.id, host);
        return transport;
      },
    }, { APP_REPORT_SIGNING_KEY: material });
    t.after(async () => { await app.close(); db.close(); });
    await assert.rejects(app.start(), { message: `T3 Code transport is missing required hook ${hook}.` });
  });
}

function engineServer(t: TestContext, options: {
  now?: () => number; startupWaitMs?: number; policy?: LoopOptions["policy"];
} = {}) {
  const db = openDatabase(":memory:");
  const admin = session(db, "engine-admin", "admin", FIXED_CLOCK);
  const project = insertProject(db, { name: "example", repo: "example/work" }, FIXED_CLOCK);
  const card = newCard(db, FIXED_CLOCK, 1);
  const worker = insertHost(db, { name: "worker" }, FIXED_CLOCK, null);
  const reviewer = insertHost(db, { name: "reviewer" }, FIXED_CLOCK, null);
  addSlot(db, worker, "worker", FIXED_CLOCK, null);
  addSlot(db, reviewer, "reviewer", FIXED_CLOCK, null);
  const batch = insertBatch(db, { project_id: project, name: "Batch", parallel_limit: 1 }, FIXED_CLOCK);
  addCardToBatch(db, { batch_id: batch, card_id: card, position: 0 }, FIXED_CLOCK);
  const material = randomBytes(32);
  const encoded = material.toString("base64");
  const app = createConfiguredApp(db, {
    origins: [ORIGIN], now: options.now ?? (() => FIXED_CLOCK),
    engine: { runtime: new FakeAgentRuntime(), startupWaitMs: options.startupWaitMs, policy: options.policy },
  }, { APP_REPORT_SIGNING_KEY: encoded });
  t.after(async () => { await app.close(); db.close(); });
  const post = (url: string, body: unknown) => dispatch(app.handler, url, { ...admin, method: "POST", body });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  async function report(result: unknown) {
    const run = getOpenRun(db, card)!;
    const { launch_key } = run;
    const authorization = "Bearer " + createAgentReports(db, material).credential(run.id);
    assert.equal((await dispatch(app.handler, REPORT_PATH, {
      method: "POST", headers: { authorization }, sendOrigin: false,
      body: { version: 1, report_id: randomUUID(), run_id: run.id, card_id: card, launch_key,
        role: run.kind, status: "done", result },
    })).statusCode, 204);
    await settle();
  }
  return { db, project, card, worker, batch, app, post, settle, report };
}

test("batch stop uses the running engine's project cancellation deadline", async (t) => {
  const cancel = 123_000;
  const f = engineServer(t, { policy(id, projectId) {
    const base = defaultPolicy(id);
    return projectId === undefined ? base : { ...base, deadlines: { ...base.deadlines, cancel } };
  } });
  await f.app.start();
  const path = `/api/batches/${f.batch}/command`;
  assert.equal((await f.post(path, { command: "start" })).statusCode, 202);
  await f.settle();
  const run = getOpenRun(f.db, f.card);
  assert.equal(run?.state, "running");
  assert.equal((await f.post(path, { command: "stop" })).statusCode, 202);
  assert.equal(getRun(f.db, run!.id)?.deadline_at, FIXED_CLOCK + cancel);
});

test("Release hold uses the running engine's project publication deadline", async (t) => {
  const unknown = 123_000;
  const f = engineServer(t, { policy(id, projectId) {
    const base = defaultPolicy(id);
    return projectId === undefined ? base : { ...base, deadlines: { ...base.deadlines, unknown } };
  } });
  f.app.write(() => {
    const head = "1".repeat(40);
    const run = reserveRun(f.db, { card_id: f.card, kind: "work", base_sha: null, deadline_at: FIXED_CLOCK }, FIXED_CLOCK);
    transitionRun(f.db, run.id, "starting", FIXED_CLOCK, "test");
    transitionRun(f.db, run.id, "succeeded", FIXED_CLOCK, "test", { head_sha: head,
      result: { pr_number: 1, head_sha: head, summary: "Ready for review" } });
    setCardStage(f.db, f.card, { stage: "working", waiting_on: "owner", at: FIXED_CLOCK, actor: "test" });
    setPublication(f.db, f.card, run.id, null);
    setCardHold(f.db, f.card, { hold: "blocked", reason: "held by the owner", owner_held: 1, at: FIXED_CLOCK, actor: "test" });
  });
  await f.app.start();
  assert.equal((await f.post(`/api/cards/${f.card}/command`, { command: "release_hold" })).statusCode, 202);
  assert.equal(getCard(f.db, f.card)?.publication_deadline_at, FIXED_CLOCK + unknown);
});

test("configured startup waits for a stale lease and caps the wait for a live owner", async (t) => {
  let now = FIXED_CLOCK;
  const f = engineServer(t, { now: () => now, startupWaitMs: 500 });
  assert.ok(acquireLoopOwner(f.db, "abandoned", now, now + 10));
  const starting = f.app.start();
  now += 10;
  await starting;
  assert.notEqual(f.db.prepare("SELECT owner_id FROM engine_loop_owner").get()?.owner_id, "abandoned");

  const other = engineServer(t, { startupWaitMs: 15 });
  assert.ok(acquireLoopOwner(other.db, "live", FIXED_CLOCK, FIXED_CLOCK + 60_000));
  await assert.rejects(other.app.start(), /already has a running engine loop/);
});

test("enabling the only worker in Settings clears cannot_place and starts the card", async (t) => {
  const f = engineServer(t);
  await f.app.start();
  const toggle = (enabled: boolean) => f.post("/api/settings/command", { command: "server.set_enabled", id: f.worker, enabled });
  assert.equal((await toggle(false)).statusCode, 202);
  assert.equal((await f.post(`/api/batches/${f.batch}/command`, { command: "start" })).statusCode, 202);
  await f.settle();
  const need = listOpenNeedsOwner(f.db).find((entry) => entry.kind === "cannot_place")!;
  assert.ok(need);
  assert.equal(getOpenRun(f.db, f.card), undefined);
  assert.equal((await toggle(true)).statusCode, 202);
  await f.settle();
  assert.equal(getNeedsOwner(f.db, need.id)?.resolution, "host_enabled");
  assert.equal(getOpenRun(f.db, f.card)?.state, "running");
});

function publicationDecisionFixture(t: TestContext) {
  const f = engineServer(t);
  const firstHead = "1".repeat(40);
  const reportedHead = "3".repeat(40);
  const policy = defaultPolicy("test");
  const at = FIXED_CLOCK;
  const cardId = f.card;
  f.app.write(() => {
    setCardStage(f.db, cardId, { stage: "fix", waiting_on: "merge", at, actor: "test" });
    setCardPullRequest(f.db, cardId, { pr_number: 1, head_sha: firstHead });
    const run = reserveRun(f.db, { card_id: cardId, kind: "fix", base_sha: firstHead, deadline_at: at }, at);
    transitionRun(f.db, run.id, "starting", at, "test");
    transitionRun(f.db, run.id, "succeeded", at, "test", {
      head_sha: reportedHead, error_class: "fix_unverified", result: { head_sha: reportedHead, addressed: [] },
    });
    setPublication(f.db, cardId, run.id, at);
    applyFact(f.db, { type: "PullRequestObserved", card_id: cardId, number: 1, state: "open", head_sha: firstHead }, at, policy, "github");
    applyFact(f.db, { type: "PublicationDeadlinePassed", card_id: cardId, run_id: run.id, deadline_at: at }, at, policy, "timer");
  });
  const operator = session(f.db, "test-operator", "operator", at);
  const need = listOpenNeedsOwner(f.db).find((entry) => entry.kind === "fix_not_published")!;
  const path = `/api/needs/${need.id}/decide`;
  const snapshot = async () => (await dispatch(f.app.handler, "/api/now", operator)).json<NowSnapshot>();
  const decide = (body: unknown) => dispatch(f.app.handler, path, { ...operator, method: "POST", body });
  return { ...f, at, firstHead, policy, need, snapshot, decide };
}

test("E28: HTTP rejects a decision after the displayed PR head moves", async (t) => {
  const f = publicationDecisionFixture(t);
  await f.app.start();
  assert.equal((await f.post(`/api/batches/${f.batch}/command`, { command: "start" })).statusCode, 202);
  const shown = (await f.snapshot()).needs.find(({ id }) => id === f.need.id)!.pullRequest;
  assert.deepEqual(shown, { number: 1, headSha: f.firstHead });
  const nextHead = "2".repeat(40);
  f.app.write(() => {
    applyFact(f.db, { type: "PullRequestObserved", card_id: f.card, number: 1, state: "open", head_sha: nextHead },
      f.at, f.policy, "github");
  });
  const before = await f.snapshot();
  const updated = before.needs.find(({ id }) => id === f.need.id)!.pullRequest;
  assert.deepEqual(updated, { number: 1, headSha: nextHead });
  for (const optionId of ["review_current_head", "check_publication", "rerun_fix", "hold"]) {
    const rejected = await f.decide({ optionId, pullRequest: shown });
    assert.equal(rejected.statusCode, 409, optionId);
    assert.match(rejected.json<{ error: string }>().error, /changed since you looked.*refresh/i);
  }
  assert.equal((await f.decide({ optionId: "review_current_head", pullRequest: { ...updated, number: 2 } })).statusCode, 409);
  assert.equal((await f.decide({ optionId: "review_current_head" })).statusCode, 409);
  assert.equal((await f.snapshot()).seq, before.seq);
  assert.equal(listOwnerActions(f.db, f.card).length, 0);
  assert.equal(getNeedsOwner(f.db, f.need.id)?.resolved_at, null);
  assert.equal(getOpenRun(f.db, f.card), undefined);
  assert.equal((await f.decide({ optionId: "review_current_head", pullRequest: updated })).statusCode, 202);
  await f.settle();
  assert.equal(getOpenRun(f.db, f.card)?.base_sha, nextHead);
});

test("E29: a missing attached PR invalidates the fix adoption action for both GitHub statuses", async (t) => {
  for (const status of [404, 410]) {
    await t.test(String(status), async (t) => {
      const f = publicationDecisionFixture(t);
      const shown = (await f.snapshot()).needs.find(({ id }) => id === f.need.id)!;
      assert.ok(shown.options.some(({ id }) => id === "review_current_head"));
      const source = new GitHubTaskSource("synthetic", { fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/pulls/1")) return Response.json({}, { status });
        if (url.pathname.endsWith("/issues/1")) return new Response(null, { status: 404 });
        assert.ok(url.pathname.endsWith("/issues"), url.pathname);
        return Response.json([]);
      } });
      const sync = () => syncProjectTasks(f.db, f.project, source, {
        at: f.at, applyFact: (fact) => applyTaskFact(f.db, fact, f.at, f.policy),
      });
      await sync();
      f.app.write(() => {});
      assert.deepEqual((await f.snapshot()).needs.find(({ id }) => id === f.need.id)?.pullRequest, shown.pullRequest);
      await sync();
      f.app.write(() => {});
      const updated = (await f.snapshot()).needs.find(({ id }) => id === f.need.id)!;
      assert.deepEqual(updated.pullRequest, { number: 1, headSha: null });
      assert.ok(updated.options.some(({ id }) => id === "check_publication"));
      for (const optionId of ["review_current_head", "rerun_fix"]) {
        assert.ok(!updated.options.some(({ id }) => id === optionId));
        assert.equal((await f.decide({ optionId, pullRequest: shown.pullRequest })).statusCode, 409);
        assert.equal((await f.decide({ optionId, pullRequest: updated.pullRequest })).statusCode, 422);
      }
      assert.equal(getCard(f.db, f.card)?.stage, "fix");
      assert.equal(getOpenRun(f.db, f.card), undefined);
    });
  }
});

test("E31: Now hides and HTTP rejects PR decisions when the head is unavailable", async (t) => {
  for (const [kind, optionId, stage] of [
    ["ready_to_merge", "send_back", "merge"],
    ["pr_closed", "continue_new_pr", "review"],
  ] as const) {
    await t.test(optionId, async (t) => {
      const f = engineServer(t);
      const at = FIXED_CLOCK;
      let entryId = 0;
      f.app.write(() => {
        setCardStage(f.db, f.card, { stage, waiting_on: "owner", at, actor: "test" });
        setCardPullRequest(f.db, f.card, { pr_number: 8, head_sha: "1".repeat(40) });
        setCardHold(f.db, f.card, { hold: "owner", reason: kind, at, actor: "test" });
        const cause = recordEvent(f.db, { at, kind: "need.opened", card_id: f.card, actor: "test" });
        entryId = openNeedsOwner(f.db, {
          card_id: f.card, kind, reason: "The pull request needs a decision", cause_event_id: cause,
          options: kind === "ready_to_merge" ? ["merge_on_github", "send_back"] : ["drop", "continue_new_pr"],
        }, at);
        applyFact(f.db, { type: "PullRequestObserved", card_id: f.card, number: 8, state: "missing", head_sha: null },
          at, defaultPolicy("test"), "github");
      });
      const operator = session(f.db, "test-operator", "operator", at);
      const snapshot = (await dispatch(f.app.handler, "/api/now", operator)).json<NowSnapshot>();
      const need = snapshot.needs.find(({ id }) => id === entryId)!;
      assert.deepEqual(need.pullRequest, { number: 8, headSha: null });
      assert.ok(!need.options.some(({ id }) => id === optionId));
      assert.ok(!need.options.some(({ id }) => id === "merge_on_github"));
      const rejected = await f.post(`/api/needs/${entryId}/decide`, { optionId, pullRequest: need.pullRequest, note: "Fix the input" });
      assert.equal(rejected.statusCode, 422);
      assert.match(rejected.json<{ error: string }>().error, /known pull request head/i);
      assert.equal(getNeedsOwner(f.db, entryId)?.resolved_at, null);
      assert.equal(getCard(f.db, f.card)?.stage, stage);
      assert.equal(getCard(f.db, f.card)?.pr_number, 8);
    });
  }
});

test("E22: release a legacy attempt-limit hold after the fix is published by hand", async (t) => {
  const f = engineServer(t);
  const legacyHead = "1".repeat(40);
  const fixHead = "2".repeat(40);
  const cardId = f.card;
  const path = `/api/cards/${cardId}/command`;
  const url = "/api/now";
  const operator = session(f.db, "test-operator", "operator", FIXED_CLOCK);
  const viewer = session(f.db, "test-viewer", "viewer", FIXED_CLOCK);
  const command = { command: "release_hold" };
  f.app.write(() => {
    setCardPullRequest(f.db, cardId, { pr_number: 1, head_sha: fixHead });
    updateCardTaskPullRequest(f.db, cardId, JSON.stringify([1, "open", legacyHead]));
    const fix = reserveRun(f.db, { card_id: cardId, kind: "fix", base_sha: legacyHead, deadline_at: FIXED_CLOCK }, FIXED_CLOCK);
    transitionRun(f.db, fix.id, "starting", FIXED_CLOCK, "test");
    transitionRun(f.db, fix.id, "succeeded", FIXED_CLOCK, "test", { head_sha: fixHead, result: { head_sha: fixHead, addressed: [] } });
    setCardStage(f.db, cardId, { stage: "review", waiting_on: "owner", at: FIXED_CLOCK, actor: "test" });
    setCardHold(f.db, cardId, { hold: "owner", reason: "attempts_used", at: FIXED_CLOCK, actor: "test" });
    for (let i = 0; i < 4; i++) {
      const run = reserveRun(f.db, { card_id: cardId, kind: "review", base_sha: fixHead, deadline_at: FIXED_CLOCK }, FIXED_CLOCK);
      transitionRun(f.db, run.id, "starting", FIXED_CLOCK, "test");
      transitionRun(f.db, run.id, "succeeded", FIXED_CLOCK, "test", { head_sha: legacyHead, error_class: "stale_commit" });
    }
  });
  const cause = recordEvent(f.db, { at: FIXED_CLOCK, kind: "need.opened", card_id: cardId, actor: "test" });
  const entry = openNeedsOwner(f.db, {
    card_id: cardId, kind: "attempts_used", reason: "Review attempts used up", cause_event_id: cause, options: ["one_more", "hold", "drop"],
  }, FIXED_CLOCK);
  const snapshot = async (actor: typeof operator) => (await dispatch(f.app.handler, url, actor)).json<NowSnapshot>();
  assert.match((await snapshot(operator)).needs.find((need) => need.id === entry)!.summary, /Release hold/);
  assert.equal((await f.post(path, command)).statusCode, 409, "an open entry must be decided first");
  assert.equal((await f.post(`/api/needs/${entry}/decide`, { optionId: "hold" })).statusCode, 202);
  assert.equal((await f.post(`/api/batches/${f.batch}/command`, { command: "start" })).statusCode, 202);
  await f.app.start();
  const observePublishedFix = () => f.app.write(() => { applyFact(f.db, {
    type: "PullRequestObserved", card_id: cardId, number: 1, state: "open", head_sha: fixHead,
  }, FIXED_CLOCK, defaultPolicy("test"), "github"); });
  observePublishedFix();
  await f.settle();
  assert.equal(getOpenRun(f.db, cardId), undefined);
  const releaseAction = (s: NowSnapshot) => s.cards.find((card) => card.id === cardId)?.detail.actions.find((a) => a.kind === "release_hold");
  assert.equal(releaseAction(await snapshot(operator))?.enabled, true);
  assert.equal(releaseAction(await snapshot(viewer))?.enabled, false);
  assert.equal((await dispatch(f.app.handler, path, { ...viewer, method: "POST", body: command })).statusCode, 403);
  assert.equal((await dispatch(f.app.handler, path, { ...operator, method: "POST", body: command, headers: { origin: "null" } })).statusCode, 403);
  assert.equal((await dispatch(f.app.handler, path, { ...operator, method: "POST", body: command })).statusCode, 202);
  observePublishedFix();
  await f.settle();
  assert.equal((await f.post(path, command)).statusCode, 409);
  assert.equal(getCard(f.db, cardId)?.hold, "none");
  assert.equal(getOpenRun(f.db, cardId)?.base_sha, fixHead);
  const runs = listCardRuns(f.db, cardId);
  assert.equal(runs.filter((run) => run.kind === "fix").length, 1);
  assert.equal(runs.filter((run) => run.kind === "review").length, 5);
  assert.equal(releaseAction(await snapshot(operator)), undefined);
  const action = listOwnerActions(f.db, cardId).find(({ kind }) => kind === "card.hold_released")!;
  assert.equal(action.user_id, operator.id);
  assert.match(action.detail!, /resume.*existing limits/);
  assert.equal(getNeedsOwner(f.db, entry)?.resolution, "hold");
});

test("the live scheduler requires owner approval for the first fix when the effective limit is zero", async (t) => {
  for (const inherited of [false, true]) {
    await t.test(inherited ? "inherited global limit" : "project override", async (t) => {
      const f = engineServer(t);
      const rules = { parallelLimit: 1, workModel: "default", reviewModel: "default" };
      writeSettingValue(f.db, "policy.max_fix_rounds", inherited ? 0 : 3, FIXED_CLOCK, null);
      writeSettingValue(f.db, `project.${f.project}.rules`, inherited ? rules : { ...rules, maxFixRounds: 0 }, FIXED_CLOCK, null);
      await f.app.start();
      assert.equal((await f.post(`/api/batches/${f.batch}/command`, { command: "start" })).statusCode, 202);
      await f.settle();
      const sha = "4".repeat(40);
      await f.report({ pr_number: 4, head_sha: sha, summary: "Ready for review" });
      f.app.write(() => { applyFact(f.db, {
        type: "PullRequestObserved", card_id: f.card, number: 4, state: "open", head_sha: sha,
      }, FIXED_CLOCK, { ...defaultPolicy("test"), max_fix_rounds: 0 }, "github"); });
      await f.settle();
      assert.equal(getOpenRun(f.db, f.card)?.kind, "review");
      await f.report({ verdict: "changes", reviewed_sha: sha, findings: [{ severity: "major", title: "Fix this" }] });
      const need = listOpenNeedsOwner(f.db).find((entry) => entry.kind === "fix_rounds_used")!;
      assert.ok(need);
      assert.equal(getOpenRun(f.db, f.card), undefined);
      assert.equal((await f.post(`/api/needs/${need.id}/decide`, { optionId: "one_more" })).statusCode, 202);
      await f.settle();
      assert.equal(getOpenRun(f.db, f.card)?.kind, "fix");
    });
  }
});

test("the live GitHub source reads the credential per request even at the same stored revision", async (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const name = CONNECTIONS[0].secretName;
  putSecret(db, { name, key_version: 1, ciphertext: Buffer.alloc(32), nonce: Buffer.alloc(12) }, FIXED_CLOCK, null);
  let reads = 0;
  const headers: (string | null)[] = [];
  const source = storedTaskSource(db, {
    async useStored<T>(_name: string, use: (bytes: Uint8Array) => Promise<T>): Promise<T> {
      return use(Buffer.from(`fixture-${++reads}`));
    },
  }, async (_input, init) => {
    headers.push(new Headers(init?.headers).get("authorization"));
    return Response.json([]);
  });
  await source.findComment("example/tasks", 1, "first");
  await source.findComment("example/tasks", 1, "second");
  assert.deepEqual(headers, ["Bearer fixture-1", "Bearer fixture-2"]);
  assert.equal(reads, 2);
});

test("the shutdown deadline closes a live HTTP connection even if the app fails to stop", { timeout: 1000 }, async (t) => {
  const server = createServer(() => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.closeAllConnections());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const request = get(`http://127.0.0.1:${address.port}/`);
  const disconnected = new Promise<void>((resolve) => request.once("error", () => resolve()));
  await once(server, "request");
  await assert.rejects(stopServing(server, () => new Promise(() => {}), 20), /shutdown deadline/);
  await disconnected;
  assert.equal(server.listening, false);
});
