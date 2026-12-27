import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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
    CREATE TABLE workflow_steps (run_id TEXT, name TEXT, thread_id TEXT, said TEXT, PRIMARY KEY (run_id, name));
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
  addThread.run("other-thread", "Side chat", JSON.stringify({
    lineage: { parentThreadId: "parent", rootThreadId: "root", relationshipToParent: "fork" },
  }));
  const addStep = source.prepare("INSERT INTO workflow_steps VALUES (?, ?, 'review-thread', ?)");
  addStep.run("flow-one", "code_review", omitted);
  addStep.run("flow-two", "review", omitted);
  for (const [index, [field, value]] of [
    ["reasoningEffort", "high"], ["effort", "medium"], ["thought_level", "low"],
  ].entries()) {
    source.prepare(`INSERT INTO ${prefix}run_attempts VALUES (?, ?)`).run(`attempt-${index}`, `run-${index}`);
    source.prepare(`INSERT INTO ${prefix}runs VALUES (?, ?)`).run(`run-${index}`, JSON.stringify({
      modelSelection: { options: { [field]: value } }, prompt: omitted,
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

  const read = spawnSync(process.execPath, [reader, sourcePath], { encoding: "utf8" });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).length, 4);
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
    ["other", 0, null, "low", "unavailable", null, null, null],
  );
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
    ["turn-five", "running"], ["turn-four", "cancelled"], ["turn-one", "completed"],
    ["turn-three", "failed"], ["turn-two", "completed"],
  ]);
  assert.equal(source.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name = 'agent_usage'").get().count, 0);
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
  source.exec(`UPDATE ${prefix}provider_turns SET status = 'completed'`);
  const result = run([
    { ...remote, ssh: "dropped" },
    { ...remote, name: "bad-schema", dbPath: changedPath },
    { ...remote, name: "refused", ssh: "refused" },
    { ...remote, name: "interrupted", ssh: "interrupted" },
    { ...remote, name: "no-node", node: undefined },
    { name: "missing-db", dbPath: join(dir, "absent.sqlite") },
    local,
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /bad-schema: Incompatible T3 Code database schema/);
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
