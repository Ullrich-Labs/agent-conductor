import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const columns = {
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
const fields = Object.keys(columns);
const timeout = 60_000;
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
  return { outputPath: config.outputPath, servers };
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

function fetchRows(server, reader) {
  const nodeArgs = ["--input-type=module", "-"];
  if (server.dbPath) nodeArgs.push(server.dbPath);
  const args = server.ssh ? [
    "-T", "-a", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "ClearAllForwardings=yes",
    "--", server.ssh, [server.node, ...nodeArgs].map(quote).join(" "),
  ] : nodeArgs;

  return new Promise((resolve, reject) => {
    const child = execFile(server.ssh ? "ssh" : server.node, args, {
      timeout, killSignal: "SIGKILL", maxBuffer: 128 * 1024 * 1024, encoding: "buffer",
    }, (error, stdout) => {
      if (error) {
        reject(new Error(readerError(error, server.ssh)));
        return;
      }
      try {
        const rows = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
        if (!Array.isArray(rows) || !rows.every((row) => (
          typeof row?.turn_id === "string" && row.turn_id && fields.every((field) => Object.hasOwn(row, field))
        ))) throw new Error();
        resolve(rows);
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
      WHERE type = 'table' AND name NOT IN ('agent_usage', 'collection_status') LIMIT 1`).get()) {
      throw new Error("The output path points to another SQLite database.");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_usage (
        server TEXT NOT NULL,
        ${Object.entries(columns).map(([name, type]) => `${name} ${type}`).join(",\n        ")},
        PRIMARY KEY (server, turn_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS collection_status (
        server TEXT PRIMARY KEY NOT NULL,
        last_attempt_at TEXT NOT NULL,
        last_success_at TEXT,
        last_error TEXT
      ) STRICT;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function collect(db, servers, reader) {
  const upsert = db.prepare(`
    INSERT INTO agent_usage (server, ${fields.join(", ")})
    VALUES (?, ${fields.map(() => "?").join(", ")})
    ON CONFLICT (server, turn_id) DO UPDATE SET
      ${fields.slice(1).map((field) => `${field} = excluded.${field}`).join(", ")}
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
    let rows;
    let failure;
    try {
      rows = await fetchRows(server, reader);
    } catch (error) {
      failure = error.message;
    }
    if (!failure) {
      try {
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const row of rows) upsert.run(server.name, ...fields.map((field) => row[field]));
          const now = new Date().toISOString();
          status.run(server.name, now, now, null);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        console.log(`${server.name}: collected ${rows.length} turns.`);
        return true;
      } catch {
        failure = "Cannot save the server's rows to the output database.";
      }
    }
    try {
      status.run(server.name, new Date().toISOString(), null, failure);
    } catch {
      console.error(`${server.name}: cannot record collection status in the output database.`);
    }
    console.error(`${server.name}: ${failure}`);
    return false;
  }));
  return results.every(Boolean) ? 0 : 1;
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
    return await collect(db, config.servers, reader);
  } catch {
    console.error("Cannot use the output database. Check that its directory exists and it is a separate, writable SQLite file outside the checkout.");
    return 2;
  } finally {
    db?.close();
  }
}

process.exitCode = await main();
