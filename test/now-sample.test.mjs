// Sample data and stream logic for the Now screen: docs/design/now-screen-data.md sections 3 and 7.
import assert from "node:assert/strict";
import test from "node:test";
import { applyOps } from "../src/now/apply.ts";
import { streamFixtures } from "../src/now/sample/fixtures.ts";
import { checkSnapshot } from "../src/now/sample/rules.ts";
import { edgesWorld, normalWorld, SCENARIOS } from "../src/now/sample/scenarios.ts";
import { commandReply, LIVE_SCRIPT } from "../src/now/sample/live.ts";
import { assemble, assembleNeutral, cloneWorld, ScriptedServer } from "../src/now/sample/world.ts";
import { NowClient } from "../src/web/client.ts";

const snapshots = Object.fromEntries(Object.entries(SCENARIOS).map(([name, make]) => [name, assemble(make())]));

/** State equality for expect_state: everything in order, the clock reading aside. */
function canonical(s) {
  return { ...s, serverTime: 0 };
}

for (const [name, snapshot] of Object.entries(snapshots)) {
  test(`scenario ${name} follows the contract rules`, () => {
    assert.deepEqual(checkSnapshot(snapshot), []);
  });
}

test("the scenarios cover the states of section 7.1", () => {
  const { normal, edges, viewer, quiet, empty } = snapshots;
  const lanes = (s) => new Set(s.cards.map((c) => c.lane));
  assert.equal(lanes(edges).size, 5, "every lane has cards in edges");
  const upNext = edges.cards.filter((c) => c.lane === "up_next");
  assert.ok(upNext.some((c) => c.ready), "a ready card");
  assert.ok(upNext.some((c) => c.batch && c.waiting.reason === "dependency_open"), "a queued card waiting on a dependency");
  assert.ok(upNext.some((c) => !c.batch && c.hold !== "none"), "an unbatched held card");
  assert.ok(edges.lanes[0].backlog > 0, "a non-zero backlog");
  const done = edges.cards.filter((c) => c.lane === "done_today");
  assert.ok(done.some((c) => c.outcome === "merged" && c.rounds.fix === 0));
  assert.ok(done.some((c) => c.outcome === "merged" && c.rounds.fix > 0));
  assert.ok(done.some((c) => c.outcome === "dropped"));
  assert.ok(edges.cards.some((c) => c.hold === "owner" && c.needIds.length > 0));
  assert.ok(edges.cards.some((c) => c.hold === "blocked" && c.needIds.length === 0));

  const kinds = new Set(edges.needs.map((n) => n.kind));
  assert.equal(kinds.size, 11, "one entry of each kind");
  assert.ok(edges.needs.find((n) => n.kind === "batch_stuck").stuck.length > 0);
  assert.ok(edges.needs.some((n) => n.options.some((o) => o.needsNote && o.id === "send_back")));

  const runs = edges.cards.flatMap((c) => c.detail.runs.map((r) => ({ card: c, run: r })));
  for (const state of ["reserved", "starting", "running", "unknown"]) assert.ok(runs.some(({ run }) => run.state === state), state);
  assert.ok(edges.cards.some((c) => c.run?.state === "unknown" && c.tone === "warn" && c.needIds.length === 0));
  assert.ok(runs.some(({ run }) => run.cancelRequestedAt !== null && run.state === "running"));
  assert.ok(runs.some(({ run }) => run.nudges > 0));
  assert.ok(runs.some(({ run }) => run.state === "failed" && run.errorClass === "no_report"));
  assert.ok(runs.some(({ run }) => run.verdict === "changes" && run.findings.some((f) => f.fixedByRunId !== null)
    && run.findings.length > 1));
  assert.ok(runs.some(({ card, run }) => run.kind === "review" && card.pr && run.reviewedSha !== card.pr.headSha));
  assert.ok(runs.some(({ run }) => run.attempt === 2));
  assert.ok(edges.cards.some((c) => c.rounds.fix > edges.policy.maxFixRounds && c.needIds.length === 0));
  assert.ok(edges.cards.some((c) => c.detail.dependencies.some((d) => !edges.cards.some((o) => o.id === d.cardId))));

  const reasons = new Set([...edges.cards, ...normal.cards].map((c) => c.waiting.reason));
  for (const reason of ["none", "agent_working", "run_starting", "run_unclear", "cancel_pending", "not_in_batch", "batch_draft",
    "batch_paused", "batch_limit", "no_free_slot", "reviewer_server_excluded", "fix_server_busy", "dependency_open",
    "owner_decision", "held"]) {
    assert.ok(reasons.has(reason), `waiting reason ${reason}`);
  }

  const states = new Set(edges.batches.map((b) => b.state));
  for (const state of ["draft", "running", "paused", "done", "stopped"]) assert.ok(states.has(state), state);
  assert.ok(edges.batches.some((b) => b.state === "draft" && b.counts.cards === 0 && !b.commands[0].enabled));
  assert.ok(edges.batches.some((b) => b.state === "running" && b.openRuns === b.parallelLimit));
  assert.equal(new Set(edges.batches.map((b) => b.projectId)).size, 2);
  assert.equal(normal.batches.length, 1);

  assert.ok(edges.servers.some((s) => s.roles.includes("worker") && s.free.worker === 0 && s.state === "ok"));
  assert.ok(edges.servers.some((s) => s.roles.includes("gate") && s.free.gate > 0));
  assert.ok(edges.servers.some((s) => s.state === "disabled"));
  assert.ok(edges.servers.some((s) => s.state === "unreachable"));
  assert.ok(edges.status.runtimes.some((r) => r.state === "degraded"));

  assert.equal(viewer.viewer.role, "viewer");
  assert.ok(viewer.needs.length > 0 && viewer.batches.length > 0);

  assert.equal(empty.cards.length + empty.projects.length + empty.batches.length + empty.needs.length + empty.servers.length, 0);
  assert.ok(quiet.cards.length > 0 && quiet.needs.length === 0);
  assert.ok(quiet.lanes.some((l) => l.count === 0));
  assert.ok(quiet.cards.some((c) => c.run === null));
});

