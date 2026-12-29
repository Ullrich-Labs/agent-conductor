import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readStore } from "../scripts/ops/agent-usage/store.mjs";

const cli = fileURLToPath(new URL("../scripts/ops/agent-usage/collect.mjs", import.meta.url));
const reader = fileURLToPath(new URL("../scripts/ops/agent-usage/reader.mjs", import.meta.url));
const prefix = "orchestration_v2_projection_";
const omitted = "synthetic contents to exclude";

function setup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-usage-")));
  const sourcePath = join(dir, "fixture's state.sqlite");
  const outputPath = join(dir, "usage.sqlite");
  const configPath = join(dir, "config.json");
  const source = new DatabaseSync(sourcePath);
  let output;
  t.after(() => {
    output?.close();
    source.close();
    rmSync(dir, { recursive: true, force: true });
  });
  source.exec(`
    CREATE TABLE ${prefix}provider_turns (
      provider_turn_id TEXT PRIMARY KEY, thread_id TEXT, run_attempt_id TEXT, status TEXT, payload_json TEXT
    );
    CREATE TABLE ${prefix}run_attempts (attempt_id TEXT PRIMARY KEY, run_id TEXT);
    CREATE TABLE ${prefix}runs (run_id TEXT PRIMARY KEY, payload_json TEXT);
    CREATE TABLE ${prefix}threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, payload_json TEXT);
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT);
    CREATE TABLE workflow_runs (
      run_id TEXT PRIMARY KEY, workflow TEXT, input_json TEXT, status TEXT,
      started_at TEXT, ended_at TEXT, parent_run_id TEXT
    );
    CREATE TABLE workflow_steps (
      run_id TEXT, name TEXT, thread_id TEXT, said TEXT, attempts INTEGER, result_json TEXT,
      PRIMARY KEY (run_id, name)
    );
  `);
  const local = { name: "local-fixture", dbPath: sourcePath };
  return {
    dir, source, sourcePath, outputPath, local,
    run(servers = [local], changes = {}) {
      writeFileSync(configPath, JSON.stringify({ outputPath, servers, ...changes }));
      return spawnSync(process.execPath, [cli], {
        env: { AGENT_USAGE_CONFIG: configPath, PATH: dir, NODE_NO_WARNINGS: "1" },
        encoding: "utf8",
        timeout: 10_000,
      });
    },
    output() {
      return output ??= new DatabaseSync(outputPath, { readOnly: true });
    },
  };
}

function turn(db, id, thread, attempt, state, payload) {
  db.prepare(`INSERT INTO ${prefix}provider_turns VALUES (?, ?, ?, ?, ?)`)
    .run(id, thread, attempt, state, JSON.stringify(payload));
}

function workflowRun(db, id, input, { workflow = "ticket", parent = null } = {}) {
  db.prepare(`INSERT INTO workflow_runs VALUES (?, ?, ?, 'running', '2026-01-01T12:00:00Z', NULL, ?)`)
    .run(id, workflow, JSON.stringify(input), parent);
}

function workflowStep(db, run, name, { thread = null, attempts = 1, result = null } = {}) {
  db.prepare("INSERT INTO workflow_steps VALUES (?, ?, ?, ?, ?, ?)")
    .run(run, name, thread, omitted, attempts, JSON.stringify(result));
}

