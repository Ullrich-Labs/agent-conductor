import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export const SYSTEM_MOUNTS = ["/usr", "/lib", "/lib64"] as const;

export function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

export function checkStateMounts(state: string): void {
  for (const source of SYSTEM_MOUNTS) {
    let canonical: string | undefined;
    try {
      canonical = realpathSync(source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (within(source, state) || (canonical && within(canonical, state))) {
      throw new Error("Runner state would be visible inside the worker sandbox.");
    }
  }
}

export function readBootId(): string {
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(boot)) throw new Error("Invalid host boot identity.");
  return boot;
}

/** Compare process identities only in a procfs that uses this process's PID namespace. */
export function readPidNamespace(): string | undefined {
  try {
    const pids = /^NSpid:[ \t]*(.+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1].trim();
    if (pids !== String(process.pid)) return;
    const namespace = readlinkSync("/proc/self/ns/pid");
    if (/^pid:\[[0-9]+\]$/.test(namespace)) return namespace;
  } catch {
    return;
  }
}

function inspectProcess(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid process identity.");
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(/\s+/);
  if (!/^[0-9]+$/.test(fields[19] ?? "") || !/^[0-9]+$/.test(fields[1] ?? "")) throw new Error("Invalid process status.");
  return { started: fields[19], parent: Number(fields[1]), group: Number(fields[2]), ended: fields[0] === "Z" || fields[0] === "X" };
}

/** Linux start time in ticks since boot, compared as a string to preserve its identity. */
export function processStart(pid: number, parent?: number): string | undefined {
  try {
    const info = inspectProcess(pid);
    return !info.ended && (parent === undefined || info.parent === parent) ? info.started : undefined;
  } catch {
    return undefined;
  }
}

export function processGroup(pid: number): number | undefined {
  try {
    const info = inspectProcess(pid);
    if (!info.ended) return info.group;
  } catch {
    return;
  }
}

/** Failure to inspect a live or inaccessible PID is never death evidence. */
export function processGone(pid: number, started: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !/^[0-9]+$/.test(started)) return false;
  try {
    const info = inspectProcess(pid);
    return info.ended || info.started !== started;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (signalError) {
      return (signalError as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
}
