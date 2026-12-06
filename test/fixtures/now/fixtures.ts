// Stream fixtures (docs/design/now-screen-data.md section 7, StreamFixture). Each replays one session of
// a screen against a scripted server. Messages are diffs of the scripted server's world, so every
// message lists every object the write changed (section 3.2, rule 2).

import type { NowSnapshot, StreamMessage } from "../../../src/now/contract.ts";
import { DAY, MINUTE, ScriptedServer, addActivity, cloneWorld, type World, type WCard } from "./world.ts";
import { edgesWorld, normalWorld } from "./scenarios.ts";

export interface StreamFixture {
  name: string;
  steps: StreamFixtureStep[];
}

export type StreamFixtureStep =
  | { step: "snapshot"; snapshot: NowSnapshot }
  | { step: "expect_open"; boot: string; after: number; access: string }
  | { step: "message"; message: StreamMessage }
  | { step: "close"; cause: "network" | "server" }
  | { step: "refuse"; status: 401 }
  | { step: "silence"; ms: number }
  | { step: "expect_state"; snapshot: NowSnapshot }
  | { step: "expect_sign_in" };

const card = (w: World, id: number): WCard => w.cards.find((c) => c.id === id)!;
const open = (snapshot: NowSnapshot): StreamFixtureStep =>
  ({ step: "expect_open", boot: snapshot.boot, after: snapshot.seq, access: snapshot.viewer.access });
const msg = (message: StreamMessage | null): StreamFixtureStep => {
  if (message === null) throw new Error("a scripted write changed nothing shown");
  return { step: "message", message };
};
const state = (server: ScriptedServer): StreamFixtureStep => ({ step: "expect_state", snapshot: server.snapshot() });

/** #431 finishes its work on linux-2; a review run is reserved on linux-1. The card moves lanes and a lease ends. */
export function workFinishes(w: World): void {
  const c = card(w, 111);
  const work = c.runs[0];
  work.state = "succeeded";
  work.endedAt = w.now;
  work.deadlineAt = null;
  work.tokensIn = 61_000;
  work.tokensOut = 9_400;
  work.cost = 0.92;
  c.pr = { number: 456, headSha: "4e5f6a7" };
  c.past.push(["working", "agent", c.since]);
  c.stage = "review";
  c.reason = "run_starting";
  c.since = w.now;
  c.line = null;
  c.runs.push({ ...work, id: 1900, kind: "review", state: "reserved", server: 1, slot: 13, model: "Model C", effort: "medium",
    startedAt: null, endedAt: null, deadlineAt: w.now + 30 * MINUTE, tokensIn: null, tokensOut: null, cost: null, findings: [] });
  addActivity(w, 111, "#431 work finished on linux-2; review reserved on linux-1");
}

export function runOverdue(w: World): void {
  const c = card(w, 112);
  c.runs[0].deadlineAt = w.now - MINUTE;
  c.hold = "owner";
  c.past.push(["working", "agent", c.since]);
  c.reason = "owner_decision";
  c.since = w.now;
  w.needs.push({ id: 390, kind: "run_overdue", cardId: 112, batchId: null, openedAt: w.now,
    summary: "The agent passed its deadline and is still running." });
  addActivity(w, 112, "#432 passed its deadline");
}

export function waitLonger(w: World): void {
  const c = card(w, 112);
  c.runs[0].deadlineAt = w.now + 30 * MINUTE;
  c.hold = "none";
  c.past.push(["working", "owner", c.since]);
  c.reason = "agent_working";
  c.since = w.now;
  w.needs = w.needs.filter((n) => n.id !== 390);
  addActivity(w, 112, "#432 you chose: wait 30 min more");
}

export function healthDegraded(w: World): void {
  w.runtimes = [{ name: "T3 Code", state: "degraded", checkedAt: w.now }];
}

function sampleEvent(n: number) {
  return (w: World) => { addActivity(w, null, `Sample event ${n}`); };
}

function fixture(name: string, steps: StreamFixtureStep[]): StreamFixture {
  return { name, steps };
}

