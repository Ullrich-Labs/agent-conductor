import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Keep this file self-contained so the collector can send it over SSH on stdin.
const prefix = "orchestration_v2_projection_";
const sourceColumns = {
  [prefix + "provider_turns"]: ["provider_turn_id", "thread_id", "run_attempt_id", "status", "payload_json"],
  [prefix + "run_attempts"]: ["attempt_id", "run_id"],
  [prefix + "runs"]: ["run_id", "payload_json"],
  [prefix + "threads"]: ["thread_id", "project_id", "title", "payload_json"],
  projection_projects: ["project_id", "title"],
  workflow_steps: ["thread_id", "name"],
};

function jsonScalar(column, path, type = "text") {
  return `CASE WHEN json_type(${column}, '$.${path}') = '${type}'
    THEN json_extract(${column}, '$.${path}') END`;
}

const turn = (path) => jsonScalar("turn.payload_json", path);
const token = (field) => jsonScalar("turn.payload_json", "turnTokenUsage." + field, "integer");
const thread = (path) => jsonScalar("thread.payload_json", path);
const effort = (field) => jsonScalar("run.payload_json", "modelSelection.options." + field);

function roleFrom(label) {
  if (/(?:^|[^a-z0-9])review(?:er)?(?:[^a-z0-9]|$)/i.test(label)) return "review";
  if (/(?:^|[^a-z0-9])(?:build(?:er)?|implement(?:ation)?|fix(?:es)?)(?:[^a-z0-9]|$)/i.test(label)) return "build";
  return null;
}

function guessRole(stepNames, title) {
  const roles = new Set((stepNames ?? "").split("\n").map(roleFrom).filter(Boolean));
  if (roles.size > 1) return "other";
  return roles.values().next().value ?? (title === null ? null : roleFrom(title) ?? "other");
}

function readTurns(db) {
  // Check the schema and read the rows from the same snapshot.
  db.exec("BEGIN");
  for (const [table, columns] of Object.entries(sourceColumns)) {
    const available = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
    if (!columns.every((column) => available.has(column))) return null;
  }

  return db.prepare(`
    SELECT turn.provider_turn_id AS turn_id, turn.thread_id,
           thread.project_id, project.title AS project_title, thread.title AS thread_title,
           ${thread("lineage.parentThreadId")} AS parent_thread_id,
           ${thread("lineage.rootThreadId")} AS root_thread_id,
           CASE
             WHEN ${thread("lineage.relationshipToParent")} = 'subagent'
               OR ${thread("delegatedFrom.threadId")} IS NOT NULL
               OR ${thread("launchedFrom.threadId")} IS NOT NULL THEN 1
             WHEN ${thread("lineage.relationshipToParent")} = 'fork'
               OR json_type(thread.payload_json, '$.lineage.relationshipToParent') = 'null' THEN 0
           END AS agent_started,
           coalesce(steps.names, ${thread("workflowRun.step")}) AS step_names,
           ${turn("model")} AS model,
           coalesce(${effort("reasoningEffort")}, ${effort("effort")}, ${effort("thought_level")}) AS thinking_level,
           ${turn("startedAt")} AS started_at, ${turn("completedAt")} AS completed_at,
           turn.status, ${turn("turnTokenUsage.usageStatus")} AS usage_status,
           ${token("inputTokens")} AS input_tokens,
           ${token("cachedInputTokens")} AS cached_input_tokens,
           ${token("outputTokens")} AS output_tokens
    FROM ${prefix}provider_turns AS turn
    LEFT JOIN ${prefix}run_attempts AS attempt ON attempt.attempt_id = turn.run_attempt_id
    LEFT JOIN ${prefix}runs AS run ON run.run_id = attempt.run_id
    LEFT JOIN ${prefix}threads AS thread ON thread.thread_id = turn.thread_id
    LEFT JOIN projection_projects AS project ON project.project_id = thread.project_id
    LEFT JOIN (
      SELECT thread_id, group_concat(name, char(10)) AS names
      FROM workflow_steps WHERE thread_id IS NOT NULL GROUP BY thread_id
    ) AS steps ON steps.thread_id = turn.thread_id
  `).all().map(({ step_names, ...row }) => ({ ...row, role: guessRole(step_names, row.thread_title) }));
}

function main() {
  const path = process.argv[2] ?? join(homedir(), ".t3", "userdata", "statev2.sqlite");
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch {
    console.error("Cannot open the T3 Code database read-only. Check its path and permissions.");
    return 44;
  }

  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const rows = readTurns(db);
    if (rows === null) {
      console.error("Incompatible T3 Code database schema. A required table or column is missing.");
      return 42;
    }
    console.log(JSON.stringify(rows));
    return 0;
  } catch {
    console.error("Cannot read the T3 Code database.");
    return 43;
  } finally {
    db.close();
  }
}

process.exitCode = main();
