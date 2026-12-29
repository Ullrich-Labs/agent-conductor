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
  workflow_runs: ["workflow", "run_id", "input_json", "status", "started_at", "ended_at", "parent_run_id"],
  workflow_steps: ["run_id", "thread_id", "name", "attempts", "result_json"],
};

function jsonScalar(column, path, type = "text") {
  return `CASE WHEN json_type(${column}, '$.${path}') = '${type}'
    THEN json_extract(${column}, '$.${path}') END`;
}

const turn = (path) => jsonScalar("turn.payload_json", path);
const token = (field) => jsonScalar("turn.payload_json", "turnTokenUsage." + field, "integer");
const thread = (path) => jsonScalar("thread.payload_json", path);

function roleFrom(label) {
  if (/(?:^|[^a-z0-9])review(?:er)?(?:[^a-z0-9]|$)/i.test(label)) return "review";
  if (/(?:^|[^a-z0-9])(?:build(?:er)?|implement(?:ation)?|fix(?:es)?)(?:[^a-z0-9]|$)/i.test(label)) return "build";
  return null;
}

function guessRole(stepNames, title) {
  const roles = new Set((stepNames ?? "").split("\n").map((name) =>
    name === "review-fixes" || /^repair-\d+$/.test(name) ? "build" : roleFrom(name)).filter(Boolean));
  if (roles.size > 1) return "other";
  // A ticket agent on a helper server has no workflow step there, but its title starts with its job.
  const [, job] = /^(Build|Review) #\d/.exec(title ?? "") ?? [];
  if (!roles.size && job) return job.toLowerCase();
  return roles.values().next().value ?? (title === null ? null : roleFrom(title) ?? "other");
}

function readTurns(db) {
  return db.prepare(`
    SELECT turn.provider_turn_id AS turn_id, turn.thread_id,
           thread.project_id, project.title AS project_title, thread.title AS thread_title,
           ${thread("lineage.parentThreadId")} AS parent_thread_id,
           ${thread("lineage.rootThreadId")} AS root_thread_id,
           CASE
             WHEN ${thread("lineage.relationshipToParent")} = 'subagent'
               OR ${thread("delegatedFrom.threadId")} IS NOT NULL
               OR ${thread("launchedFrom.threadId")} IS NOT NULL
               OR json_type(thread.payload_json, '$.workflowRun') = 'object' THEN 1
             WHEN ${thread("lineage.relationshipToParent")} = 'fork'
               OR json_type(thread.payload_json, '$.lineage.relationshipToParent') = 'null' THEN 0
           END AS agent_started,
           coalesce(steps.names, ${thread("workflowRun.step")}) AS step_names,
           coalesce(${turn("model")}, ${jsonScalar("run.payload_json", "modelSelection.model")}) AS model,
           (SELECT json_extract(option.value, '$.value') FROM json_each(run.payload_json, '$.modelSelection.options') AS option
            WHERE json_extract(option.value, '$.id') IN ('reasoningEffort', 'effort', 'thought_level')
              AND json_type(option.value, '$.value') = 'text' LIMIT 1) AS thinking_level,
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

function readTickets(db) {
  const tickets = db.prepare(`
    SELECT run_id, ${jsonScalar("input_json", "number", "integer")} AS number,
           ${jsonScalar("input_json", "title")} AS title,
           ${jsonScalar("input_json", "type")} AS type,
           ${jsonScalar("input_json", "size")} AS size,
           ${jsonScalar("input_json", "repository")} AS input_repo,
           ${jsonScalar("input_json", "setup", "object")} AS setup,
           CASE json_type(input_json, '$.compared') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END AS compared,
           CASE json_type(input_json, '$.risky') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END AS risky,
           status, started_at, ended_at, parent_run_id
    FROM workflow_runs WHERE workflow = 'ticket'
  `).all();
  const steps = db.prepare(`
    SELECT name, attempts, thread_id,
           CASE WHEN name GLOB 'publish-[0-9]*' AND substr(name, 9) NOT GLOB '*[^0-9]*'
                     AND json_type(result_json) = 'text'
                THEN json_extract(result_json, '$') END AS publish_result
    FROM workflow_steps WHERE run_id = ?
    ORDER BY CAST(substr(name, 9) AS INTEGER) DESC
  `);

  return tickets.map(({ input_repo, ...ticket }) => {
    const runSteps = steps.all(ticket.run_id);
    const published = runSteps.map(({ publish_result }) => (
      /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/[1-9]\d*$/.exec(publish_result ?? "")
    )).find(Boolean);
    return {
      ...ticket,
      pull_request: published?.[0] ?? null,
      repository: (published?.[1] ?? (/^[\w.-]+\/[\w.-]+$/.test(input_repo ?? "") ? input_repo : null))?.toLowerCase() ?? null,
      repair_count: runSteps.filter(({ name }) => /^repair-\d+$/.test(name)).length,
      review_fix_count: runSteps.filter(({ name }) => name === "review-fixes").length,
      owner_question_count: runSteps.filter(({ name }) => /^stuck-\d+$/.test(name)).length,
      retried_step_count: runSteps.filter(({ attempts }) => attempts > 1).length,
      thread_ids: [...new Set(runSteps.map(({ thread_id }) => thread_id).filter(Boolean))],
    };
  });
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
    // Check the schema and read both sets of facts from the same snapshot.
    db.exec("PRAGMA busy_timeout = 5000; BEGIN");
    for (const [table, columns] of Object.entries(sourceColumns)) {
      const available = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
      if (!columns.every((column) => available.has(column))) {
        console.error("Incompatible T3 Code database schema. A required table or column is missing.");
        return 42;
      }
    }
    console.log(JSON.stringify({ turns: readTurns(db), tickets: readTickets(db) }));
    return 0;
  } catch {
    console.error("Cannot read the T3 Code database.");
    return 43;
  } finally {
    db.close();
  }
}

process.exitCode = main();