test("collects only usage facts, keeps unknowns and upserts without dropping history", (t) => {
  const { source, sourcePath, run, output } = setup(t);
  source.prepare("INSERT INTO projection_projects VALUES ('project', 'Example project', ?)").run(omitted);
  const addThread = source.prepare(`INSERT INTO ${prefix}threads VALUES (?, 'project', ?, ?)`);
  addThread.run("review-thread", "Build checkout", JSON.stringify({
    lineage: { parentThreadId: "parent", rootThreadId: "root", relationshipToParent: "subagent" },
    messages: [omitted],
  }));
  addThread.run("build-thread", "Example change", JSON.stringify({
    lineage: { parentThreadId: null, rootThreadId: "build-thread", relationshipToParent: null },
    launchedFrom: { threadId: "launcher" },
    workflowRun: { step: "implement" },
  }));
  addThread.run("helper-thread", "Build #7 Review page", "{}");
  addThread.run("other-thread", "Side chat", JSON.stringify({
    lineage: { parentThreadId: "parent", rootThreadId: "root", relationshipToParent: "fork" },
  }));
  const addStep = source.prepare("INSERT INTO workflow_steps (run_id, name, thread_id, said) VALUES (?, ?, 'review-thread', ?)");
  addStep.run("flow-one", "code_review", omitted);
  addStep.run("flow-two", "review", omitted);
  for (const [index, [field, value]] of [
    ["reasoningEffort", "high"], ["effort", "medium"], ["thought_level", "low"],
  ].entries()) {
    source.prepare(`INSERT INTO ${prefix}run_attempts VALUES (?, ?)`).run(`attempt-${index}`, `run-${index}`);
    source.prepare(`INSERT INTO ${prefix}runs VALUES (?, ?)`).run(`run-${index}`, JSON.stringify({
      modelSelection: { model: "selected-model", options: [{ id: "fastMode", value: false }, { id: field, value }] }, prompt: omitted,
    }));
  }
  turn(source, "turn-one", "review-thread", "attempt-0", "completed", {
    model: "example-model", startedAt: "2026-01-01T12:00:00Z", completedAt: "2026-01-01T12:01:00Z",
    turnTokenUsage: { usageStatus: "complete", inputTokens: 120, cachedInputTokens: 40, outputTokens: 20 },
    output: omitted,
  });
  turn(source, "turn-two", "build-thread", "attempt-1", "running", {
    turnTokenUsage: { usageStatus: "partial", outputTokens: 0 },
  });
  turn(source, "turn-three", "other-thread", "attempt-2", "failed", {
    model: { content: omitted }, turnTokenUsage: { usageStatus: "unavailable" },
  });
  turn(source, "turn-four", "missing-thread", null, "cancelled", {});
  turn(source, "turn-helper", "helper-thread", null, "completed", {});

  const read = spawnSync(process.execPath, [reader, sourcePath], { encoding: "utf8" });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).turns.length, 5);
  assert.ok(!read.stdout.includes(omitted));
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const db = output();
  const rows = () => db.prepare("SELECT * FROM agent_usage ORDER BY turn_id").all().map((row) => ({ ...row }));
  const byId = Object.fromEntries(rows().map((row) => [row.turn_id, row]));
  assert.deepEqual(byId["turn-one"], {
    server: "local-fixture", turn_id: "turn-one", project_id: "project", project_title: "Example project",
    thread_id: "review-thread", thread_title: "Build checkout", parent_thread_id: "parent", root_thread_id: "root",
    agent_started: 1, role: "review", model: "example-model", thinking_level: "high",
    started_at: "2026-01-01T12:00:00Z", completed_at: "2026-01-01T12:01:00Z", status: "completed",
    usage_status: "complete", input_tokens: 120, cached_input_tokens: 40, output_tokens: 20,
  });
  const partial = byId["turn-two"];
  assert.deepEqual(
    [partial.role, partial.agent_started, partial.thinking_level, partial.usage_status,
      partial.input_tokens, partial.cached_input_tokens, partial.output_tokens, partial.completed_at],
    ["build", 1, "medium", "partial", null, null, 0, null],
  );
  const unavailable = byId["turn-three"];
  assert.deepEqual(
    [unavailable.role, unavailable.agent_started, unavailable.model, unavailable.thinking_level,
      unavailable.usage_status, unavailable.input_tokens, unavailable.cached_input_tokens, unavailable.output_tokens],
    ["other", 0, "selected-model", "low", "unavailable", null, null, null],
  );
  assert.equal(byId["turn-helper"].role, "build");
  const missing = byId["turn-four"];
  assert.deepEqual(
    [missing.project_id, missing.thread_id, missing.parent_thread_id, missing.root_thread_id, missing.role,
      missing.agent_started, missing.thinking_level, missing.usage_status],
    [null, "missing-thread", null, null, null, null, null, null],
  );
  assert.ok(!JSON.stringify(rows()).includes(omitted));

  source.exec(`
    UPDATE ${prefix}provider_turns SET status = 'completed' WHERE provider_turn_id = 'turn-two';
    DELETE FROM ${prefix}provider_turns WHERE provider_turn_id = 'turn-one';
  `);
  turn(source, "turn-five", "build-thread", null, "running", {});
  const rerun = run();
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(rows().map(({ turn_id, status }) => [turn_id, status]), [
    ["turn-five", "running"], ["turn-four", "cancelled"], ["turn-helper", "completed"], ["turn-one", "completed"],
    ["turn-three", "failed"], ["turn-two", "completed"],
  ]);
  assert.equal(source.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = 'agent_usage'").get().count, 0);
});

