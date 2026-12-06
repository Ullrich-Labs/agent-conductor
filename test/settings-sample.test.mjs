// Settings sample data, commands, roles and stream logic: docs/design/settings-screen-data.md sections 2 to 5 and 7.
import assert from "node:assert/strict";
import test from "node:test";
import { applySettingsOps } from "../src/settings/apply.ts";
import { AUDIT_LIMIT, ROLE_COMMANDS, ROLE_DENIED, SLOT_ROLES } from "../src/settings/contract.ts";
import { edgesWorld, normalWorld, SETTINGS_LIVE_LOOP, SETTINGS_SCENARIOS } from "../src/settings/sample/scenarios.ts";
import { assemble, assembleNeutral, connectionState, runCommand, ScriptedSettingsServer } from "../src/settings/sample/world.ts";
import { LiveClient } from "../src/web/client.ts";

const snapshots = Object.fromEntries(Object.entries(SETTINGS_SCENARIOS).map(([name, make]) => [name, assemble(make())]));
const allCommands = (s) => [...s.connections, ...s.projects, ...s.servers].flatMap((x) => x.commands).concat([s.create.project, s.create.server]);

/** Section 7, rule 4. */
function problems(s) {
  const out = [];
  const tests = [...s.connections, ...s.projects, ...s.servers].map((x) => [x, x.test]);
  for (const srv of s.servers) {
    for (const role of SLOT_ROLES) {
      const x = srv.slots[role];
      if (!(x.busy >= 0 && x.busy <= x.total && x.total <= s.choices.maxSlotsPerRole)) out.push(`${srv.name}: ${role} slots out of range`);
    }
    if (!srv.enabled && srv.state !== "disabled") out.push(`${srv.name}: disabled but state ${srv.state}`);
    if (srv.enabled && srv.state === "disabled") out.push(`${srv.name}: enabled but state disabled`);
  }
  for (const [x, t] of tests) {
    if (t && (t.state === "running") !== (t.finishedAt === null)) out.push(`${x.name}: running test and finishedAt disagree`);
    if (t?.state === "running" && x.commands.find((c) => c.command === "test").enabled) out.push(`${x.name}: test enabled while one runs`);
  }
  for (const c of s.connections) {
    const unset = c.keys.some((k) => !k.set);
    if (unset !== (c.state === "not_set_up")) out.push(`${c.id}: state ${c.state} with keys ${JSON.stringify(c.keys)}`);
  }
  for (const p of s.projects) {
    const r = p.rules;
    if (r.parallelLimit < 1 || r.parallelLimit > s.choices.maxParallelLimit) out.push(`${p.repo}: parallel limit`);
    if (r.maxFixRounds < 0 || r.maxFixRounds > s.choices.maxFixRounds) out.push(`${p.repo}: fix rounds`);
    if (!s.choices.models.includes(r.workModel) || !s.choices.models.includes(r.reviewModel)) out.push(`${p.repo}: model`);
  }
  const ids = s.audit.map((a) => a.id);
  if (JSON.stringify(ids) !== JSON.stringify([...ids].sort((a, b) => b - a)) || ids.length > AUDIT_LIMIT) out.push("audit order or length");
  return out;
}

for (const [name, s] of Object.entries(snapshots)) {
  test(`settings scenario ${name} follows the sample rules`, () => {
    assert.deepEqual(problems(s), []);
  });
}

