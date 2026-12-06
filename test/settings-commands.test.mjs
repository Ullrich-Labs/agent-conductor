// Review round 1 of the Settings screens: atomic command checks, malformed commands, posts settled only by
// their own change, the state kept while a test runs, disabled servers taking no work, key field autocomplete.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { guardHandler } from "../src/now/sample/guard.ts";
import { normalWorld, SETTINGS_LIVE_LOOP } from "../src/settings/sample/scenarios.ts";
import { settingsSample } from "../src/settings/sample/routes.ts";
import { commandIdOf, connectionState, runCommand, ScriptedSettingsServer } from "../src/settings/sample/world.ts";
import { PostTracker } from "../src/web/posts.ts";

/** Timers the test releases by hand, so two commands can be in flight at once. */
function manualTimers() {
  const waiting = [];
  const later = [];
  return {
    timers: { wait: () => new Promise((resolve) => waiting.push(resolve)), later: (ms, fn) => later.push(fn) },
    waiting,
    release: async () => { for (const resolve of waiting.splice(0)) resolve(); await new Promise((r) => setImmediate(r)); },
    runLater: () => { for (const fn of later.splice(0)) fn(); },
  };
}

const sample = (t) => settingsSample(() => 1_000_000, t.timers);
const snapshot = (settings, name = "normal") => JSON.parse(settings.snapshot(name));

test("two identical server additions in flight: one is added, the other gets the 409 (HIGH 1)", async () => {
  const t = manualTimers();
  const settings = sample(t);
  const body = { command: "server.add", name: "twin-1", slots: { worker: 1, reviewer: 0, gate: 0 } };
  const answers = [settings.command("normal", body), settings.command("normal", { ...body })];
  await new Promise((r) => setImmediate(r));
  assert.equal(t.waiting.length, 2, "both passed the early check");
  await t.release();
  const [a, b] = await Promise.all(answers);
  assert.deepEqual([a.status, b.status], [202, 409]);
  assert.deepEqual(JSON.parse(b.body), { error: "A server with that name exists.", field: "name" });
  assert.equal(snapshot(settings).servers.filter((x) => x.name === "twin-1").length, 1);
});

test("two identical project additions and two test starts in flight: only one of each passes (HIGH 1)", async () => {
  const t = manualTimers();
  const settings = sample(t);
  const rules = snapshot(settings).projects[0].rules;
  const add = { command: "project.add", repo: "example/twin", defaultBranch: "main", rules };
  const start = { command: "test", target: "server", id: 1 };
  const answers = [add, add, start, start].map((body) => settings.command("normal", body));
  await new Promise((r) => setImmediate(r));
  await t.release();
  assert.deepEqual((await Promise.all(answers)).map((x) => x.status), [202, 409, 202, 409]);
  assert.equal(snapshot(settings).projects.filter((p) => p.repo === "example/twin").length, 1);
  t.runLater();
  assert.notEqual(snapshot(settings).servers.find((x) => x.id === 1).test.state, "running", "the test finished once");
});

test("malformed commands are refused with 400, never thrown (HIGH 2)", async () => {
  const w = normalWorld();
  for (const body of [{ command: { toString: 1 } }, { command: { toString: 1, valueOf: 1 } }, { command: ["test"] }, { command: 7 },
    { command: "constructor" }, { command: "__proto__" }, { command: "toString" }, [], { command: "test", target: "server", id: 1, commandId: { a: 1 } },
    { command: "test", target: "server", id: 1, commandId: "x".repeat(65) }]) {
    assert.equal(runCommand(w, body).status, 400, JSON.stringify(body));
  }
  const settings = sample(manualTimers());
  assert.equal((await settings.command("normal", { command: { toString: 1 } })).status, 400);
});

test("a handler that throws, at once or later, answers 500 and does not end the process (HIGH 2)", async () => {
  const fakeRes = () => ({ headersSent: false, status: 0, body: "", writeHead(status) { this.status = status; }, end(body) { this.body = body; }, destroy() {} });
  const quiet = () => {};
  const syncRes = fakeRes();
  guardHandler(() => { throw new TypeError("boom"); }, quiet)({}, syncRes);
  assert.equal(syncRes.status, 500);
  const asyncRes = fakeRes();
  await guardHandler(async () => { throw new TypeError("boom"); }, quiet)({}, asyncRes);
  await new Promise((r) => setImmediate(r));
  assert.equal(asyncRes.status, 500);
});

