import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const turnColumns = {
  turn_id: "TEXT NOT NULL",
  project_id: "TEXT",
  project_title: "TEXT",
  thread_id: "TEXT",
  thread_title: "TEXT",
  parent_thread_id: "TEXT",
  root_thread_id: "TEXT",
  agent_started: "INTEGER",
  role: "TEXT",
  model: "TEXT",
  thinking_level: "TEXT",
  started_at: "TEXT",
  completed_at: "TEXT",
  status: "TEXT",
  usage_status: "TEXT",
  input_tokens: "INTEGER",
  cached_input_tokens: "INTEGER",
  output_tokens: "INTEGER",
};
const ticketColumns = {
  run_id: "TEXT NOT NULL",
  number: "INTEGER",
  title: "TEXT",
  type: "TEXT",
  size: "TEXT",
  risky: "INTEGER",
  setup: "TEXT",
  compared: "INTEGER",
  status: "TEXT",
  started_at: "TEXT",
  ended_at: "TEXT",
  parent_run_id: "TEXT",
  repair_count: "INTEGER NOT NULL",
  review_fix_count: "INTEGER NOT NULL",
  owner_question_count: "INTEGER NOT NULL",
  retried_step_count: "INTEGER NOT NULL",
};
const turnFields = Object.keys(turnColumns);
const ticketFields = Object.keys(ticketColumns);
const ticketSnapshotFields = [...ticketFields, "repository", "pull_request"];
const timeout = 60_000;
const commandOptions = { timeout, killSignal: "SIGKILL", maxBuffer: 128 * 1024 * 1024, encoding: "buffer" };
const runCommand = promisify(execFile);
const checkout = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));

function absolutePath(value) {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0");
}

function requireOutsideCheckout(path) {
  const location = relative(checkout, path);
  if (location !== ".." && !location.startsWith(".." + sep) && !isAbsolute(location)) {
    throw new Error("Keep the configuration and output database outside the checkout.");
  }
}

function readConfig() {
  const path = process.env.AGENT_USAGE_CONFIG ?? join(homedir(), ".config", "agent-usage", "config.json");
  let configPath;
  let config;
  try {
    configPath = realpathSync(path);
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new Error("Cannot read the private JSON configuration. Check AGENT_USAGE_CONFIG.");
  }
  requireOutsideCheckout(configPath);
  if (!absolutePath(config?.outputPath) || !Array.isArray(config.servers) || !config.servers.length) {
    throw new Error("Configuration needs an absolute outputPath and at least one server.");
  }
  const { repositories = [] } = config;
  if (!Array.isArray(repositories) || !repositories.every((repo) => (
    typeof repo === "string" && /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo)
  ))) {
    throw new Error("Configuration repositories must be a list of GitHub owner/repo names.");
  }
  const names = new Set();
  const servers = config.servers.map((entry, index) => {
    const { name, ssh, dbPath, node } = entry ?? {};
    if (typeof name !== "string" || !name.trim() || /[\r\n\t\0]/.test(name) || names.has(name) ||
        (ssh !== undefined && (typeof ssh !== "string" || !ssh || ssh.startsWith("-") || /[\s\0]/.test(ssh))) ||
        (dbPath !== undefined && !absolutePath(dbPath)) || (node !== undefined && !absolutePath(node))) {
      throw new Error(`Invalid configuration for server ${index + 1}. Check its unique name, SSH destination and absolute paths.`);
    }
    names.add(name);
    return { name, ssh, dbPath, node: node ?? (ssh ? "node" : process.execPath) };
  });
  return { outputPath: config.outputPath, servers, repositories: [...new Set(repositories.map((repo) => repo.toLowerCase()))] };
}

function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function readerError(error, ssh) {
  switch (error.code) {
    case 42: return "Incompatible T3 Code database schema. A required table or column is missing.";
    case 43: return "Cannot read the T3 Code database.";
    case 44: return "Cannot open the T3 Code database read-only. Check its path and permissions.";
    case 126:
    case 127: return "Cannot run Node on the server. Set node to its absolute path.";
    case 255: return "SSH connection failed. Check reachability, host key and authentication.";
    case "ENOENT": return ssh ? "Cannot find the local SSH client." : "Cannot find the configured Node binary.";
    case "ERR_CHILD_PROCESS_STDIO_MAXBUFFER": return "Reader output exceeded the collection limit.";
    default:
      return error.killed ? "Reader timed out after 60 seconds."
        : "Reader failed. Check the configured Node version and executable.";
  }
}