test("the scenarios cover the states of section 7.1", () => {
  const { normal, edges, operator, viewer, empty } = snapshots;
  const states = new Set(Object.values(snapshots).flatMap((s) => s.connections.map((c) => c.state)));
  assert.deepEqual([...states].sort(), ["connected", "failing", "not_set_up", "untested"]);
  const notSetUp = empty.connections[0];
  assert.equal(notSetUp.commands.find((c) => c.command === "test").enabled, false, "test disabled without a key");
  assert.ok(edges.projects.some((p) => !p.enabled), "a disabled project");
  assert.ok(edges.projects.some((p) => p.test?.state === "failed"), "a project with a failed test");
  assert.ok(edges.projects.some((p) => p.enabled && p.test?.state === "passed"), "a project with a passed test");
  assert.ok(edges.servers.some((x) => x.state === "disabled"), "a disabled server");
  assert.ok(edges.servers.some((x) => x.state === "unreachable" && x.test?.state === "failed"), "an unreachable server with a failed test");
  assert.ok(edges.servers.some((x) => x.slots.gate.total > 0), "a gate slot");
  assert.ok(edges.servers.some((x) => x.test?.state === "running"), "a test running");
  assert.ok(normal.checklist.every((c) => c.done), "checklist all done in normal");
  assert.ok(edges.checklist.some((c) => !c.done) && empty.checklist.some((c) => !c.done));
  const actions = new Set(edges.audit.map((a) => a.action));
  for (const action of ["Replaced key", "Added project", "Changed project", "Added server", "Changed slots", "Disabled server", "Enabled server"]) {
    assert.ok(actions.has(action), `audit shows ${action}`);
  }
  assert.equal(empty.audit.length + empty.projects.length + empty.servers.length, 0, "empty has nothing");
  assert.ok(allCommands(viewer).every((c) => !c.enabled && c.disabledText === ROLE_DENIED.viewer), "viewer: every command disabled");
  for (const c of allCommands(operator)) {
    if (ROLE_COMMANDS.operator.has(c.command)) assert.notEqual(c.disabledText, ROLE_DENIED.operator);
    else assert.deepEqual([c.enabled, c.disabledText], [false, ROLE_DENIED.operator]);
  }
  assert.equal(normal.viewer.role, "admin");
  assert.equal(edges.viewer.role, "admin");
});

test("connection state follows section 2.1", () => {
  const w = normalWorld();
  const c = w.connections[0];
  assert.equal(connectionState(c), "connected");
  c.keys[0].updatedAt = c.test.finishedAt + 1;
  assert.equal(connectionState(c), "untested");
  c.test = { ...c.test, state: "failed", finishedAt: c.keys[0].updatedAt + 1 };
  assert.equal(connectionState(c), "failing");
  c.lastFinished = c.test;
  c.test = { ...c.test, state: "running", finishedAt: null };
  assert.equal(connectionState(c), "failing", "a running test does not change the state");
  c.keys[0].set = false;
  assert.equal(connectionState(c), "not_set_up");
});

/** Runs a command and applies its writes in order, as the sample server does after the delays. */
function run(server, body) {
  const reply = runCommand(server.world, body);
  const messages = reply.writes.map(({ write }) => server.change(write)).filter(Boolean);
  return { reply, messages };
}

test("a key value is checked and then dropped: it is in no snapshot, message, audit row or error", () => {
  const planted = "sample-planted-value-0123456789";
  const server = new ScriptedSettingsServer(edgesWorld());
  const bad = runCommand(server.world, { command: "key.replace", connectionId: "github", key: "token", value: `${planted}\nsecond line` });
  assert.equal(bad.status, 422);
  assert.ok(!JSON.stringify(bad).includes(planted), "not in the error");
  const { reply, messages } = run(server, { command: "key.replace", connectionId: "github", key: "token", value: planted });
  assert.equal(reply.status, 202);
  assert.equal(messages.length, 1);
  const everything = JSON.stringify([server.world, server.ring, messages, ...["admin", "operator", "viewer"].map((r) => server.snapshot(r))]);
  assert.ok(!everything.includes(planted), "the value is nowhere");
  assert.ok(!everything.includes(planted.slice(-4)), "not even its end");
  const ops = messages[0].ops.map((o) => o.op);
  assert.ok(ops.includes("connection.put") && ops.includes("audit.add"));
  const github = server.snapshot().connections.find((c) => c.id === "github");
  assert.equal(github.keys[0].updatedBy, "Alex");
  assert.equal(github.state, "untested");
  assert.equal(server.snapshot().audit[0].action, "Replaced key");
  assert.equal(server.snapshot().audit[0].detail, null);
});