test("applying the same ops twice gives the same state", () => {
  const fixture = streamFixtures().find((f) => f.name === "stream-moves");
  const message = fixture.steps.find((s) => s.step === "message").message;
  const once = applyOps(snapshots.normal, message.ops);
  assert.deepEqual(applyOps(once, message.ops), once);
});

test("an unknown op throws, so the screen reloads", () => {
  assert.throws(() => applyOps(snapshots.normal, [{ op: "card.patch", id: 1 }]), /unknown op/);
});

/** Drives the screen's stream logic with a fixture's steps (section 7, StreamFixture). */
function runFixture(fixture) {
  let clock = 1_700_000_000_000;
  const requests = [];
  const closed = new Set();
  const client = new NowClient({
    requestSnapshot: () => requests.push({ type: "snapshot" }),
    openStream: (no, params) => requests.push({ type: "open", no, params }),
    closeStream: (no) => closed.add(no),
  }, () => clock);
  client.start();
  let current = null;
  fixture.steps.forEach((step, index) => {
    const at = `${fixture.name} step ${index} (${step.step})`;
    switch (step.step) {
      case "snapshot": {
        assert.equal(requests.shift()?.type, "snapshot", `${at}: no snapshot request waiting`);
        client.snapshotArrived(step.snapshot);
        break;
      }
      case "expect_open": {
        const request = requests.shift();
        assert.equal(request?.type, "open", `${at}: no stream request`);
        assert.deepEqual(request.params, { boot: step.boot, after: step.after, access: step.access }, at);
        current = request.no;
        break;
      }
      case "message":
        assert.equal(requests.length, 0, `${at}: unanswered request ${JSON.stringify(requests[0])}`);
        assert.ok(current !== null && !closed.has(current), `${at}: no open stream`);
        client.streamMessage(current, step.message);
        break;
      case "close":
        client.streamClosed(current, step.cause);
        break;
      case "refuse": {
        const request = requests.shift();
        if (request?.type === "snapshot") client.snapshotRefused();
        else client.streamRefused(request?.type === "open" ? request.no : current);
        break;
      }
      case "silence":
        clock += step.ms;
        client.tick();
        break;
      case "expect_state":
        assert.equal(client.view, "board", at);
        assert.deepEqual(canonical(client.state), canonical(step.snapshot), at);
        break;
      case "expect_sign_in":
        assert.equal(client.view, "sign_in", at);
        break;
    }
  });
  assert.deepEqual(requests, [], `${fixture.name}: requests left unanswered`);
  assert.ok(["expect_state", "expect_sign_in"].includes(fixture.steps.at(-1).step), `${fixture.name}: ends with an expectation`);
}

for (const fixture of streamFixtures()) {
  test(`stream fixture ${fixture.name}`, () => {
    for (const step of fixture.steps) {
      if (step.step === "snapshot" || step.step === "expect_state") assert.deepEqual(checkSnapshot(step.snapshot), [], fixture.name);
    }
    runFixture(fixture);
  });
}

test("the stream fixtures cover the stream states of section 7.1", () => {
  const fixtures = streamFixtures();
  const names = new Set(fixtures.map((f) => f.name));
  for (const name of ["stream-moves", "stream-backlog", "stream-activity", "stream-gap", "stream-reload", "stream-new-boot",
    "stream-day", "stream-role-closed", "stream-role-disconnect", "stream-sign-out", "stream-replay-disconnect"]) {
    assert.ok(names.has(name), name);
  }
  const ops = (name) => fixtures.find((f) => f.name === name).steps
    .filter((s) => s.step === "message" && s.message.type === "change").flatMap((s) => s.message.ops.map((o) => o.op));
  assert.ok(ops("stream-moves").includes("server.put") && ops("stream-moves").includes("lanes.put"));
  assert.ok(ops("stream-moves").includes("need.put") && ops("stream-moves").includes("need.drop"));
  assert.ok(ops("stream-moves").includes("status.put"));
  assert.ok(ops("stream-backlog").includes("card.drop"));
  assert.ok(ops("stream-day").includes("day.put") && ops("stream-day").includes("batch.drop"));
  assert.equal(ops("stream-activity").filter((o) => o === "activity.add").length, 10);
  const backlog = fixtures.find((f) => f.name === "stream-backlog");
  assert.equal(backlog.steps.at(-1).snapshot.lanes[0].backlog, backlog.steps[0].snapshot.lanes[0].backlog + 1);
});