function fetchSnapshot(server, reader) {
  const nodeArgs = ["--input-type=module", "-"];
  if (server.dbPath) nodeArgs.push(server.dbPath);
  const args = server.ssh ? [
    "-T", "-a", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "ClearAllForwardings=yes",
    "--", server.ssh, [server.node, ...nodeArgs].map(quote).join(" "),
  ] : nodeArgs;

  return new Promise((resolve, reject) => {
    const child = execFile(server.ssh ? "ssh" : server.node, args, commandOptions, (error, stdout) => {
      if (error) {
        reject(new Error(readerError(error, server.ssh)));
        return;
      }
      try {
        const { turns, tickets } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
        if (!Array.isArray(turns) || !turns.every((row) => (
          typeof row?.turn_id === "string" && row.turn_id && turnFields.every((field) => Object.hasOwn(row, field))
        )) || !Array.isArray(tickets) || !tickets.every((row) => (
          typeof row?.run_id === "string" && row.run_id
          && ticketSnapshotFields.every((field) => Object.hasOwn(row, field))
          && Array.isArray(row.thread_ids) && row.thread_ids.every((id) => typeof id === "string" && id)
        ))) throw new Error();
        resolve({ turns, tickets });
      } catch {
        reject(new Error("Reader returned invalid or incomplete JSON."));
      }
    });
    // A missing binary or early SSH failure can close stdin before the reader is sent.
    child.stdin.on("error", () => {
      // The child exit and complete-output checks above determine the server result.
    });
    child.stdin.end(reader);
  });
}