test("stored messages are the same for every role (section 3, rule 7)", () => {
  const server = new ScriptedSettingsServer(edgesWorld());
  run(server, { command: "server.set_enabled", id: 3, enabled: true });
  run(server, { command: "test", target: "server", id: 5 });
  const neutral = JSON.stringify(server.ring);
  for (const text of Object.values(ROLE_DENIED)) assert.ok(!neutral.includes(text), "no role text in the ring");
  const forViewer = server.replay(server.world.boot, 0, "viewer");
  const forAdmin = server.replay(server.world.boot, 0, "admin");
  const commands = (messages) => messages.flatMap((m) => m.ops).flatMap((o) => o.server?.commands ?? []);
  assert.ok(commands(forViewer).every((c) => !c.enabled));
  assert.ok(commands(forAdmin).some((c) => c.enabled));
  assert.equal(JSON.stringify(server.ring), neutral, "replaying does not change the ring");
  assert.deepEqual(assembleNeutral(server.world).create.project, { command: "project.add", enabled: true, disabledText: null });
});

test("the server checks commands for role and state (section 4)", () => {
  const status = (world, body) => runCommand(world, body).status;
  const edges = edgesWorld();
  assert.equal(status(edges, { command: "server.edit", id: 1, slots: { worker: 2, reviewer: 1, gate: 0 } }), 409, "below busy");
  assert.equal(runCommand(edges, { command: "server.edit", id: 1, slots: { worker: 2, reviewer: 1, gate: 0 } }).field, "slots.worker");
  assert.equal(status(edges, { command: "server.edit", id: 1, slots: { worker: 9, reviewer: 1, gate: 0 } }), 422, "above the maximum");
  assert.equal(status(edges, { command: "server.edit", id: 1, slots: { worker: 3, reviewer: 1, gate: 0 } }), 409, "nothing changed");
  assert.equal(status(edges, { command: "test", target: "server", id: 4 }), 409, "a test is running");
  assert.equal(status(edges, { command: "project.add", repo: "not a repo", defaultBranch: "main", rules: edges.projects[0].rules }), 422);
  assert.equal(status(edges, { command: "project.add", repo: "example/shop-web", defaultBranch: "main", rules: edges.projects[0].rules }), 409);
  assert.equal(status(edges, { command: "project.add", repo: "example/new", defaultBranch: "main", rules: { ...edges.projects[0].rules, parallelLimit: 0 } }), 422);
  assert.equal(status(edges, { command: "project.add", repo: "example/new", defaultBranch: "../x", rules: edges.projects[0].rules }), 422);
  assert.equal(status(edges, { command: "server.add", name: "linux-1", slots: { worker: 1, reviewer: 0, gate: 0 } }), 409);
  assert.equal(status(edges, { command: "server.add", name: "Bad Name", slots: { worker: 1, reviewer: 0, gate: 0 } }), 422);
  assert.equal(status(edges, { command: "server.set_enabled", id: 1, enabled: true }), 409, "already enabled");
  assert.equal(status(edges, { command: "nonsense" }), 400);
  assert.equal(status(edges, null), 400);
  const empty = SETTINGS_SCENARIOS.empty();
  assert.equal(status(empty, { command: "test", target: "connection", id: "github" }), 409, "a key is not set");
  const operator = SETTINGS_SCENARIOS.operator();
  assert.equal(status(operator, { command: "test", target: "server", id: 5 }), 202);
  assert.equal(status(operator, { command: "server.set_enabled", id: 3, enabled: true }), 202);
  assert.equal(status(operator, { command: "server.edit", id: 2, slots: { worker: 3, reviewer: 2, gate: 1 } }), 403);
  assert.equal(status(operator, { command: "key.replace", connectionId: "github", key: "token", value: "x" }), 403);
  const viewer = SETTINGS_SCENARIOS.viewer();
  assert.equal(status(viewer, { command: "test", target: "server", id: 5 }), 403);
});

test("a test sends a running change, then its result", () => {
  const server = new ScriptedSettingsServer(edgesWorld());
  const { messages } = run(server, { command: "test", target: "server", id: 5 });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].ops[0].server.test.state, "running");
  assert.equal(messages[0].ops[0].server.commands.find((c) => c.command === "test").enabled, false);
  assert.equal(messages[1].ops[0].server.test.state, "failed");
  assert.match(messages[1].ops[0].server.test.text, /No answer/);
  const ok = run(server, { command: "test", target: "connection", id: "github" });
  assert.equal(ok.messages[1].ops.find((o) => o.op === "connection.put").connection.state, "connected");
  assert.ok(ok.messages[1].ops.some((o) => o.op === "checklist.put"), "the checklist follows");
  assert.equal(server.snapshot().audit.filter((a) => a.action.includes("test")).length, 0, "tests write no audit row");
});

