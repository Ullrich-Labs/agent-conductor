import { createHash, randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { CLI_ID, cliRecord, parseCliInventory, type CliProfile } from "../cli-config.ts";
import type { CliSshRun, DispatchEvidence } from "../cli-ssh.ts";
import type { RuntimeHandle } from "../runtime.ts";
import { checkStateMounts, processGone, readBootId, readPidNamespace, within } from "./platform.ts";

export interface RunnerConfig {
  readonly state: string;
  readonly projects: Readonly<Record<string, string>>;
  readonly profile: CliProfile;
  readonly executable: string;
  readonly offlineCodexRehearsal?: true;
  readonly reportOrigin?: string;
  readonly startupTimeoutMs: number;
}

export function readRunnerConfig(file: string): RunnerConfig {
  const uid = process.getuid?.();
  const configFile = lstatSync(file);
  if (uid === undefined || configFile.uid !== uid || !configFile.isFile() || (configFile.mode & 0o077) !== 0) {
    throw new Error("Invalid private runner configuration.");
  }
  const raw = cliRecord(JSON.parse(readFileSync(file, "utf8")));
  if (!raw || typeof raw.state !== "string" || !isAbsolute(raw.state) ||
      typeof raw.executable !== "string" || !isAbsolute(raw.executable)) {
    throw new Error("Invalid private runner configuration.");
  }
  checkStateMounts(raw.state);
  const state = realpathSync(raw.state);
  checkStateMounts(state);
  const directory = lstatSync(state);
  if (directory.uid !== uid || !directory.isDirectory() || (directory.mode & 0o077) !== 0) throw new Error("Unsafe runner directory.");
  if (Buffer.byteLength(join(state, "x".repeat(24), "report.sock")) > 107) throw new Error("Runner socket path is too long.");
  for (let path = state; ; path = dirname(path)) {
    if (existsSync(join(path, ".git"))) throw new Error("Runner state must be outside Git.");
    if (path === dirname(path)) break;
  }
  const [parsed] = parseCliInventory({ hosts: [{
    name: "runner", host: "localhost", user: "runner", knownHosts: "/unused", identity: "a".repeat(64),
    projects: raw.projects, profile: raw.profile,
  }] });
  const projects = Object.fromEntries(Object.entries(parsed.projects).map(([name, path]) => {
    const repo = realpathSync(path);
    if (within(repo, state) || within(state, repo)) throw new Error("Runner state and source checkout must not overlap.");
    return [name, repo];
  }));
  const executable = realpathSync(raw.executable);
  if (!lstatSync(executable).isFile() || within(state, executable) || within(state, realpathSync(process.execPath))) {
    throw new Error("Invalid worker executable.");
  }
  accessSync(executable, constants.X_OK);
  const origin = typeof raw.reportOrigin === "string" ? URL.parse(raw.reportOrigin) : null;
  if (raw.reportOrigin !== undefined && (!origin || origin.origin !== raw.reportOrigin ||
      (origin.protocol !== "https:" && !(origin.protocol === "http:" && origin.hostname === "127.0.0.1")))) {
    throw new Error("Invalid report origin.");
  }
  const rehearsal = raw.offlineCodexRehearsal;
  if (rehearsal !== undefined && (rehearsal !== true || raw.reportOrigin !== undefined ||
      parsed.profile.provider !== "codex" || parsed.profile.model !== "gpt-6.2-sol" || parsed.profile.effort !== "high")) {
    throw new Error("Invalid offline Codex rehearsal configuration.");
  }
  const startupTimeoutMs = raw.startupTimeoutMs ?? 30_000;
  if (typeof startupTimeoutMs !== "number" || !Number.isSafeInteger(startupTimeoutMs) ||
      startupTimeoutMs < 1_000 || startupTimeoutMs > 120_000) throw new Error("Invalid runner startup deadline.");
  return { state, projects, profile: parsed.profile, executable, reportOrigin: origin?.origin, startupTimeoutMs,
    ...(rehearsal && { offlineCodexRehearsal: rehearsal }) };
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function revision(): string {
  return randomBytes(32).toString("hex");
}

export function initJournal(config: RunnerConfig): string {
  const path = join(config.state, "journal.db");
  closeSync(openSync(path, "wx", 0o600));
  const journal = new DatabaseSync(path);
  const identity = revision();
  try {
    journal.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    BEGIN IMMEDIATE;
    CREATE TABLE meta (identity TEXT NOT NULL, configuration TEXT NOT NULL);
    CREATE TABLE runs (
      reference TEXT PRIMARY KEY, launch_key TEXT NOT NULL, project TEXT, tree TEXT, read_only INTEGER,
      cancelled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE turns (
      reference TEXT NOT NULL REFERENCES runs, key TEXT NOT NULL, tree TEXT NOT NULL, request_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('reserved', 'starting', 'running', 'idle', 'errored', 'gone')),
      revision TEXT NOT NULL, session TEXT, evidence TEXT, owner TEXT, base_commit TEXT,
      owner_boot TEXT, owner_namespace TEXT, owner_pid INTEGER, owner_started TEXT,
      sandbox_issued INTEGER NOT NULL DEFAULT 0, sandbox_pid INTEGER, sandbox_started TEXT,
      PRIMARY KEY (reference, key)
    );
    CREATE UNIQUE INDEX session_turn ON turns(tree) WHERE state IN ('reserved', 'starting', 'running');
    CREATE TABLE reminder_absence (reference TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY(reference, key));
    CREATE TABLE stale_lock_audit (
      reference TEXT NOT NULL, key TEXT NOT NULL, owner_boot TEXT NOT NULL, owner_namespace TEXT, owner_pid INTEGER NOT NULL,
      owner_started TEXT NOT NULL, sandbox_pid INTEGER, sandbox_started TEXT, proof TEXT NOT NULL,
      before_revision TEXT NOT NULL, cleared_at INTEGER NOT NULL, operator_uid INTEGER NOT NULL
    );
    `);
    if (config.offlineCodexRehearsal) journal.exec(`
      CREATE TABLE rehearsal_report (reference TEXT PRIMARY KEY REFERENCES runs, body TEXT NOT NULL);
    `);
    journal.prepare("INSERT INTO meta VALUES (?, ?)").run(identity, digest(config));
    journal.exec("COMMIT");
  } finally {
    journal.close();
  }
  return identity;
}

export function openJournal(config: RunnerConfig) {
  const path = join(config.state, "journal.db");
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0) throw new Error("Unsafe runner journal.");
  const journal = new DatabaseSync(path);
  try {
    journal.exec("PRAGMA busy_timeout = 2500; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;");
    const meta = journal.prepare("SELECT identity, configuration FROM meta").get();
    if (typeof meta?.identity !== "string" || !CLI_ID.test(meta.identity) || meta.configuration !== digest(config)) {
      throw new Error("Runner journal configuration mismatch.");
    }
    return { journal, identity: meta.identity, boot: readBootId(), namespace: readPidNamespace() };
  } catch (error) {
    journal.close();
    throw error;
  }
}

export function locked<T>(journal: DatabaseSync, action: () => T): T {
  journal.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    journal.exec("COMMIT");
    return result;
  } catch (error) {
    journal.exec("ROLLBACK");
    throw error;
  }
}

export function isJournalBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === "number" && (code & 0xff) === 5;
}

/** The supervisor uses zero SQLite wait time so IPC and worker reaping stay responsive. */
export async function retryBusy<T>(write: () => T, timeoutMs = 8000): Promise<T> {
  const until = performance.now() + timeoutMs;
  for (;;) {
    try {
      return write();
    } catch (error) {
      if (!isJournalBusy(error) || performance.now() >= until) throw error;
      await delay(40);
    }
  }
}

export function reconcileReboot(journal: DatabaseSync, boot: string): void {
  const previousBoot = "state IN ('starting','running') AND owner_boot IS NOT NULL AND owner_boot <> ?";
  if (!journal.prepare(`SELECT 1 FROM turns WHERE ${previousBoot} LIMIT 1`).get(boot)) return;
  locked(journal, () => journal.prepare(`UPDATE turns SET
    state=CASE WHEN (SELECT cancelled FROM runs WHERE runs.reference=turns.reference)=1 THEN 'gone' ELSE 'errored' END,
    revision=? WHERE ${previousBoot}`).run(revision(), boot));
}

export type RunRow = {
  reference: string; launch_key: string; project: string | null; tree: string | null; read_only: 0 | 1 | null; cancelled: 0 | 1;
};
export type TurnRow = {
  reference: string; key: string; tree: string; request_digest: string; state: CliSshRun["status"] | "reserved" | "starting";
  revision: string; session: string | null; evidence: string | null; owner: string | null; base_commit: string | null;
  owner_boot: string | null; owner_namespace: string | null; owner_pid: number | null; owner_started: string | null;
  sandbox_issued: 0 | 1; sandbox_pid: number | null; sandbox_started: string | null;
};

export function clearStaleLock(config: RunnerConfig, reference: string, key: string) {
  const { journal, boot, namespace } = openJournal(config);
  try {
    return locked(journal, () => {
      const turn = findTurn(journal, reference, key);
      if (!turn || (turn.state !== "starting" && turn.state !== "running") ||
          !turn.owner_boot || turn.owner_pid === null || !turn.owner_started) {
        return { cleared: false, reason: "no-owned-lock" } as const;
      }
      let proof = "reboot";
      if (turn.owner_boot === boot) {
        if (!namespace || namespace !== turn.owner_namespace) return { cleared: false, reason: "owner-namespace-unproved" } as const;
        if (!processGone(turn.owner_pid, turn.owner_started)) return { cleared: false, reason: "owner-may-be-live" } as const;
        proof = "before-sandbox-spawn";
        if (turn.sandbox_issued) {
          if (turn.sandbox_pid === null || !turn.sandbox_started || !processGone(turn.sandbox_pid, turn.sandbox_started)) {
            return { cleared: false, reason: "sandbox-stop-unproved" } as const;
          }
          proof = "sandbox-namespace-exited";
        }
      }
      journal.prepare(`UPDATE turns SET state=CASE WHEN (SELECT cancelled FROM runs WHERE runs.reference=turns.reference)=1
        THEN 'gone' ELSE 'errored' END, revision=? WHERE reference=? AND key=?`).run(revision(), reference, key);
      journal.prepare("INSERT INTO stale_lock_audit VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(reference, key, turn.owner_boot, turn.owner_namespace, turn.owner_pid, turn.owner_started, turn.sandbox_pid, turn.sandbox_started,
          proof, turn.revision, Date.now(), process.getuid!());
      return { cleared: true, proof } as const;
    });
  } finally {
    journal.close();
  }
}

export function findRun(journal: DatabaseSync, reference: string) {
  return journal.prepare("SELECT * FROM runs WHERE reference = ?").get(reference) as RunRow | undefined;
}

export function findTurn(journal: DatabaseSync, reference: string, key: string) {
  return journal.prepare("SELECT * FROM turns WHERE reference = ? AND key = ?").get(reference, key) as TurnRow | undefined;
}

export function latestTurn(journal: DatabaseSync, reference: string) {
  return journal.prepare("SELECT * FROM turns WHERE reference = ? ORDER BY rowid DESC LIMIT 1").get(reference) as TurnRow | undefined;
}

export function activeTurn(journal: DatabaseSync, tree: string) {
  return journal.prepare("SELECT * FROM turns WHERE tree = ? AND state IN ('reserved', 'starting', 'running')").get(tree) as TurnRow | undefined;
}

export function observe(handle: RuntimeHandle, turn: TurnRow): CliSshRun {
  const { state } = turn;
  if (state === "reserved" || state === "starting") return { ...handle, status: "queued", revision: turn.revision };
  return { ...handle, status: state, revision: turn.revision, ...(state !== "running" && { workerStopped: true }) };
}

export function dispatch(turn: TurnRow): DispatchEvidence | undefined {
  return turn.evidence ? { dedupeKey: turn.key, effective: JSON.parse(turn.evidence) as DispatchEvidence["effective"] } : undefined;
}
