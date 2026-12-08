import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";

const [executable, ...args] = process.argv.slice(1);
const provider = basename(executable);
const flag = (name) => args[args.indexOf(name) + 1];
const option = (name) => args.find((arg) => arg.startsWith(name + "="))?.split("=")[1];
let stdin = "";
for await (const chunk of process.stdin.setEncoding("utf8")) stdin += chunk;

const claude = provider === "claude";
const effective = {
  provider,
  model: flag("--model"),
  effort: claude ? flag("--effort") : JSON.parse(option("model_reasoning_effort")),
  speed: (claude ? process.env.CLAUDE_CODE_DISABLE_FAST_MODE === "1" : option("service_tier") === '"default"') ? "standard" : "fast",
  permissionMode: flag(claude ? "--permission-mode" : "--sandbox"),
};
process.stdout.write(JSON.stringify({ session: randomUUID(), effective, args, stdin, env: process.env, cwd: process.cwd() }) + "\n");
process.on("message", (body) => {
  const helper = spawn("agent-report", [], { stdio: ["pipe", "pipe", "ignore"] });
  let status = "";
  helper.stdout.setEncoding("utf8").on("data", (chunk) => { status += chunk; });
  helper.on("close", () => process.send(Number(status)));
  helper.stdin.end(JSON.stringify(body));
});
process.on("disconnect", () => process.exit(0));