test("edits write one audit row with the change, and slots keep what is busy", () => {
  const server = new ScriptedSettingsServer(normalWorld());
  run(server, { command: "server.edit", id: 1, slots: { worker: 4, reviewer: 0, gate: 1 } });
  const s = server.snapshot();
  assert.deepEqual(SLOT_ROLES.map((r) => s.servers[0].slots[r].total), [4, 0, 1]);
  assert.equal(s.audit[0].detail, "worker 3 → 4, reviewer 1 → 0, gate 0 → 1");
  const rules = { ...s.projects[0].rules, maxFixRounds: 5 };
  run(server, { command: "project.edit", id: 1, defaultBranch: "main", enabled: false, rules });
  const p = server.snapshot().projects[0];
  assert.equal(p.enabled, false);
  assert.equal(server.snapshot().audit[0].detail, "disabled, fix rounds 3 → 5");
  run(server, { command: "project.add", repo: "example/new-app", defaultBranch: "develop", rules });
  assert.ok(server.snapshot().projects.some((x) => x.name === "new-app"));
});

test("apply keeps orders and the 50 newest audit rows; applying twice gives the same state", () => {
  const server = new ScriptedSettingsServer(normalWorld());
  const start = server.snapshot();
  let state = start;
  for (let i = 0; i < 150; i += 1) {
    const message = server.change(SETTINGS_LIVE_LOOP[i % SETTINGS_LIVE_LOOP.length]);
    if (message) state = applySettingsOps(state, message.ops);
  }
  run(server, { command: "server.add", name: "a-first", slots: { worker: 1, reviewer: 0, gate: 0 } });
  state = applySettingsOps(state, server.ring.at(-1).ops);
  const fresh = server.snapshot();
  assert.equal(state.audit.length, AUDIT_LIMIT);
  assert.deepEqual({ ...state, seq: 0, serverTime: 0 }, { ...fresh, seq: 0, serverTime: 0 });
  assert.deepEqual(applySettingsOps(state, server.ring.at(-1).ops), state);
  assert.equal(state.servers[0].name, "a-first", "servers stay ordered by name");
  assert.throws(() => applySettingsOps(state, [{ op: "nonsense" }]));
});

test("the shared stream logic drives the settings screen (Now contract section 3.3)", () => {
  const server = new ScriptedSettingsServer(normalWorld());
  const calls = [];
  const transport = {
    requestSnapshot: () => calls.push(["snapshot"]),
    openStream: (no, params) => calls.push(["open", no, params]),
    closeStream: (no) => calls.push(["close", no]),
  };
  let now = 0;
  const client = new LiveClient(transport, () => now, applySettingsOps);
  client.start();
  client.snapshotArrived(server.snapshot());
  assert.deepEqual(calls.at(-1), ["open", 1, { boot: server.world.boot, after: 0, access: "sample-settings.r1" }]);
  const m1 = server.change(SETTINGS_LIVE_LOOP[0]);
  client.streamMessage(1, m1);
  client.streamMessage(1, m1);
  assert.equal(client.state.seq, 1, "a duplicate is ignored");
  assert.deepEqual({ ...client.state, serverTime: 0 }, { ...server.snapshot(), serverTime: 0 });
  server.change(SETTINGS_LIVE_LOOP[1]);
  const m3 = server.change(SETTINGS_LIVE_LOOP[2]);
  client.streamMessage(1, m3);
  assert.deepEqual(calls.at(-1), ["snapshot"], "a gap reloads");
  client.snapshotArrived(server.snapshot());
  client.streamMessage(2, { type: "change", boot: server.world.boot, seq: server.world.seq + 1, at: 0, ops: [{ op: "unknown.put" }] });
  assert.deepEqual(calls.at(-1), ["snapshot"], "an unknown op reloads");
  client.snapshotRefused();
  assert.equal(client.view, "sign_in");
  now += 1;
});