test("the served live day replays to the snapshot, with unique activity ids", () => {
  const srv = new ScriptedServer(normalWorld());
  let state = srv.snapshot();
  for (const write of LIVE_SCRIPT) {
    const message = srv.change(write);
    assert.ok(message, "every step changes something shown");
    assert.equal(message.seq, state.seq + 1);
    state = { ...applyOps(state, message.ops), seq: message.seq };
    assert.deepEqual(checkSnapshot(srv.snapshot()), []);
  }
  assert.deepEqual(canonical(state), canonical(srv.snapshot()));
  const ids = srv.world.activity.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, "no activity id is used twice");
});

test("a live batch update keeps the order of section 4.6", () => {
  const before = snapshots.edges;
  const paused = before.batches.find((b) => b.state === "paused");
  const resumed = { ...paused, state: "running", startedAt: before.serverTime };
  const after = applyOps(before, [{ op: "batch.put", batch: resumed }]);
  const running = after.batches.filter((b) => b.state === "running");
  assert.equal(running.at(-1).id, paused.id, "a resumed batch moves among the running ones, last by startedAt");
  assert.ok(after.batches.findIndex((b) => b.id === paused.id) < after.batches.findIndex((b) => b.state === "draft"));
});

test("replay fills per-viewer fields for the receiving session's role", () => {
  const srv = new ScriptedServer(edgesWorld());
  const message = srv.change(commandReply(srv.world, 3, "pause").write);
  const stored = srv.ring.at(-1);
  const storedBatch = stored.ops.find((o) => o.op === "batch.put").batch;
  assert.ok(storedBatch.commands.every((c) => !c.enabled && c.disabledText === null), "the ring holds neutral objects");
  assert.ok(message.ops.find((o) => o.op === "batch.put").batch.commands.every((c) => c.enabled), "the operator may act");
  srv.world.role = "viewer";
  srv.world.roleRevision = 2;
  const replayed = srv.replay(srv.world.boot, 0, "viewer");
  const batch = replayed[0].ops.find((o) => o.op === "batch.put").batch;
  assert.ok(batch.commands.every((c) => !c.enabled && c.disabledText === "Viewers can look but not act."));
  const asOperator = srv.replay(srv.world.boot, 0, "operator");
  assert.ok(asOperator[0].ops.find((o) => o.op === "batch.put").batch.commands.every((c) => c.enabled));
  assert.deepEqual(assembleNeutral(srv.world).batches, assembleNeutral({ ...srv.world, role: "operator" }).batches);
});

test("pause, resume and stop change the waiting reasons of queued cards", () => {
  const srv = new ScriptedServer(edgesWorld());
  const queuedOf = (id) => srv.snapshot().cards.filter((c) => c.batch?.id === id);
  srv.change(commandReply(srv.world, 7, "pause").write);
  assert.ok(queuedOf(7).some((c) => c.waiting.reason === "batch_paused"), "batch_limit becomes batch_paused");
  assert.ok(!queuedOf(7).some((c) => c.waiting.reason === "batch_limit"));
  assert.deepEqual(checkSnapshot(srv.snapshot()), []);
  srv.change(commandReply(srv.world, 7, "resume").write);
  assert.ok(queuedOf(7).some((c) => c.waiting.reason === "batch_limit"), "back to batch_limit at the limit");
  assert.ok(!queuedOf(7).some((c) => c.waiting.reason === "batch_paused"));
  srv.change(commandReply(srv.world, 8, "resume").write);
  const card = srv.snapshot().cards.find((c) => c.key === "#451");
  assert.equal(card.waiting.reason, "batch_limit", "a resumed batch at its limit");
  srv.change(commandReply(srv.world, 5, "start").write);
  assert.equal(srv.snapshot().cards.find((c) => c.key === "#212").waiting.reason, "no_free_slot");
  srv.change(commandReply(srv.world, 7, "stop").write);
  const ready = srv.snapshot().cards.find((c) => c.key === "#433");
  assert.equal(ready.waiting.reason, "not_in_batch", "a removed ready card waits for a batch");
  assert.deepEqual(checkSnapshot(srv.snapshot()), []);
  assert.equal(commandReply(cloneWorld(srv.world), 9, "start").status, 409, "an empty draft cannot start");
});
