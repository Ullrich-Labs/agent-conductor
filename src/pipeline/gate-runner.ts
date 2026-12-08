import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { validGitHubSha, type GateResult } from "../engine/gate.ts";
import { gateFailureEvidence, hasPrivateKeyMaterial } from "../triage-evidence.ts";
import type { GateRunner } from "../loop/ports.ts";

export interface GateProject {
  /** Operator-maintained local Git mirror containing the candidate objects. */
  mirror: string;
  /** Trusted configuration. The executable and arguments are passed without a shell. */
  command: readonly [string, ...string[]];
}

interface RunnerOptions {
  projects: ReadonlyMap<string, GateProject>;
  timeoutMs?: number;
  tempRoot?: string;
}

const PATH = "/usr/local/bin:/usr/bin:/bin";
const SCRATCH_PREFIX = "app-gate-";
const MAX_TIMEOUT_MS = 2_147_483_647;
const STOP_WAIT_MS = 500;

class GateFailure extends Error {}
class GateStopFailure extends GateFailure {}

/** Keep a bounded tail of complete lines, discarding any overlong line. */
function outputTail() {
  let tail = "";
  let line = "";
  let overflow = false;
  let privateKeyFound = false;
  let previousChunkTail = "";
  return {
    push(chunk: string) {
      privateKeyFound ||= hasPrivateKeyMaterial(previousChunkTail + chunk);
      previousChunkTail = chunk.slice(-800);
      if (privateKeyFound) return;
      const parts = chunk.split("\n");
      for (const [index, part] of parts.entries()) {
        if (!overflow && line.length + part.length <= 800) line += part;
        else overflow = true;
        if (index === parts.length - 1) break;
        if (!overflow) tail = (tail + line + "\n").slice(-8192);
        line = "";
        overflow = false;
      }
    },
    read() {
      if (privateKeyFound) return undefined;
      // Trimming may have cut the oldest line in the middle. Drop it in that case.
      return (tail.length === 8192 ? tail.slice(tail.indexOf("\n") + 1) : tail) + (overflow ? "" : line);
    },
  };
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function removeScratch(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    console.warn("The gate runner could not remove a scratch directory.");
  }
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errno(error) === "ESRCH";
  }
}

async function sweepScratch(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const name = /^app-gate-(?:([1-9][0-9]{0,9})-)?[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!name || !entry.isDirectory()) continue;
    const path = join(root, entry.name);
    const info = await lstat(path).catch((error: unknown) => {
      if (errno(error) !== "ENOENT") console.warn("The gate runner could not inspect a scratch directory.");
    });
    if (!info?.isDirectory() || info.uid !== process.getuid?.()) continue;
    // Older names have no PID. Keep them for at least the longest supported gate timeout.
    const stale = name[1] ? processGone(Number(name[1])) : Date.now() - info.mtimeMs > MAX_TIMEOUT_MS;
    if (stale) await removeScratch(path);
  }
}

function runProcess(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv,
  signal: AbortSignal, onOutput?: (chunk: string) => void, onErrorOutput?: (chunk: string) => void): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const git = executable === "/usr/bin/git";
    const child = spawn(executable, args, {
      cwd, env, detached: true, stdio: ["ignore", git || onOutput ? "pipe" : "ignore", onErrorOutput ? "pipe" : "ignore"],
    });
    let output = "";
    let spawnError: Error | undefined;
    let stopError: GateStopFailure | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (onOutput) onOutput(chunk);
      else if (output.length < 4096) output += chunk;
    });
    if (onErrorOutput) child.stderr?.setEncoding("utf8").on("data", onErrorOutput);
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (errno(error) === "ESRCH") return;
        const failure = new GateStopFailure("The gate process could not be stopped.");
        stopError = failure;
        stopTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          console.warn(failure.message);
          reject(failure);
        }, STOP_WAIT_MS);
      }
    };
    signal.addEventListener("abort", killGroup, { once: true });
    child.once("error", (error) => { spawnError = error; });
    // Wait for the child and its pipes whenever the operating system accepted the stop.
    child.once("close", (code) => {
      clearTimeout(stopTimer);
      signal.removeEventListener("abort", killGroup);
      if (stopError) reject(stopError);
      else if (signal.aborted) reject(signal.reason);
      else if (spawnError) reject(new GateFailure(git ? "The runner could not start Git."
        : errno(spawnError) === "ENOENT" ? "Bubblewrap is unavailable on the gate host."
          : "The runner could not start Bubblewrap."));
      else if (code !== 0) reject(new GateFailure(git ? "Git could not prepare or verify the candidate checkout."
        : "The sandbox or full gate command failed."));
      else resolve(output.trim());
    });
  });
}

