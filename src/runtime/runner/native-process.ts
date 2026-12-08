import { spawn } from "node:child_process";
import { closeSync, constants, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { cliRecord } from "../cli-config.ts";
import { launchSeal, type SealedLaunch } from "./launch.ts";
import { SYSTEM_MOUNTS } from "./platform.ts";
import { REHEARSAL_BRIDGE } from "./rehearsal-transport.ts";

export interface OfflineProtocol {
  send(message: object): void;
  endInput(reapAfterMs?: number): void;
  receive(): Promise<Record<string, unknown> | undefined>;
}

function nativeRecord(line: string): Record<string, unknown> {
  const record = cliRecord(JSON.parse(line));
  if (!record) throw new Error("Invalid native protocol message.");
  // JSON.parse keeps the last occurrence. Reject ambiguity before using any field as evidence.
  const objects: Array<Set<string> | undefined> = [];
  const colon = /\s*:/y;
  for (const token of line.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}]|\[|\]/g)) {
    if (token[0] === "{") objects.push(new Set());
    else if (token[0] === "[") objects.push(undefined);
    else if (token[0] === "}" || token[0] === "]") objects.pop();
    else {
      const keys = objects.at(-1);
      colon.lastIndex = token.index + token[0].length;
      if (!keys || !colon.test(line)) continue;
      const field = JSON.parse(token[0]) as string;
      if (keys.has(field)) throw new Error("Duplicate native protocol field.");
      keys.add(field);
    }
  }
  return record;
}

/** The supervisor sees the protocol pipes. The worker never shares this process, procfs or home. */
export async function offlineProbe<T>(launch: SealedLaunch, args: readonly string[], state: string | undefined,
  signal: AbortSignal, interact: (protocol: OfflineProtocol) => Promise<T>, rehearsalSocket?: string): Promise<T | undefined> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(rehearsalSocket ? 12_000 : 5000)]);
  try {
    deadline.throwIfAborted();
    const file = openSync(launch.executable, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const child = (() => {
      try {
        if (launchSeal(launch, file) !== launch.seal) throw new Error("Invalid native probe seal.");
        const config = launch.provider === "codex" ? ["config.toml"] : ["settings.json", "mcp.json"];
        return spawn("/usr/bin/bwrap", [
          "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--clearenv",
          ...SYSTEM_MOUNTS.flatMap((path) => [path === "/usr" ? "--ro-bind" : "--ro-bind-try", path, path]),
          "--symlink", "usr/bin", "/bin", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
          "--ro-bind", realpathSync(process.execPath), "/runtime/node", "--ro-bind-fd", "3", "/runtime/provider",
          ...(state === undefined ? ["--tmpfs", "/cli-home"] : ["--bind", state, "/cli-home"]),
          ...config.flatMap((name) => ["--ro-bind", join(launch.home, name), "/cli-home/" + name]),
          ...Object.entries(launch.environment).flatMap(([key, value]) => ["--setenv", key, value]),
          ...(launch.provider === "codex" ? ["--dir", "/work"] : []),
          ...(rehearsalSocket ? ["--ro-bind", rehearsalSocket, "/offline-provider.sock"] : []),
          "--remount-ro", "/", "--chdir", launch.provider === "codex" ? "/work" : "/cli-home", "--",
          ...(rehearsalSocket ? ["/usr/bin/python3", "-I", "-c", REHEARSAL_BRIDGE] : []), "/runtime/provider", ...args,
        ], { stdio: ["pipe", "pipe", "pipe", file], env: { PATH: "/usr/bin:/bin", LANG: "C" } });
      } finally {
        closeSync(file);
      }
    })();
    let failed = false;
    let reaped = false;
    let reapTimer: NodeJS.Timeout | undefined;
    function stop() {
      failed = true;
      child.kill("SIGKILL");
    }
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("error", stop);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    deadline.addEventListener("abort", stop, { once: true });
    let stdoutBytes = 0;
    let stderrBytes = 0;
    child.stdout!.on("data", (chunk: Buffer) => { if ((stdoutBytes += chunk.length) > 128 * 1024) stop(); });
    child.stderr!.on("data", (chunk: Buffer) => { if ((stderrBytes += chunk.length) > 64 * 1024) stop(); });
    child.stdin!.on("error", stop);
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    const messages = lines[Symbol.asyncIterator]();
    try {
      const result = await interact({
        send: (message) => { deadline.throwIfAborted(); child.stdin!.write(JSON.stringify(message) + "\n"); },
        endInput(reapAfterMs) {
          child.stdin!.end();
          if (reapAfterMs !== undefined) {
            reapTimer = setTimeout(() => { reaped = child.kill("SIGKILL"); }, reapAfterMs);
          }
        },
        async receive() {
          const line = await messages.next();
          if (line.done) return;
          return nativeRecord(line.value);
        },
      });
      const exit = await closed;
      if (!failed && !deadline.aborted && (exit.code === 0 || (reaped && exit.signal === "SIGKILL")) &&
          launchSeal(launch) === launch.seal) return result;
    } finally {
      clearTimeout(reapTimer);
      deadline.removeEventListener("abort", stop);
      lines.close();
      if (child.exitCode === null && child.signalCode === null) stop();
      await closed;
    }
  } catch {
    // Native output may include private values. Never surface subprocess diagnostics.
    return;
  }
}
