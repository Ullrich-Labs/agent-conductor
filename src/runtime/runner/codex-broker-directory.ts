import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, renameSync,
  unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { cliRecord } from "../cli-config.ts";
import { CodexTrialRefusal } from "./codex-trial-refusal.ts";
import { checkStateMounts, processGroup, processStart, readBootId, readPidNamespace, within } from "./platform.ts";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fdPath = (fd: number) => "/proc/self/fd/" + fd;
const privateWritePrefix = ".codex-write-";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const workerGroupFile = "worker-group";
const attemptFiles = ["approval-spent", "approval-spent-2", "approval-spent-3"] as const;
export const MAX_CODEX_TRIAL_ATTEMPTS = attemptFiles.length;
export const CODEX_REFRESH_RECOVERY = "Codex refresh needs owner re-login or reconciliation.";

function privateFile(path: string, limit: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.nlink !== 1 || stats.uid !== process.getuid?.() ||
        (stats.mode & 0o077) !== 0 || stats.size > limit) throw new Error("Invalid private broker file.");
    const buffer = Buffer.alloc(limit + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes > limit) throw new Error("Invalid private broker file.");
    return buffer.subarray(0, bytes);
  } finally {
    closeSync(fd);
  }
}

function openTrustedPath(path: string, uid: number) {
  let fd = openSync("/", directoryFlags);
  try {
    const components = path.split(sep).filter(Boolean);
    for (const component of [...components, undefined]) {
      const stats = fstatSync(fd);
      if (component === undefined
        ? stats.uid !== uid || (stats.mode & 0o077) !== 0
        : (stats.uid !== 0 && stats.uid !== uid) || (stats.mode & 0o022) !== 0) {
        throw new Error("Unsafe Codex broker directory ancestry.");
      }
      if (lstatSync(join(fdPath(fd), ".git"), { throwIfNoEntry: false })) {
        throw new Error("Broker state must be outside Git.");
      }
      if (component !== undefined) {
        const next = openSync(join(fdPath(fd), component), directoryFlags);
        closeSync(fd);
        fd = next;
      }
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Keep broker files and Unix socket operations relative to a verified Linux directory descriptor. */
export function openCodexBrokerDirectory(config: string) {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined || !isAbsolute(config)) {
    throw new Error("Invalid broker configuration path.");
  }
  const path = dirname(resolve(config));
  checkStateMounts(path);
  const fd = openTrustedPath(path, uid);
  const entry = (name: string) => {
    if (!name || name !== basename(name) || name === "." || name === "..") throw new Error("Invalid broker file name.");
    return join(fdPath(fd), name);
  };
  function replacePrivateFile(name: string, previous: Buffer, updated: string) {
    const target = entry(name);
    if (Buffer.byteLength(updated) > 65_536) throw new Error("Invalid private broker file size.");
    const temporary = entry(privateWritePrefix + randomUUID());
    const replacement = openSync(temporary, "wx", 0o600);
    let renamed = false;
    try {
      try {
        fchmodSync(replacement, 0o600);
        writeFileSync(replacement, updated);
        fsyncSync(replacement);
      } finally {
        closeSync(replacement);
      }
      if (!privateFile(target, 65_536).equals(previous)) throw new Error("Private Codex broker file changed.");
      renameSync(temporary, target);
      renamed = true;
      fsyncSync(fd);
    } finally {
      if (!renamed) unlinkSync(temporary);
    }
  }
  function createPrivateFile(name: string, contents: string) {
    const file = openSync(entry(name), "wx", 0o600);
    try {
      fchmodSync(file, 0o600);
      writeFileSync(file, contents);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    fsyncSync(fd);
  }
  function removePrivateFiles(names: readonly string[]) {
    for (const name of names) {
      const stats = lstatSync(entry(name));
      if (!stats.isFile() || stats.uid !== uid || stats.nlink !== 1 || (stats.mode & 0o777) !== 0o600) {
        throw new Error("Unsafe Codex recovery file.");
      }
    }
    for (const name of names) unlinkSync(entry(name));
    if (names.length) fsyncSync(fd);
  }
  return {
    path, fd, entry, createPrivateFile, removePrivateFiles,
    cleanupInterruptedWrites() {
      const files = readdirSync(fdPath(fd)).filter((name) => name.startsWith(privateWritePrefix));
      if (files.some((name) => !uuid.test(name.slice(privateWritePrefix.length)))) {
        throw new Error("Unsafe Codex recovery file.");
      }
      removePrivateFiles(files);
    },
    readPrivateFile: (name: string, limit: number) => privateFile(entry(name), limit),
    readLogin: () => privateFile(entry("auth.json"), 65_536),
    replaceLogin: (previous: Buffer, updated: string) => replacePrivateFile("auth.json", previous, updated),
    identity() {
      const { dev, ino } = fstatSync(fd, { bigint: true });
      return dev + ":" + ino;
    },
    replacePrivateFile,
    assertCurrent() {
      const current = openTrustedPath(path, uid);
      try {
        const trusted = fstatSync(fd, { bigint: true });
        const observed = fstatSync(current, { bigint: true });
        if (trusted.dev !== observed.dev || trusted.ino !== observed.ino) throw new Error("Codex broker directory changed.");
      } finally {
        closeSync(current);
      }
    },
    lockTrial() {
      // flock locks the shared open file description. It is released when this launcher closes or exits.
      const result = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd], env: { LANG: "C" }, timeout: 2000,
      });
      if (result.status === 75) throw new Error("Codex trial is already active.");
      if (result.status !== 0) throw new Error("Could not lock the Codex trial.");
    },
    countAttempts() {
      let spent = 0;
      for (const [index, name] of attemptFiles.entries()) {
        const previous = lstatSync(entry(name), { throwIfNoEntry: false });
        if (!previous) continue;
        if (index !== spent || !previous.isFile() || previous.uid !== uid || previous.nlink !== 1 ||
            (previous.mode & 0o777) !== 0o600 || previous.size !== 0) {
          throw new Error("Invalid Codex trial attempt record.");
        }
        spent++;
      }
      return spent;
    },
    markAttempt: (index: number) => createPrivateFile(attemptFiles[index], ""),
    close: () => closeSync(fd),
  };
}