export function streamFixtures(): StreamFixture[] {
  const fixtures: StreamFixture[] = [];

  // A card moving lanes, a lease ending, a duplicate message, a health change, a new entry and its resolution.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    const m1 = srv.change(workFinishes);
    const m2 = srv.change(healthDegraded);
    const m3 = srv.change(runOverdue);
    const m4 = srv.change(waitLonger);
    fixtures.push(fixture("stream-moves", [
      { step: "snapshot", snapshot: snap }, open(snap), msg(m1), msg(m1), msg(m2), msg(m3), msg(m4), state(srv),
    ]));
  }

  // A queued card with an open dependency is removed from its batch: card.drop, backlog up.
  {
    const srv = new ScriptedServer(edgesWorld());
    const snap = srv.snapshot();
    const m1 = srv.change((w) => {
      card(w, 102).batch!.state = "removed";
      addActivity(w, null, "#434 removed from Batch 7");
    });
    fixtures.push(fixture("stream-backlog", [{ step: "snapshot", snapshot: snap }, open(snap), msg(m1), state(srv)]));
  }

  // Ten activity items past 20.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    const steps: StreamFixtureStep[] = [{ step: "snapshot", snapshot: snap }, open(snap)];
    for (let i = 0; i < 10; i += 1) steps.push(msg(srv.change(sampleEvent(620 + i))));
    steps.push(state(srv));
    fixtures.push(fixture("stream-activity", steps));
  }

  // A gap forces a reload; later a beat ahead of the screen forces another.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    srv.change(workFinishes);
    const m2 = srv.change(healthDegraded);
    const snap2 = srv.snapshot();
    srv.change(sampleEvent(640));
    const snap3 = srv.snapshot();
    fixtures.push(fixture("stream-gap", [
      { step: "snapshot", snapshot: snap }, open(snap), msg(m2),
      { step: "snapshot", snapshot: snap2 }, open(snap2),
      msg({ type: "beat", boot: srv.world.boot, seq: srv.world.seq, serverTime: srv.world.now }),
      { step: "snapshot", snapshot: snap3 }, open(snap3), state(srv),
    ]));
  }

  // The server cannot continue the cursor: reload.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    srv.change(healthDegraded); // never delivered: the server cannot continue this cursor
    const snap2 = srv.snapshot();
    const m2 = srv.change(sampleEvent(641));
    fixtures.push(fixture("stream-reload", [
      { step: "snapshot", snapshot: snap }, open(snap), msg({ type: "reload", boot: snap.boot }),
      { step: "snapshot", snapshot: snap2 }, open(snap2), msg(m2), state(srv),
    ]));
  }

  // A new boot: a beat from another boot forces a reload; the fresh boot accepts after = 0.
  {
    const old = new ScriptedServer(normalWorld());
    const snap = old.snapshot();
    const fresh = new ScriptedServer(normalWorld(undefined, "sample-normal-2"));
    const snap2 = fresh.snapshot();
    const m1 = fresh.change(healthDegraded);
    fixtures.push(fixture("stream-new-boot", [
      { step: "snapshot", snapshot: snap }, open(snap),
      msg({ type: "beat", boot: "sample-normal-2", seq: 0, serverTime: snap2.serverTime }),
      { step: "snapshot", snapshot: snap2 }, open(snap2), msg(m1), state(fresh),
    ]));
  }

  // A new day drops yesterday's done cards and finished batches.
  {
    const nearMidnight = Date.UTC(2026, 2, 10, 23, 59, 30);
    const srv = new ScriptedServer(edgesWorld(nearMidnight, "sample-day-1"));
    const snap = srv.snapshot();
    const m1 = srv.change((w) => { w.dayStart += DAY; }, 60_000);
    fixtures.push(fixture("stream-day", [{ step: "snapshot", snapshot: snap }, open(snap), msg(m1), state(srv)]));
  }

  // The role changes while the stream is open: the server closes it; the reload brings the new role.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    const viewer = cloneWorld(srv.world);
    viewer.role = "viewer";
    viewer.roleRevision = 2;
    srv.world = viewer;
    const snap2 = srv.snapshot();
    fixtures.push(fixture("stream-role-closed", [
      { step: "snapshot", snapshot: snap }, open(snap), { step: "close", cause: "server" },
      { step: "snapshot", snapshot: snap2 }, open(snap2), state(srv),
    ]));
  }

  // The role changes during a disconnect: the reconnect gets reload, the new snapshot has the new role.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    const m1 = srv.change(healthDegraded);
    const viewer = cloneWorld(srv.world);
    viewer.role = "viewer";
    viewer.roleRevision = 2;
    srv.world = viewer;
    const snap2 = srv.snapshot();
    fixtures.push(fixture("stream-role-disconnect", [
      { step: "snapshot", snapshot: snap }, open(snap), msg(m1), { step: "close", cause: "network" },
      { step: "expect_open", boot: snap.boot, after: 1, access: snap.viewer.access },
      msg({ type: "reload", boot: snap.boot }),
      { step: "snapshot", snapshot: snap2 }, open(snap2), state(srv),
    ]));
  }

  // Signed out: the server closes the stream and refuses the snapshot.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    fixtures.push(fixture("stream-sign-out", [
      { step: "snapshot", snapshot: snap }, open(snap), { step: "close", cause: "server" },
      { step: "refuse", status: 401 }, { step: "expect_sign_in" },
    ]));
  }

  // Signed out during a disconnect: the stream request is refused.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    fixtures.push(fixture("stream-sign-out-reconnect", [
      { step: "snapshot", snapshot: snap }, open(snap), { step: "close", cause: "network" }, open(snap),
      { step: "refuse", status: 401 }, { step: "expect_sign_in" },
    ]));
  }

  // A disconnect during replay, then a reconnect from the last applied seq.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    const m1 = srv.change(workFinishes);
    const m2 = srv.change(healthDegraded);
    const m3 = srv.change(runOverdue);
    fixtures.push(fixture("stream-replay-disconnect", [
      { step: "snapshot", snapshot: snap }, open(snap), msg(m1), msg(m2), { step: "close", cause: "network" },
      { step: "expect_open", boot: snap.boot, after: 2, access: snap.viewer.access }, msg(m3), state(srv),
    ]));
  }

  // 45 s of silence: the screen reopens the stream from the current seq.
  {
    const srv = new ScriptedServer(normalWorld());
    const snap = srv.snapshot();
    const m1 = srv.change(healthDegraded);
    fixtures.push(fixture("stream-silence", [
      { step: "snapshot", snapshot: snap }, open(snap), msg(m1), { step: "silence", ms: 45_000 },
      { step: "expect_open", boot: snap.boot, after: 1, access: snap.viewer.access }, state(srv),
    ]));
  }

  return fixtures;
}
