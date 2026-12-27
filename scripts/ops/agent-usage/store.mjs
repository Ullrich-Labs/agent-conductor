import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export function storeConfig() {
  let configPath;
  let config;
  try {
    configPath = realpathSync(process.env.AGENT_USAGE_CONFIG ?? join(homedir(), ".config", "agent-usage", "config.json"));
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new Error("Cannot read the private JSON configuration. Check AGENT_USAGE_CONFIG.");
  }
  const { outputPath, servers } = config ?? {};
  if (typeof outputPath !== "string" || !isAbsolute(outputPath) || outputPath.includes("\0")) {
    throw new Error("Configuration needs an absolute outputPath for the usage database.");
  }

  let store;
  let report;
  try {
    const directory = realpathSync(dirname(outputPath));
    const checkout = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
    const location = relative(checkout, directory);
    if (location !== ".." && !location.startsWith(".." + sep) && !isAbsolute(location)) throw new Error();
    store = join(directory, basename(outputPath));
    report = store + ".html";
    if ([store, report].includes(configPath) || [store, report].some((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())) {
      throw new Error();
    }
  } catch {
    throw new Error("Use a separate usage database in an existing private directory outside the checkout, with direct paths for the database and report.");
  }

  const serverNames = Array.isArray(servers)
    ? servers.map((server) => server?.name).filter((name) => typeof name === "string" && name.trim())
    : [];
  return { store, report, serverNames };
}

export function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name));
}

export function requireUsageStore(tables, allowEmpty = true) {
  if ((!allowEmpty || tables.size) && !tables.has("agent_usage")) throw new Error("Wrong database");
}

export function readStore(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return { storeMissing: true };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN");
    const tables = tableNames(db);
    requireUsageStore(tables);
    const rows = (table, columns) => tables.has(table) ? db.prepare(`SELECT ${columns} FROM ${table}`).all() : [];
    const ticketColumns = new Set(db.prepare("PRAGMA table_info(ticket_outcomes)").all().map(({ name }) => name));
    const comparisonFields = ["size", "risky", "setup", "compared"]
      .map((name) => ticketColumns.has(name) ? name : `NULL AS ${name}`).join(", ");
    return {
      turns: rows("agent_usage", `server, project_title, thread_id, thread_title, agent_started, role, model,
        thinking_level, started_at, completed_at, status, usage_status, input_tokens, output_tokens`),
      collections: rows("collection_status", "server, last_attempt_at, last_success_at, last_error"),
      tickets: rows("ticket_outcomes", `server, run_id, number, title, status, started_at, ended_at, repository,
        repair_count, owner_question_count, retried_step_count, later_bug_count, ${comparisonFields}`),
      ticketThreads: rows("ticket_threads", "server, run_id, thread_id"),
      reports: rows("weekly_reports", "week_start, report_json"),
    };
  } finally {
    db.close();
  }
}
