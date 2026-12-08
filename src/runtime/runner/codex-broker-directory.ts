import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { checkStateMounts } from "./platform.ts";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fdPath = (fd: number) => "/proc/self/fd/" + fd;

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
  return {
    path, fd, entry,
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
    spendApproval() {
      const marker = openSync(entry("approval-spent"), "wx", 0o600);
      try { fsyncSync(marker); }
      finally { closeSync(marker); }
      fsyncSync(fd);
    },
    close: () => closeSync(fd),
  };
}