test("reclassifies previously collected workflow threads on the next collection", (t) => {
  const { source, outputPath, run, output } = setup(t);
  const addThread = source.prepare(`INSERT INTO ${prefix}threads VALUES (?, NULL, 'Example thread', ?)`);
  for (const [id, payload] of [
    ["workflow-root", { lineage: { relationshipToParent: null }, workflowRun: { step: "build" } }],
    ["workflow-no-lineage", { workflowRun: { step: "review" } }],
    ["main-root", { lineage: { relationshipToParent: null }, workflowRun: null }],
    ["launched-root", { lineage: { relationshipToParent: null }, launchedFrom: { threadId: "launcher" } }],
  ]) {
    addThread.run(id, JSON.stringify(payload));
    turn(source, id, id, null, "completed", {});
  }
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const rows = () => output().prepare("SELECT thread_id, agent_started, role FROM agent_usage ORDER BY thread_id").all()
    .map(({ thread_id, agent_started, role }) => [thread_id, agent_started, role]);
  const corrected = [
    ["launched-root", 1, "other"], ["main-root", 0, "other"],
    ["workflow-no-lineage", 1, "review"], ["workflow-root", 1, "build"],
  ];
  assert.deepEqual(rows(), corrected);

  const writer = new DatabaseSync(outputPath);
  try {
    writer.exec(`
      UPDATE agent_usage SET agent_started = 0 WHERE thread_id = 'workflow-root';
      UPDATE agent_usage SET agent_started = NULL WHERE thread_id = 'workflow-no-lineage';
    `);
  } finally {
    writer.close();
  }
  const next = run();
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(rows(), corrected);
});

test("refreshes the store after a weekly report has been saved", (t) => {
  const { outputPath, run, output } = setup(t);
  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  const writer = new DatabaseSync(outputPath);
  try {
    writer.exec(`CREATE TABLE weekly_reports (week_start TEXT PRIMARY KEY, report_json TEXT NOT NULL);
      INSERT INTO weekly_reports VALUES ('2026-02-02', '{}');`);
  } finally {
    writer.close();
  }
  const refreshed = run();
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.equal(output().prepare("SELECT week_start FROM weekly_reports").get().week_start, "2026-02-02");
});

