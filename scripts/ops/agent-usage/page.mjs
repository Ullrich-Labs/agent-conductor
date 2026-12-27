import { lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { renderPage } from "./render.mjs";

function readStore(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return { storeMissing: true };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name));
    if (tables.size && !tables.has("agent_usage")) throw new Error("Wrong database");
    const rows = (table, columns) => tables.has(table) ? db.prepare(`SELECT ${columns} FROM ${table}`).all() : [];
    return {
      turns: rows("agent_usage", `server, project_title, thread_id, thread_title, agent_started, role, model,
        thinking_level, started_at, completed_at, status, usage_status, input_tokens, output_tokens`),
      collections: rows("collection_status", "server, last_attempt_at, last_success_at, last_error"),
      tickets: rows("ticket_outcomes", `server, run_id, number, title, status, started_at, ended_at, repository,
        repair_count, owner_question_count, retried_step_count, later_bug_count`),
      ticketThreads: rows("ticket_threads", "server, run_id, thread_id"),
    };
  } finally {
    db.close();
  }
}

function writePage(path, html) {
  const directory = mkdtempSync(join(dirname(path), ".agent-usage-"));
  try {
    const temporary = join(directory, "report.html");
    writeFileSync(temporary, html, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function main() {
  let configPath;
  let config;
  try {
    configPath = realpathSync(process.env.AGENT_USAGE_CONFIG ?? join(homedir(), ".config", "agent-usage", "config.json"));
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    console.error("Cannot read the private JSON configuration. Check AGENT_USAGE_CONFIG.");
    return 2;
  }
  const { outputPath, servers } = config ?? {};
  if (typeof outputPath !== "string" || !isAbsolute(outputPath) || outputPath.includes("\0")) {
    console.error("Configuration needs an absolute outputPath for the usage database.");
    return 2;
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
    if (report === configPath || [store, report].some((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())) {
      throw new Error();
    }
  } catch {
    console.error("Use a separate usage database in an existing private directory outside the checkout, with direct paths for the database and report.");
    return 2;
  }

  let snapshot;
  try {
    snapshot = readStore(store);
  } catch {
    console.error("Cannot read the local usage database. Check that outputPath points to the collector’s SQLite file and that you can read it.");
    return 2;
  }
  try {
    const serverNames = Array.isArray(servers) ? servers.map((server) => server?.name).filter((name) => typeof name === "string" && name.trim()) : [];
    writePage(report, renderPage({ ...snapshot, serverNames, now: Date.now() }));
  } catch {
    console.error("Cannot write the HTML report beside the usage database. Check the directory and report permissions.");
    return 2;
  }
  console.log(`Wrote ${report}`);
  return 0;
}

process.exitCode = main();