export function createGateRunner({ projects, timeoutMs = 45 * 60_000, tempRoot = tmpdir() }: RunnerOptions): GateRunner {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError("Gate timeout must be a positive timer duration");
  }
  for (const { mirror, command } of projects.values()) {
    if (!isAbsolute(mirror) || !command[0]) throw new TypeError("Gate requires an absolute mirror path and a command");
  }
  const startup = process.platform === "linux" ? sweepScratch(tempRoot).catch(() => {
    console.warn("The gate runner could not scan for stale scratch directories.");
  }) : undefined;
  return {
    async run(repo, attempt, signal): Promise<GateResult> {
      const project = projects.get(repo);
      const failure = { state: "failed", attempt_id: attempt.id } as const;
      if (signal.aborted) return { state: "cancelled", attempt_id: attempt.id };
      if (!project) return { ...failure, reason: "The project has no configured gate runner." };
      if (process.platform !== "linux") return { ...failure, reason: "The gate runner requires Linux." };
      if (!validGitHubSha(attempt.candidate_sha)) return { ...failure, reason: "The assigned candidate SHA is invalid." };
      const timeout = AbortSignal.timeout(timeoutMs);
      const stop = AbortSignal.any([signal, timeout]);
      let scratch: string | undefined;
      let sha: string | undefined;
      const stdout = outputTail();
      const stderr = outputTail();
      try {
        await startup;
        stop.throwIfAborted();
        const mirror = await realpath(project.mirror);
        stop.throwIfAborted();
        scratch = await mkdtemp(join(tempRoot, `${SCRATCH_PREFIX}${process.pid}-`));
        const checkout = join(scratch, "checkout");
        const home = join(scratch, "home");
        const temp = join(scratch, "tmp");
        await Promise.all([checkout, home, temp].map((dir) => mkdir(dir)));
        const env = {
          PATH, HOME: home, TMPDIR: temp, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
        };
        const git = (...args: string[]) => runProcess("/usr/bin/git",
          ["-c", "core.hooksPath=/dev/null", ...args], checkout, env, stop);
        await git("init", "--quiet", "--template=");
        await git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--", mirror, attempt.candidate_sha);
        await git("checkout", "--quiet", "--detach", attempt.candidate_sha);
        sha = await git("rev-parse", "--verify", "HEAD");
        if (sha !== attempt.candidate_sha) throw new GateFailure("The checkout did not match the assigned commit.");
        // Read modes only so entry names cannot imitate gitlinks. Scan the complete stream.
        let gitlink = false;
        let tail = "";
        await runProcess("/usr/bin/git", ["ls-tree", "-r", "--format=%(objectmode)", sha], checkout, env, stop, (chunk) => {
          const modes = tail + chunk;
          gitlink ||= modes.includes("160000");
          tail = modes.slice(-5);
        });
        if (gitlink) throw new GateFailure("The gate cannot run on a candidate with Git submodules.");
        // A private PID namespace also removes descendants that start their own process group.
        // The sandbox can write only to its own memory-backed filesystem.
        await runProcess("/usr/bin/bwrap", [
          "--unshare-all", "--die-with-parent", "--cap-drop", "ALL", "--clearenv",
          "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
          "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
          "--dev", "/dev", "--proc", "/proc", "--ro-bind", checkout, "/source",
          "--tmpfs", "/gate", "--tmpfs", "/tmp",
          "--dir", "/gate/checkout", "--dir", "/gate/home", "--dir", "/gate/data",
          "--setenv", "PATH", PATH, "--setenv", "HOME", "/gate/home",
          "--setenv", "TMPDIR", "/tmp", "--setenv", "XDG_DATA_HOME", "/gate/data",
          "--setenv", "LC_ALL", "C", "--setenv", "GIT_CONFIG_NOSYSTEM", "1",
          "--setenv", "GIT_CONFIG_GLOBAL", "/dev/null", "--", "/bin/sh", "-ec",
          'cp -a /source/. /gate/checkout/; cd /gate/checkout; exec "$@"', "gate", ...project.command,
        ], checkout, {}, stop, stdout.push, stderr.push);
        stop.throwIfAborted();
        return { state: "passed", attempt_id: attempt.id, checked_out_sha: sha, full_gate: true };
      } catch (error) {
        if (error instanceof GateStopFailure) return { ...failure, checked_out_sha: sha, reason: error.message };
        if (signal.aborted) return { state: "cancelled", attempt_id: attempt.id, checked_out_sha: sha };
        const reason = timeout.aborted ? "The full gate reached its runner deadline."
          : error instanceof GateFailure ? error.message : "The runner could not prepare the local gate checkout.";
        const captured = [stdout.read(), stderr.read()];
        const evidence = captured.every((value) => value !== undefined) ? gateFailureEvidence(captured.join("\n")) : undefined;
        return { ...failure, checked_out_sha: sha, reason, ...evidence };
      } finally {
        if (scratch !== undefined) await removeScratch(scratch);
      }
    },
  };
}