type BrokerDirectory = ReturnType<typeof openCodexBrokerDirectory>;

export function parseCodexTrialState(value: unknown) {
  const state = cliRecord(value);
  const identity = /^\d+:\d+$/;
  if (!state || Object.keys(state).some((key) => !["path", "id", "brokerIdentity", "stateIdentity", "initialSha256"].includes(key)) ||
      typeof state.path !== "string" || !isAbsolute(state.path) || resolve(state.path) !== state.path ||
      basename(state.path) === workerGroupFile || basename(state.path).startsWith(privateWritePrefix) ||
      typeof state.id !== "string" || !uuid.test(state.id) ||
      typeof state.brokerIdentity !== "string" || !identity.test(state.brokerIdentity) ||
      typeof state.stateIdentity !== "string" || !identity.test(state.stateIdentity) ||
      typeof state.initialSha256 !== "string" || !/^[a-f0-9]{64}$/.test(state.initialSha256)) {
    throw new Error("Invalid Codex trial state configuration.");
  }
  return { path: state.path, id: state.id, brokerIdentity: state.brokerIdentity,
    stateIdentity: state.stateIdentity, initialSha256: state.initialSha256 };
}

function requireStoppedWorkerGroup(directory: BrokerDirectory) {
  if (!lstatSync(directory.entry(workerGroupFile), { throwIfNoEntry: false })) return;
  let prior: Record<string, unknown> | undefined;
  try {
    const raw = directory.readPrivateFile(workerGroupFile, 512);
    prior = cliRecord(JSON.parse(raw.toString("utf8")));
  } catch {
    throw new Error("Invalid Codex worker group record.");
  }
  if (!prior || typeof prior.boot !== "string" || !uuid.test(prior.boot) ||
      typeof prior.namespace !== "string" || !/^pid:\[\d+\]$/.test(prior.namespace) ||
      typeof prior.group !== "number" || !Number.isSafeInteger(prior.group) || prior.group <= 1 || prior.group > 0x7fffffff) {
    throw new Error("Invalid Codex worker group record.");
  }
  if (prior.boot === readBootId()) {
    const current = readPidNamespace();
    if (prior.namespace !== current) throw new Error("Cannot verify the prior Codex worker group.");
    try {
      process.kill(-prior.group, 0);
      throw new Error("Prior Codex worker group is still active.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  directory.removePrivateFiles([workerGroupFile]);
}

/** Lock the independently retained ledger across verification, launch and credential rotation. */
export function openCodexTrialState(broker: BrokerDirectory, expected: ReturnType<typeof parseCodexTrialState>) {
  const path = dirname(expected.path);
  if (within(broker.path, path) || within(path, broker.path)) {
    throw new Error("Codex trial state must be separate from the broker directory.");
  }
  const directory = openCodexBrokerDirectory(expected.path);
  const name = basename(expected.path);
  function read(allowPending = false) {
    let raw: Buffer;
    let record: Record<string, unknown> | undefined;
    try {
      directory.assertCurrent();
      broker.assertCurrent();
      const stats = lstatSync(directory.entry(name));
      if ((stats.mode & 0o777) !== 0o600) throw new Error();
      raw = directory.readPrivateFile(name, 1024);
      record = cliRecord(JSON.parse(raw.toString("utf8")));
    } catch {
      throw new Error("Missing or invalid Codex trial state.");
    }
    if (record?.id !== expected.id || typeof record.spent !== "number" ||
        !Number.isInteger(record.spent) || record.spent < 0 || record.spent > MAX_CODEX_TRIAL_ATTEMPTS ||
        typeof record.refreshPending !== "boolean" || Object.keys(record).length !== 3) {
      throw new Error("Missing or invalid Codex trial state.");
    }
    if (record.refreshPending && !allowPending) throw new Error(CODEX_REFRESH_RECOVERY);
    if (record.spent === 0 && createHash("sha256").update(raw).digest("hex") !== expected.initialSha256) {
      throw new Error("Codex trial initial state does not match approval.");
    }
    const markers = broker.countAttempts();
    if (markers !== record.spent) throw new Error("Codex trial attempt records disagree.");
    return { raw, spent: Math.max(markers, record.spent), refreshPending: record.refreshPending };
  }
  function write(raw: Buffer, spent: number, refreshPending: boolean) {
    directory.replacePrivateFile(name, raw, JSON.stringify({ id: expected.id, spent, refreshPending }));
  }
  const cleanupInterruptedWrites = () => {
    broker.cleanupInterruptedWrites();
    directory.cleanupInterruptedWrites();
  };
  function availableAttempt(limit: number) {
    const { raw, spent } = read();
    requireStoppedWorkerGroup(directory);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CODEX_TRIAL_ATTEMPTS || spent >= limit) {
      throw new CodexTrialRefusal("attempts-exhausted", "Codex trial attempt limit reached.");
    }
    return { raw, spent };
  }
  try {
    if (broker.identity() !== expected.brokerIdentity || directory.identity() !== expected.stateIdentity) {
      throw new Error("Codex trial state directory identity changed.");
    }
    directory.lockTrial();
    directory.assertCurrent();
    broker.assertCurrent();
    requireStoppedWorkerGroup(directory);
    cleanupInterruptedWrites();
    read();
    return {
      directory,
      assertReady(limit: number) { availableAttempt(limit); },
      reserveAttempt(limit: number) {
        const { raw, spent } = availableAttempt(limit);
        // An interrupted pair is refused on restart. No launch can follow a partial reservation.
        write(raw, spent + 1, false);
        broker.markAttempt(spent);
        return spent + 1;
      },
      guardWorkerGroup(group: number) {
        const { spent } = read();
        const namespace = readPidNamespace();
        if (!spent || !namespace || group <= 1 || !processStart(group, process.pid) || processGroup(group) !== group) {
          throw new Error("Could not identify the Codex worker group.");
        }
        directory.createPrivateFile(workerGroupFile, JSON.stringify({ boot: readBootId(), namespace, group }));
      },
      beginRefresh() {
        const { raw, spent } = read();
        if (!spent) throw new Error("Missing Codex trial attempt for refresh.");
        write(raw, spent, true);
      },
      finishRefresh() {
        const { raw, spent, refreshPending } = read(true);
        if (!refreshPending) throw new Error(CODEX_REFRESH_RECOVERY);
        cleanupInterruptedWrites();
        write(raw, spent, false);
      },
      close: directory.close,
    };
  } catch (error) {
    directory.close();
    throw error;
  }
}