function openOutput(path) {
  const parent = realpathSync(dirname(path));
  requireOutsideCheckout(join(parent, basename(path)));
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Use a direct path for the output database.");
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // Refuse a source database or any other SQLite file accidentally supplied as the output.
    if (db.prepare(`SELECT 1 FROM sqlite_schema
      WHERE type = 'table' AND name NOT IN ('agent_usage', 'collection_status', 'ticket_outcomes', 'ticket_threads', 'weekly_reports')
      LIMIT 1`).get()) {
      throw new Error("The output path points to another SQLite database.");
    }
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS agent_usage (
        server TEXT NOT NULL,
        ${Object.entries(turnColumns).map(([name, type]) => `${name} ${type}`).join(",\n        ")},
        PRIMARY KEY (server, turn_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS collection_status (
        server TEXT PRIMARY KEY NOT NULL,
        last_attempt_at TEXT NOT NULL,
        last_success_at TEXT,
        last_error TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ticket_outcomes (
        server TEXT NOT NULL,
        ${Object.entries(ticketColumns).map(([name, type]) => `${name} ${type}`).join(",\n        ")},
        pull_request TEXT,
        repository TEXT,
        later_bug_count INTEGER,
        PRIMARY KEY (server, run_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ticket_threads (
        server TEXT NOT NULL,
        run_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        PRIMARY KEY (server, run_id, thread_id),
        FOREIGN KEY (server, run_id) REFERENCES ticket_outcomes (server, run_id)
      ) STRICT;
    `);
    const columns = new Set(db.prepare("PRAGMA table_info(ticket_outcomes)").all().map(({ name }) => name));
    for (const name of ["setup", "compared"]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE ticket_outcomes ADD COLUMN ${name} ${ticketColumns[name]}`);
    }
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function collect(db, { servers, repositories }, reader) {
  const defaultRepo = repositories.length === 1 ? repositories[0] : null;
  const upsertTurn = db.prepare(`
    INSERT INTO agent_usage (server, ${turnFields.join(", ")})
    VALUES (?, ${turnFields.map(() => "?").join(", ")})
    ON CONFLICT (server, turn_id) DO UPDATE SET
      ${turnFields.slice(1).map((field) => `${field} = excluded.${field}`).join(", ")}
  `);
  const upsertTicket = db.prepare(`
    INSERT INTO ticket_outcomes (server, ${ticketFields.join(", ")}, pull_request, repository)
    VALUES (?, ${ticketFields.map(() => "?").join(", ")}, ?, ?)
    ON CONFLICT (server, run_id) DO UPDATE SET
      ${ticketFields.slice(1).map((field) => `${field} = excluded.${field}`).join(", ")},
      pull_request = coalesce(excluded.pull_request, ticket_outcomes.pull_request),
      repository = CASE WHEN excluded.pull_request IS NOT NULL THEN excluded.repository
                        ELSE coalesce(ticket_outcomes.repository, excluded.repository) END,
      later_bug_count = CASE WHEN excluded.pull_request IS NULL OR excluded.repository = ticket_outcomes.repository
                             THEN ticket_outcomes.later_bug_count END
  `);
  const insertThread = db.prepare(`
    INSERT INTO ticket_threads (server, run_id, thread_id) VALUES (?, ?, ?)
    ON CONFLICT (server, run_id, thread_id) DO NOTHING
  `);
  const status = db.prepare(`
    INSERT INTO collection_status (server, last_attempt_at, last_success_at, last_error)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (server) DO UPDATE SET
      last_attempt_at = excluded.last_attempt_at,
      last_success_at = coalesce(excluded.last_success_at, collection_status.last_success_at),
      last_error = excluded.last_error
  `);

  const results = await Promise.all(servers.map(async (server) => {
    let snapshot;
    let failure;
    try {
      snapshot = await fetchSnapshot(server, reader);
    } catch (error) {
      failure = error.message;
    }
    if (!failure) {
      const { turns, tickets } = snapshot;
      try {
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const row of turns) upsertTurn.run(server.name, ...turnFields.map((field) => row[field]));
          for (const ticket of tickets) {
            upsertTicket.run(server.name, ...ticketFields.map((field) => ticket[field]),
              ticket.pull_request, ticket.repository ?? defaultRepo);
            for (const threadId of ticket.thread_ids) insertThread.run(server.name, ticket.run_id, threadId);
          }
          const now = new Date().toISOString();
          status.run(server.name, now, now, null);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        console.log(`${server.name}: collected ${turns.length} turns and ${tickets.length} tickets.`);
        return true;
      } catch {
        failure = "Cannot save the server's rows to the output database.";
      }
    }
    // If this fails too, the database is unusable: main reports that with exit code 2.
    status.run(server.name, new Date().toISOString(), null, failure);
    console.error(`${server.name}: ${failure}`);
    return false;
  }));
  await refreshBugCounts(db, repositories);
  return results.every(Boolean) ? 0 : 1;
}

async function fetchBugCounts(repository) {
  const limit = 10_000;
  const { stdout } = await runCommand("gh", [
    "issue", "list", "--repo", `github.com/${repository}`, "--label", "bug", "--state", "all", "--json", "number,body",
    "--limit", String(limit),
  ], { ...commandOptions, env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
  const issues = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
  if (!Array.isArray(issues) || issues.length >= limit) throw new Error();

  const bugs = new Map();
  for (const issue of issues) {
    if (!Number.isSafeInteger(issue?.number) || issue.number <= 0
      || (issue.body !== null && typeof issue.body !== "string")) throw new Error();
    for (const [, cause] of (issue.body ?? "").matchAll(/^Caused by #([1-9]\d*)[ \t]*\r?$/gm)) {
      if (!bugs.has(cause)) bugs.set(cause, new Set());
      bugs.get(cause).add(issue.number);
    }
  }
  return JSON.stringify(Object.fromEntries([...bugs].map(([cause, numbers]) => [cause, numbers.size])));
}

async function refreshBugCounts(db, repositories) {
  const update = db.prepare(`
    UPDATE ticket_outcomes
    SET later_bug_count = coalesce(json_extract(?, '$."' || number || '"'), 0)
    WHERE repository = ? AND number IS NOT NULL
  `);
  const results = await Promise.all(repositories.map(async (repo) => {
    try {
      return [repo, await fetchBugCounts(repo)];
    } catch {
      console.error(`${repo}: warning: cannot refresh GitHub bug counts. Keeping previous counts.`);
      return null;
    }
  }));
  for (const [repo, counts] of results.filter(Boolean)) update.run(counts, repo);
}

async function main() {
  let config;
  try {
    config = readConfig();
  } catch (error) {
    console.error(error.message);
    return 2;
  }

  let db;
  try {
    process.umask(0o077);
    db = openOutput(config.outputPath);
    const reader = readFileSync(new URL("reader.mjs", import.meta.url));
    return await collect(db, config, reader);
  } catch {
    console.error("Cannot use the output database. Check that its directory exists and it is a separate, writable SQLite file outside the checkout.");
    return 2;
  } finally {
    db?.close();
  }
}

process.exitCode = await main();