test("the sample server answers malformed command bodies with 400 and keeps running (HIGH 2)", async (ctx) => {
  const serve = fileURLToPath(new URL("../src/now/sample/serve.ts", import.meta.url));
  const child = spawn(process.execPath, [serve], { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  ctx.after(() => child.kill());
  const port = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (d) => { out += d; const m = / port (\d+);/.exec(out); if (m) resolve(Number(m[1])); });
    child.on("exit", (code) => reject(new Error(`exited ${code}`)));
  });
  const post = (body, type = "application/json") => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", path: "/api/settings/command?scenario=empty", headers: { "content-type": type } },
      (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve({ status: res.statusCode, body: b })); });
    req.on("error", reject);
    req.end(body);
  });
  for (const body of ['{"command":{"toString":1}}', '{"command":"constructor"}', '[]', 'null', '{"command":"test","commandId":{}}']) {
    assert.equal((await post(body)).status, 400, body);
  }
  const valid = JSON.stringify({ command: "server.add", name: "cross-site", slots: { worker: 1, reviewer: 0, gate: 0 } });
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "text/plain;charset=UTF-8", ""]) {
    assert.equal((await post(valid, type)).status, 400, `content type "${type}" is not applied`);
  }
  const ok = await post(JSON.stringify({ command: "server.add", name: "still-up", slots: { worker: 1, reviewer: 0, gate: 0 } }));
  assert.equal(ok.status, 202, "the server still answers");
  assert.equal(child.exitCode, null);
});

test("a change carries the id of the command it carries out", async () => {
  const t = manualTimers();
  const settings = sample(t);
  const answer = settings.command("normal", { command: "server.set_enabled", id: 1, enabled: false, commandId: "page-1" });
  await new Promise((r) => setImmediate(r));
  await t.release();
  assert.equal((await answer).status, 202);
  const server = new ScriptedSettingsServer(normalWorld());
  const reply = runCommand(server.world, { command: "server.set_enabled", id: 1, enabled: false, commandId: "page-2" });
  assert.equal(server.change(reply.writes[0].write, "page-2").commandId, "page-2");
  assert.equal(server.change(SETTINGS_LIVE_LOOP[0]).commandId, undefined, "live changes carry none");
});

test("a post settles only on its own change; an unrelated update keeps the form and a later error (M 3)", () => {
  const posts = new PostTracker("p", () => {}, 60_000);
  const id = posts.begin("project.add");
  assert.deepEqual(posts.arrived(null), [], "a live change without a command id");
  assert.deepEqual(posts.arrived("someone-else-1"), [], "another page's change");
  assert.ok(posts.isPending("project.add"));
  posts.answered("project.add", id, { ok: false, text: "That repository is already a project.", field: "repo" });
  assert.deepEqual(posts.pending.get("project.add"), { state: "failed", text: "That repository is already a project.", field: "repo" });
  assert.deepEqual(posts.arrived(id), [], "a failed post is not settled later");

  const edit = posts.begin("server.edit:1");
  assert.deepEqual(posts.arrived("p-other"), []);
  assert.deepEqual(posts.arrived(edit), ["server.edit:1"], "its own change settles it");
  posts.answered("server.edit:1", edit, { ok: true });
  assert.equal(posts.pending.has("server.edit:1"), false, "an answer after the change changes nothing");
  posts.dropPending();
  assert.equal(posts.pending.get("project.add").state, "failed", "errors stay until the form closes");
  posts.clear("project.add");
});

test("starting a test keeps a connected connection connected until the result (M 4)", () => {
  const server = new ScriptedSettingsServer(normalWorld());
  const reply = runCommand(server.world, { command: "test", target: "connection", id: "github" });
  assert.equal(reply.status, 202);
  server.change(reply.writes[0].write);
  const github = () => server.snapshot().connections.find((c) => c.id === "github");
  assert.equal(github().test.state, "running");
  assert.equal(github().state, "connected", "the previous state is kept while testing");
  assert.equal(server.snapshot().checklist.find((c) => c.id === "github").done, true, "its checklist item stays done");
  assert.equal(connectionState(server.world.connections.find((c) => c.id === "github")), "connected");
  server.change(reply.writes[1].write);
  assert.equal(github().state, "connected");
  assert.equal(github().test.state, "passed");
});

test("a disabled server takes no new lease in the live loop (M 5)", () => {
  const w = normalWorld();
  const vm = w.servers.find((x) => x.name === "vm-1");
  vm.enabled = false;
  const before = vm.slots.worker.busy;
  SETTINGS_LIVE_LOOP[0](w);
  assert.equal(vm.slots.worker.busy, before);
});

test("command ids are random per submission, and the deadline starts with the post", async () => {
  const a = new PostTracker("p", () => {}, 60_000);
  const b = new PostTracker("p", () => {}, 60_000);
  const ids = new Set([a.begin("x"), a.begin("y"), b.begin("x"), b.begin("y")]);
  assert.equal(ids.size, 4, "no two submissions share an id, even with the same prefix");
  for (const id of ids) assert.match(id, /^p-[0-9a-f]{4,}$/);
  let timedOut = 0;
  const slow = new PostTracker("p", () => { timedOut += 1; }, 5);
  slow.begin("stalled");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(timedOut, 1, "a post that never answers still ends");
  assert.equal(slow.pending.get("stalled").state, "failed");
  a.dropPending();
  b.dropPending();
});

test("an explicit null commandId is malformed", () => {
  assert.equal(commandIdOf({ commandId: null }), undefined);
  assert.equal(commandIdOf({}), null);
  assert.equal(commandIdOf({ commandId: "page-1" }), "page-1");
});
