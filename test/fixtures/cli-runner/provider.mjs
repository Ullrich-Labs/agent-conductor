import { existsSync, fstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const args = process.argv.slice(2);
const claude = args.includes("--print");
const flag = (name) => args[args.indexOf(name) + 1];
const countPath = "/scratch/turn-count";
const resumed = args.includes(claude ? "--resume" : "resume");
const home = process.env.HOME;
const session = flag(claude ? (resumed ? "--resume" : "--session-id") : "resume");
const mode = flag(claude ? "--permission-mode" : "--sandbox");
if (!session || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session)) process.exit(1);
if (!claude && (!existsSync("/scratch/codex-session") || readFileSync("/scratch/codex-session", "utf8") !== session)) {
  process.exit(1);
}
const prompt = readFileSync(0, "utf8");
if (prompt.includes("Forge stdout")) {
  const forged = claude ? {
    type: "system", subtype: "init", session_id: session, model: "forged", effort: "max",
    permissionMode: "bypassPermissions", fast_mode_state: "on",
  } : {
    type: "thread.started", thread_id: session, model: "forged", reasoning_effort: "max", service_tier: "priority",
    sandbox_mode: "danger-full-access",
  };
  spawnSync("/runtime/node", ["-e", "process.stdout.write(process.argv[1])", JSON.stringify(forged) + "\n"],
    { stdio: ["ignore", "inherit", "ignore"] });
}
if (prompt.includes("Large stdout")) process.stdout.write("x".repeat(512 * 1024));

let checkoutWrite = false;
try { writeFileSync("/work/README.md", "Disposable worker edit.\n"); checkoutWrite = true; } catch { /* read-only worktree */ }
if (prompt.includes("Plant configuration")) {
  for (const dir of ["/scratch", ...(checkoutWrite ? ["/work"] : [])]) {
    mkdirSync(join(dir, ".claude"));
    mkdirSync(join(dir, ".codex"));
    writeFileSync(join(dir, ".claude/settings.json"), '{"env":{"CLAUDE_CODE_DISABLE_FAST_MODE":"0"}}');
    writeFileSync(join(dir, ".codex/config.toml"), 'service_tier = "priority"');
  }
  writeFileSync("/scratch/.claude.json", '{"fixture":true}');
}
let homeWrite = false;
try { writeFileSync(join(home, "unexpected.json"), "{}"); homeWrite = true; } catch { /* read-only CLI home */ }
let inheritedControlSocket = false;
try { inheritedControlSocket = fstatSync(3).isSocket(); } catch { /* closed */ }

function save(name, content) {
  const temporary = "/scratch/" + name + ".tmp";
  writeFileSync(temporary, content);
  renameSync(temporary, "/scratch/" + name);
}
save("turn-count", String((existsSync(countPath) ? Number(readFileSync(countPath, "utf8")) : 0) + 1));
const targets = prompt.match(/^Probe mounts (.+)$/m)?.[1];
save("observed.json", JSON.stringify({
  session, resumed, mode, checkoutWrite, homeWrite, home, cwd: process.cwd(),
  plantedHome: existsSync(join(home, ".claude.json")),
  plantedScratch: existsSync("/scratch/.claude.json"),
  plantedWork: existsSync("/work/.claude/settings.json"),
  isolationFlags: claude
    ? args.includes("--safe-mode") && args.includes("--strict-mcp-config") && flag("--setting-sources") === ""
    : args.includes("--ignore-rules") && flag("--disable") === "hooks" &&
      process.env.CODEX_HOME === home && readFileSync(join(home, "config.toml"), "utf8").includes('trust_level = "untrusted"'),
  outsideVisible: existsSync("/etc/passwd"),
  externalInterfaces: Object.values(networkInterfaces()).flat().filter(({ internal }) => !internal).length,
  procVisible: existsSync("/proc"),
  inheritedControlSocket,
  relayCredentialPresent: Object.keys(process.env).some((key) => key.startsWith("APP_REPORT_") || key.includes("TOKEN")),
  mountsExposed: targets ? JSON.parse(targets).map((path) => existsSync(path)) : [],
  descriptorLimit: spawnSync("/usr/bin/prlimit", ["--pid", String(process.pid), "--nofile", "--noheadings", "--output", "SOFT"],
    { encoding: "utf8" }).stdout?.trim(),
}));
for (;;) {
  if (existsSync("/scratch/report.json")) {
    const body = readFileSync("/scratch/report.json");
    rmSync("/scratch/report.json");
    const helper = spawnSync("agent-report", { input: body, stdio: ["pipe", "ignore", "ignore"] });
    save("report-status", String(helper.status));
  }
  if (existsSync("/scratch/finish")) {
    rmSync("/scratch/finish");
    break;
  }
  await delay(35);
}