test("records ticket outcomes and joins reused build threads once per server and run", (t) => {
  const { source, local, run, output } = setup(t);
  const another = { ...local, name: "another-fixture" };
  workflowRun(source, "batch", { number: 99, title: omitted }, { workflow: "batch" });
  workflowRun(source, "ticket-one", {
    number: 41, title: "Example ticket", type: "bug", size: "small", risky: true, plan: omitted,
  }, { parent: "batch" });
  workflowRun(source, "ticket-old", { number: 42, title: "Earlier ticket", risky: false });
  workflowStep(source, "ticket-one", "build", { thread: "build-thread", attempts: 2 });
  workflowStep(source, "ticket-one", "review", { thread: "review-thread" });
  workflowStep(source, "ticket-one", "review-fixes", { thread: "build-thread" });
  workflowStep(source, "ticket-one", "repair-1", { thread: "build-thread", attempts: 3 });
  workflowStep(source, "ticket-one", "repair-2", { thread: "build-thread" });
  workflowStep(source, "ticket-one", "stuck-2");
  workflowStep(source, "ticket-one", "stuck-3");
  workflowStep(source, "ticket-one", "checks-2");
  workflowStep(source, "ticket-one", "publish-2", { result: "https://github.com/example/tasks/pull/4" });
  const latest = "https://github.com/example/tasks/pull/5";
  workflowStep(source, "ticket-one", "publish-10", { result: latest });
  workflowStep(source, "ticket-one", "publish-11");
  workflowStep(source, "batch", "repair-1", { thread: "unused-thread" });
  turn(source, "build-turn", "build-thread", null, "completed", { turnTokenUsage: { inputTokens: 120 } });
  turn(source, "review-turn", "review-thread", null, "completed", { turnTokenUsage: { inputTokens: 30 } });

  const result = run([local, another]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(latest) && !result.stdout.includes("Example ticket"));
  const db = output();
  const tickets = db.prepare("SELECT * FROM ticket_outcomes WHERE server = ? ORDER BY run_id");
  const rows = () => tickets.all(local.name).map((row) => ({ ...row }));
  const old = {
    server: local.name, run_id: "ticket-old", number: 42, title: "Earlier ticket", type: null, size: null,
    risky: 0, setup: null, compared: null, status: "running", started_at: "2026-01-01T12:00:00Z", ended_at: null, parent_run_id: null,
    repair_count: 0, review_fix_count: 0, owner_question_count: 0, retried_step_count: 0,
    pull_request: null, repository: null, later_bug_count: null,
  };
  const current = {
    ...old, run_id: "ticket-one", number: 41, title: "Example ticket", type: "bug", size: "small", risky: 1,
    parent_run_id: "batch", repair_count: 2, review_fix_count: 1, owner_question_count: 2,
    retried_step_count: 2, pull_request: latest, repository: "example/tasks",
  };
  assert.deepEqual(rows(), [old, current]);
  assert.equal(tickets.all(another.name).length, 2);
  const linkedUsage = db.prepare(`
    SELECT link.server, sum(usage.input_tokens) AS tokens
    FROM ticket_threads AS link JOIN agent_usage AS usage USING (server, thread_id)
    WHERE link.run_id = 'ticket-one' GROUP BY link.server ORDER BY link.server
  `);
  const usage = () => linkedUsage.all().map(({ server, tokens }) => [server, tokens]);
  assert.deepEqual(usage(), [[another.name, 150], [local.name, 150]]);
  const threads = db.prepare("SELECT thread_id FROM ticket_threads WHERE server = ? ORDER BY thread_id");
  assert.deepEqual(threads.all(local.name).map(({ thread_id }) => thread_id), ["build-thread", "review-thread"]);
  assert.equal(db.prepare("SELECT role FROM agent_usage WHERE server = ? AND turn_id = 'build-turn'").get(local.name).role, "build");

  const end = "2026-01-01T13:00:00Z";
  source.prepare("UPDATE workflow_runs SET status = 'completed', ended_at = ? WHERE run_id = 'ticket-one'").run(end);
  source.exec("UPDATE workflow_steps SET attempts = 2 WHERE run_id = 'ticket-one' AND name = 'checks-2'");
  const rerun = run();
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(rows(), [old, { ...current, status: "completed", ended_at: end, retried_step_count: 3 }]);
  assert.deepEqual(usage(), [[another.name, 150], [local.name, 150]]);
});

