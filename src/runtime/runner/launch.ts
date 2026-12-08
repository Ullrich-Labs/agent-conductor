import { randomUUID } from "node:crypto";
import { fstatSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliEffectiveProfile } from "../cli-ssh.ts";
import { RuntimeError } from "../runtime.ts";
import { digest } from "./journal.ts";
import type { WorkerJob } from "./worker.ts";

interface LaunchSpec {
  readonly executable: string;
  readonly provider: CliEffectiveProfile["provider"];
  readonly home: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly session: string;
}

export interface TrustedLaunch extends LaunchSpec {
  readonly seal: string;
}

export function launchSeal({ executable, provider, home, args, environment, session }: LaunchSpec, executableFd?: number): string {
  const binary = executableFd === undefined ? lstatSync(executable, { bigint: true }) : fstatSync(executableFd, { bigint: true });
  if (!binary.isFile()) throw new Error("Unsafe provider executable.");
  const executableStamp = [binary.dev, binary.ino, binary.size, binary.mtimeNs, binary.ctimeNs, binary.mode].map(String);
  const directory = lstatSync(home);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
    throw new Error("Unsafe CLI configuration directory.");
  }
  const names = readdirSync(home).sort();
  if (names.length > 2) throw new Error("Unexpected CLI configuration files.");
  const files = names.map((name) => {
    const path = join(home, name);
    const file = lstatSync(path);
    if (!file.isFile() || file.uid !== directory.uid || (file.mode & 0o777) !== 0o400 || file.size > 64 * 1024) {
      throw new Error("Unsafe CLI configuration file.");
    }
    return [name, readFileSync(path).toString("base64")];
  });
  return digest([executable, executableStamp, provider, home, args, environment, session, files]);
}

/** A host-side source must resolve this exact launch and establish its selected session. */
export type LaunchVerifier = (launch: TrustedLaunch, signal: AbortSignal) => Promise<{
  readonly effective: CliEffectiveProfile;
  readonly session: string;
  readonly seal: string;
} | undefined>;

export function prepareLaunch(executable: string, job: WorkerJob, home: string): TrustedLaunch {
  const { provider, model, effort, permissionMode } = job.command.expected;
  if (provider === "codex" && !job.session) {
    throw new RuntimeError("permanent", { reason: "codex-session-provisioner-required" });
  }
  const session = job.session ?? randomUUID();
  mkdirSync(home, { mode: 0o700 });
  const save = (name: string, value: string) => writeFileSync(join(home, name), value, { flag: "wx", mode: 0o400 });
  const baseArgs = job.command.args.map((arg) => arg ?? session);
  const environment = {
    PATH: "/relay:/usr/bin:/bin", HOME: "/cli-home", XDG_CONFIG_HOME: "/cli-home",
    XDG_DATA_HOME: "/cli-home", XDG_STATE_HOME: "/cli-home", TMPDIR: "/tmp", LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
  };
  let args: string[];
  if (provider === "claude") {
    save("settings.json", JSON.stringify({ disableAllHooks: true, env: { CLAUDE_CODE_DISABLE_FAST_MODE: "1" } }));
    save("mcp.json", JSON.stringify({ mcpServers: {} }));
    Object.assign(environment, { CLAUDE_CONFIG_DIR: "/cli-home", CLAUDE_CODE_DISABLE_FAST_MODE: "1" });
    args = ["--safe-mode", "--setting-sources", "", "--settings", "/cli-home/settings.json",
      "--strict-mcp-config", "--mcp-config", "/cli-home/mcp.json", "--add-dir", "/work",
      ...(job.session ? [] : ["--session-id", session]), ...baseArgs];
  } else {
    save("config.toml", [
      `model = ${JSON.stringify(model)}`, `model_reasoning_effort = ${JSON.stringify(effort)}`,
      `sandbox_mode = ${JSON.stringify(permissionMode)}`, 'service_tier = "default"', 'approval_policy = "never"',
      "[features]", "hooks = false",
      '[projects."/cli-home"]', 'trust_level = "untrusted"',
      '[projects."/work"]', 'trust_level = "untrusted"', "",
    ].join("\n"));
    Object.assign(environment, { CODEX_HOME: "/cli-home" });
    const exec = baseArgs.indexOf("exec");
    if (exec === -1 || baseArgs.at(-3) !== "resume" || baseArgs.at(-2) !== session || baseArgs.at(-1) !== "-") {
      throw new Error("Invalid Codex resume.");
    }
    args = [...baseArgs.slice(0, exec + 1), "--ignore-rules", "--disable", "hooks", "--skip-git-repo-check", "--add-dir", "/work",
      ...baseArgs.slice(exec + 1)];
  }
  const spec = { executable, provider, home, args: Object.freeze(args), environment: Object.freeze(environment), session };
  return Object.freeze({ ...spec, seal: launchSeal(spec) });
}
