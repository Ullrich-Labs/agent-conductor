import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline";

const fault = "recorded-codex";
if (Object.values(networkInterfaces()).flat().some(({ internal }) => !internal) ||
    existsSync("/scratch") || existsSync("/cli-home/auth.json") || existsSync("/cli-home/.credentials.json")) process.exit(2);

// These projected replies retain the pinned CLIs' wire fields and values. Session IDs are fixtures.
const session = "eb783142-425d-47d0-8847-fc992252a709";
const codexConfig = {
  model: "gpt-6.2-sol", model_reasoning_effort: "high", service_tier: "default",
  sandbox_mode: "workspace-write", profile: null, approval_policy: "never",
  sandbox_workspace_write: { network_access: false },
};
const rollout = "/cli-home/sessions/2026/01/01/rollout-2026-01-01T00-00-00-" + session + ".jsonl";
const thread = { id: session, cwd: "/work", path: rollout };
const resolved = {
  model: "gpt-6.2-sol", reasoningEffort: "high", serviceTier: "default", approvalPolicy: "never", cwd: "/work",
  sandbox: { type: "workspaceWrite", networkAccess: false }, thread,
};
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const resumed = () => existsSync(rollout) && JSON.parse(readFileSync(rollout, "utf8")).id === session;
let started = false;

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (line.includes("must never reach offline CLI")) process.exit(2);
  if (request.type === "control_request") {
    const argv = process.argv.slice(2);
    const id = argv[argv.indexOf("--session-id") + 1];
    if (!argv.includes("--input-format") || !readFileSync("/cli-home/settings.json", "utf8").includes("disableAllHooks")) process.exit(2);
    emit({ type: "system", subtype: "init", session_id: id, model: "claude-opus-5-5", effort: "medium" });
    emit({ type: "system", subtype: "ui_invalidate", session_id: id, event: "mode_changed" });
    const sdkReply = { claude_code_version: "2.1.339", current_permission_mode: "plan", fast_mode_state: "off",
      fast_mode_disabled_reason: "disabled_by_env", session_state: "idle" };
    const sdkResponse = (response) => emit({ type: "control_response",
      response: { subtype: "success", request_id: request.request_id, response } });
    sdkResponse(sdkReply);
    if (fault === "claude-conflicting-reply") sdkResponse({ ...sdkReply, current_permission_mode: "acceptEdits" });
    continue;
  }
  const reply = (result) => emit({ jsonrpc: "2.0", id: request.id, result });
  switch (request.method) {
    case "initialize":
      reply({ userAgent: "offline-verifier/0.174.0 (fixture)", codexHome: "/cli-home", platformFamily: "unix", platformOs: "linux" });
      break;
    case "initialized":
      break;
    case "config/read":
      if (!readFileSync("/cli-home/config.toml", "utf8").includes('model = "gpt-6.2-sol"') ||
          !process.argv.includes('model_reasoning_effort="high"')) process.exit(2);
      if (fault === "forged-notification") {
        emit({ jsonrpc: "2.0", method: "config/forged", params: { config: codexConfig } });
        reply({ config: { ...codexConfig, model_reasoning_effort: null }, origins: {} });
      } else if (fault === "conflicting-reply") {
        reply({ config: codexConfig, origins: {} });
        reply({ config: { ...codexConfig, model_reasoning_effort: "low" }, origins: {} });
      } else if (fault === "duplicate-field") {
        const valid = JSON.stringify({ id: request.id, result: { config: codexConfig, origins: {} } });
        process.stdout.write(valid.replace('"model_reasoning_effort":', '"model_reasoning_effort":"low","model_reasoning_effort":') + "\n");
      } else reply({ config: codexConfig, origins: {} });
      break;
    case "thread/start":
      started = true;
      reply(resolved);
      break;
    case "thread/name/set":
      if (!started || request.params.threadId !== session) process.exit(2);
      mkdirSync("/cli-home/sessions/2026/01/01", { recursive: true });
      writeFileSync(rollout, JSON.stringify({ id: session, cwd: "/work" }) + "\n");
      mkdirSync("/cli-home/skills/.system", { recursive: true });
      writeFileSync("/cli-home/skills/.system/SKILL.md", "Generated cache fixture.");
      reply({});
      break;
    case "thread/read":
      reply(resumed() ? { thread } : { thread: null });
      break;
    case "thread/resume":
      if (!resumed() || request.params.threadId !== session) process.exit(2);
      reply(fault === "missing-effort" ? { ...resolved, reasoningEffort: null } :
        fault === "foreign-session" ? { ...resolved, thread: { ...thread, id: "ba783142-425d-47d0-8847-fc992252a709" } } : resolved);
      break;
    default:
      process.exit(2);
  }
}