test("reads and upgrades an old usage database while preserving earlier tickets", (t) => {
  const { source, outputPath, run } = setup(t);
  workflowRun(source, "old", { number: 11, title: "Earlier ticket", size: "small" });
  assert.equal(run().status, 0);
  const db = new DatabaseSync(outputPath);
  db.exec("ALTER TABLE ticket_outcomes DROP COLUMN setup; ALTER TABLE ticket_outcomes DROP COLUMN compared");
  db.close();
  source.exec("DELETE FROM workflow_runs WHERE run_id = 'old'");
  const old = { ...readStore(outputPath).tickets[0] };
  assert.equal(old.setup, null);
  assert.equal(old.compared, null);
  const setupValue = { model: "Example", effort: "medium", roster: ["Example · high", "Example · medium"] };
  workflowRun(source, "compared", {
    number: 12, repository: "Example/Tasks", title: "Assigned ticket", size: "large", risky: false, setup: setupValue, compared: true,
  });
  workflowRun(source, "excluded", {
    number: 13, repository: "Example/Tasks", title: "Risky ticket", size: "medium", risky: true, setup: setupValue, compared: false,
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(run().status, 0);
  const tickets = new Map(readStore(outputPath).tickets.map((row) => [row.run_id, { ...row }]));
  assert.deepEqual(tickets.get("old"), old);
  assert.deepEqual(JSON.parse(tickets.get("compared").setup), setupValue);
  assert.equal(tickets.get("compared").compared, 1);
  assert.equal(tickets.get("compared").repository, "example/tasks");
  assert.equal(tickets.get("compared").size, "large");
  assert.equal(tickets.get("excluded").compared, 0);
});

test("refreshes later bugs by repository and keeps earlier counts on GitHub failure", (t) => {
  const { dir, source, local, run, output } = setup(t);
  for (const [id, repo] of [["first", "tasks"], ["other", "other"], ["unpublished", null]]) {
    workflowRun(source, id, { number: 41, title: "Example ticket" });
    if (repo) workflowStep(source, id, "publish-1", { result: `https://github.com/example/${repo}/pull/4` });
  }
  workflowRun(source, "no-bugs", { number: 42, title: "Another ticket" });
  workflowStep(source, "no-bugs", "publish-1", { result: "https://github.com/example/tasks/pull/6" });
  writeFileSync(join(dir, "gh"), `#!/bin/sh
set -eu
[ "$GH_PROMPT_DISABLED" = 1 ] || exit 99
[ "$*" = "issue list --repo $4 --label bug --state all --json number,body --limit 10000" ] || exit 99
case "$4" in
  github.com/example/tasks) repo=tasks ;;
  github.com/example/other) repo=other ;;
  *) exit 99 ;;
esac
base=$(/usr/bin/dirname "$0")
printf '%s\\n' "$repo" >> "$base/calls"
reply="$base/$repo.json"
if [ ! -f "$reply" ]; then
  printf '%s' '[]'
  printf '%s' '${omitted}' >&2
  exit 1
fi
exec /bin/cat "$reply"
`, { mode: 0o700 });
  const repositories = ["Example/Tasks", "example/other", "example/tasks"];
  const save = (repo, issues) => writeFileSync(join(dir, `${repo}.json`), JSON.stringify(issues));
  save("tasks", [
    { number: 80, body: "Details\r\nCaused by #41\r\nCaused by #41\r\n" },
    { number: 81, body: "Caused by #41\nMaybe Caused by #42\nCaused by #42 and more" },
    { number: 82, body: null },
  ]);
  save("other", [{ number: 80, body: "Caused by #41" }]);
  const first = run([local], { repositories });
  assert.equal(first.status, 0, first.stderr);
  const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n").sort();
  assert.deepEqual(calls, ["other", "tasks"]);
  const counts = () => output().prepare("SELECT run_id, later_bug_count FROM ticket_outcomes ORDER BY run_id")
    .all().map(({ run_id, later_bug_count }) => [run_id, later_bug_count]);
  assert.deepEqual(counts(), [["first", 2], ["no-bugs", 0], ["other", 1], ["unpublished", null]]);

  // The later lookup also updates a retained outcome whose source run was removed.
  source.exec("DELETE FROM workflow_runs WHERE run_id = 'other'");
  rmSync(join(dir, "tasks.json"));
  save("other", []);
  const refused = run([local], { repositories });
  assert.equal(refused.status, 0, refused.stderr);
  assert.match(refused.stderr, /example\/tasks: warning: cannot refresh GitHub bug counts. Keeping previous counts/);
  assert.ok(!refused.stderr.includes(omitted));
  assert.deepEqual(counts(), [["first", 2], ["no-bugs", 0], ["other", 0], ["unpublished", null]]);

  save("tasks", [{ number: 80, body: "Caused by #41" }, { number: 81 }]);
  const malformed = run([local], { repositories });
  assert.equal(malformed.status, 0, malformed.stderr);
  assert.match(malformed.stderr, /example\/tasks: warning/);
  assert.deepEqual(counts(), [["first", 2], ["no-bugs", 0], ["other", 0], ["unpublished", null]]);

  save("tasks", [{ number: 81, body: "Caused by #41" }]);
  const recovered = run([local], { repositories: ["example/tasks"] });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(counts(), [["first", 1], ["no-bugs", 0], ["other", 0], ["unpublished", 1]]);
});

test("handles SSH and schema failures independently and preserves the last good snapshot", (t) => {
  const { dir, source, sourcePath, local, run, output } = setup(t);
  const nodePath = join(dir, "example's Node");
  symlinkSync(process.execPath, nodePath);
  writeFileSync(join(dir, "ssh"), `#!/bin/sh
set -eu
batch=false
for option do
  [ "$option" != BatchMode=yes ] || batch=true
  [ "$option" != -- ] || break
  shift
done
[ "$batch" = true ] && [ "$#" = 3 ] && [ "$1" = -- ] || exit 99
case "$2" in
  refused) printf '%s' '${omitted}' >&2; exit 255 ;;
  interrupted) printf '[{"turn_id":'; exit 0 ;;
  dropped) /bin/sh -c "$3"; exit 255 ;;
  *) exec /bin/sh -c "$3" ;;
esac
`, { mode: 0o700 });
  const remote = { ...local, name: "remote-fixture", ssh: "reachable", node: nodePath };
  turn(source, "turn-one", "thread", null, "running", {});
  const initial = run([local, remote]);
  assert.equal(initial.status, 0, initial.stderr);
  const db = output();
  const readStatus = db.prepare("SELECT * FROM collection_status WHERE server = ?");
  const previousSuccess = readStatus.get(remote.name).last_success_at;
  assert.ok(previousSuccess);

  const changedPath = join(dir, "changed.sqlite");
  const changed = new DatabaseSync(changedPath);
  changed.exec(`CREATE TABLE ${prefix}provider_turns (provider_turn_id TEXT)`);
  changed.close();
  const changedWorkflow = setup(t);
  changedWorkflow.source.exec("ALTER TABLE workflow_steps DROP COLUMN result_json");
  source.exec(`UPDATE ${prefix}provider_turns SET status = 'completed'`);
  const result = run([
    { ...remote, ssh: "dropped" },
    { ...remote, name: "bad-schema", dbPath: changedPath },
    { name: "bad-workflow-schema", dbPath: changedWorkflow.sourcePath },
    { ...remote, name: "refused", ssh: "refused" },
    { ...remote, name: "interrupted", ssh: "interrupted" },
    { ...remote, name: "no-node", node: undefined },
    { name: "missing-db", dbPath: join(dir, "absent.sqlite") },
    local,
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /bad-schema: Incompatible T3 Code database schema/);
  assert.match(result.stderr, /bad-workflow-schema: Incompatible T3 Code database schema/);
  assert.match(result.stderr, /refused: SSH connection failed/);
  assert.match(result.stderr, /interrupted: Reader returned invalid or incomplete JSON/);
  assert.match(result.stderr, /no-node: Cannot run Node/);
  assert.match(result.stderr, /missing-db: Cannot open the T3 Code database read-only/);
  assert.ok(!result.stderr.includes(omitted));
  const row = db.prepare("SELECT status FROM agent_usage WHERE server = ? AND turn_id = 'turn-one'");
  assert.equal(row.get(local.name).status, "completed");
  assert.equal(row.get(remote.name).status, "running");
  assert.equal(readStatus.get(remote.name).last_success_at, previousSuccess);
  assert.match(readStatus.get(remote.name).last_error, /SSH connection failed/);
  assert.equal(readStatus.get("bad-schema").last_success_at, null);

  assert.equal(run([remote]).status, 0);
  assert.equal(row.get(remote.name).status, "completed");
  assert.equal(readStatus.get(remote.name).last_error, null);

  const sameFile = run([local], { outputPath: sourcePath });
  assert.equal(sameFile.status, 2);
  assert.equal(source.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = 'agent_usage'").get().count, 0);
});

test("rolls back the whole server batch when writing one turn fails", (t) => {
  const { source, outputPath, run, output } = setup(t);
  turn(source, "turn-one", "thread", null, "running", {});
  assert.equal(run().status, 0);
  const db = output();
  const previousSuccess = db.prepare("SELECT last_success_at FROM collection_status").get().last_success_at;
  const writer = new DatabaseSync(outputPath);
  writer.exec(`
    CREATE TRIGGER refuse_insert BEFORE INSERT ON agent_usage
    WHEN NEW.turn_id = 'turn-two'
    BEGIN
      SELECT RAISE(ABORT, 'fixture write failure');
    END;
  `);
  writer.close();
  source.exec(`UPDATE ${prefix}provider_turns SET status = 'completed'`);
  turn(source, "turn-two", "thread", null, "running", {});

  const result = run();
  assert.equal(result.status, 1, result.stderr);
  const rows = db.prepare("SELECT turn_id, status FROM agent_usage").all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [{ turn_id: "turn-one", status: "running" }]);
  const status = db.prepare("SELECT last_success_at, last_error FROM collection_status").get();
  assert.equal(status.last_success_at, previousSuccess);
  assert.match(status.last_error, /Cannot save the server's rows/);
});

test("uses the default config and database paths under the local account's home", (t) => {
  const { dir, source, sourcePath, outputPath } = setup(t);
  turn(source, "turn-one", "thread", null, "running", {});
  const configDir = join(dir, ".config", "agent-usage");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ outputPath, servers: [{ name: "default" }] }));
  const dataDir = join(dir, ".t3", "userdata");
  mkdirSync(dataDir, { recursive: true });
  symlinkSync(sourcePath, join(dataDir, "statev2.sqlite"));
  const result = spawnSync(process.execPath, [cli], {
    env: { HOME: dir, NODE_NO_WARNINGS: "1" }, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /default: collected 1 turns/);
});
