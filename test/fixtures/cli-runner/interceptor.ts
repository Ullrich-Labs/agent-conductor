import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { cliPermissionFor } from "../../../src/runtime/cli-ssh.ts";
import { exchange } from "../../../src/runtime/runner/exchange.ts";
import { readRunnerConfig } from "../../../src/runtime/runner/journal.ts";
import type { LaunchVerifier } from "../../../src/runtime/runner/launch.ts";
import { readMessage } from "../../../src/runtime/runner/wire.ts";
import { supervise, type WorkerJob } from "../../../src/runtime/runner/worker.ts";

// This fake resolver and the fault switches run in the trusted fixture, not in the worker.
process.umask(0o077);
const [mode, file] = process.argv.slice(2);
const config = readRunnerConfig(file);
const input = await readMessage(process.stdin);
if (mode === "exchange") {
  process.stdout.write(JSON.stringify(await exchange(config, input, fileURLToPath(import.meta.url), file)));
} else if (mode === "supervise") {
  const skipClaim = join(config.state, "skip-next-claim");
  if (existsSync(skipClaim)) unlinkSync(skipClaim);
  else {
    const job = input as WorkerJob;
    const fakeAccess = join(config.state, "fixture-provider-access");
    const fakeProvider = existsSync(fakeAccess) ? JSON.parse(readFileSync(fakeAccess, "utf8")) as { port: number; token: string } : undefined;
    const proxyPort = join(config.state, "fixture-proxy-port");
    if (existsSync(proxyPort)) {
      const proxy = ["http:", "", "127.0.0.1:" + Number(readFileSync(proxyPort, "utf8"))].join("/");
      Object.assign(process.env, { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy });
      (http as typeof http & { setGlobalProxyFromEnv?: () => void }).setGlobalProxyFromEnv?.();
    }
    let sandbox = existsSync(join(config.state, "missing-sandbox")) ? join(config.state, "does-not-exist")
      : existsSync(join(config.state, "broken-sandbox")) ? "/bin/false" : undefined;
    if (job.key === "fixture:held-evidence") {
      sandbox = join(config.state, "held-bwrap");
      writeFileSync(sandbox, `#!/bin/sh
printf '%s\n' "$$" > "$0.pid"
while [ ! -e "$0.go" ]; do /bin/sleep 0.03; done
exec /usr/bin/bwrap "$@"
`, { mode: 0o700 });
    }
    const verifyLaunch: LaunchVerifier = async ({ provider, executable, args, environment, session, home, seal }, signal) => {
      if (["fixture:helper-forged", "fixture:unknown", "fixture:spoofed"].includes(job.key)) return;
      if (["fixture:lock", "fixture:cancel-starting", "fixture:deadline"].includes(job.key)) {
        const gate = join(config.state, job.key);
        writeFileSync(gate + ".ready", "", { mode: 0o600 });
        while (!existsSync(gate + ".continue")) await delay(25, undefined, { signal });
      }
      const { model, effort } = config.profile;
      const { permissionMode } = job.command.expected;
      if (provider !== config.profile.provider || executable !== config.executable || !cliPermissionFor(provider, permissionMode) ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session) || (job.session && session !== job.session)) return;
      const expectedEnv = {
        PATH: "/relay:/usr/bin:/bin", HOME: "/cli-home", XDG_CONFIG_HOME: "/cli-home",
        XDG_DATA_HOME: "/cli-home", XDG_STATE_HOME: "/cli-home", TMPDIR: "/tmp", LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
      };
      const claude = provider === "claude";
      const expectedArgs = claude ? [
        "--safe-mode", "--setting-sources", "", "--settings", "/cli-home/settings.json",
        "--strict-mcp-config", "--mcp-config", "/cli-home/mcp.json", "--add-dir", "/work",
        ...(job.session ? [] : ["--session-id", session]), "--print", "--output-format", "stream-json", "--verbose",
        "--model", model, "--effort", effort, "--permission-mode", permissionMode, "--permission-prompts", "none",
        ...(job.session ? ["--resume", job.session] : []),
      ] : [
        "--ask-for-approval", "never", "exec", "--ignore-rules", "--disable", "hooks", "--skip-git-repo-check", "--add-dir", "/work",
        "--json", "--model", model, "--sandbox", permissionMode, "-c", `model_reasoning_effort="${effort}"`,
        "-c", 'service_tier="default"', "-c", "sandbox_workspace_write.network_access=false", "resume", session, "-",
      ];
      const expectedFiles = claude ? {
        "mcp.json": '{"mcpServers":{}}',
        "settings.json": '{"disableAllHooks":true,"env":{"CLAUDE_CODE_DISABLE_FAST_MODE":"1"}}',
      } : {
        "config.toml": `model = "${model}"
model_reasoning_effort = "${effort}"
sandbox_mode = "${permissionMode}"
service_tier = "default"
approval_policy = "never"
[features]
hooks = false
[projects."/cli-home"]
trust_level = "untrusted"
[projects."/work"]
trust_level = "untrusted"
`,
      };
      Object.assign(expectedEnv, claude
        ? { CLAUDE_CONFIG_DIR: "/cli-home", CLAUDE_CODE_DISABLE_FAST_MODE: "1" }
        : { CODEX_HOME: "/cli-home" });
      if (!isDeepStrictEqual(args, expectedArgs) || !isDeepStrictEqual(environment, expectedEnv) ||
          !isDeepStrictEqual(readdirSync(home).sort(), Object.keys(expectedFiles)) ||
          !Object.entries(expectedFiles).every(([name, contents]) => readFileSync(join(home, name), "utf8") === contents)) return;
      const sessionFlag = claude ? (job.session ? "--resume" : "--session-id") : "resume";
      const selected = args[args.indexOf(sessionFlag) + 1];
      if (selected !== session) return;
      if (job.key === "fixture:seal-changed") {
        const temporary = join(home, "replacement");
        writeFileSync(temporary, '{"disableAllHooks":false}', { mode: 0o400 });
        renameSync(temporary, join(home, "settings.json"));
      }
      if (job.key === "fixture:binary-changed") {
        const temporary = executable + ".replacement";
        writeFileSync(temporary, readFileSync(executable, "utf8") + "\n// Replacement fixture executable.\n", { mode: 0o700 });
        renameSync(temporary, executable);
      }
      return { session: selected, seal, effective: {
        provider, model: job.key === "fixture:mismatch" ? "unexpected-fixture-model" : model,
        effort, speed: "standard", permissionMode,
      } };
    };
    await supervise(config, job, { sandbox, verifyLaunch, fakeProvider, offlineCodexFixture: config.profile.provider === "codex" ? true : undefined });
  }
}
