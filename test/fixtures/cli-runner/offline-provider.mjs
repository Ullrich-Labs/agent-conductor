import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const fault = "recorded-codex";
const captureBodyBytes = 0;
const captureUnexpectedField = false;
if (Object.values(networkInterfaces()).flat().some(({ internal }) => !internal) ||
    existsSync("/scratch") || existsSync("/cli-home/auth.json") || existsSync("/cli-home/.credentials.json")) process.exit(2);

// These projected replies retain the pinned CLIs' wire fields and values. Session IDs are fixtures.
const session = "eb783142-425d-47d0-8847-fc992252a709";
const readOnly = existsSync("/cli-home/config.toml") &&
  readFileSync("/cli-home/config.toml", "utf8").includes('sandbox_mode = "read-only"');
const codexConfig = {
  model: "gpt-6.2-sol", model_reasoning_effort: "high", service_tier: "default",
  sandbox_mode: readOnly ? "read-only" : "workspace-write", profile: null, approval_policy: "never",
  sandbox_workspace_write: { network_access: false },
};
const rollout = "/cli-home/sessions/2026/01/01/rollout-2026-01-01T00-00-00-" + session + ".jsonl";
const thread = { id: session, cwd: "/work", path: rollout };
const resolved = {
  model: "gpt-6.2-sol", reasoningEffort: "high", serviceTier: "default", approvalPolicy: "never", cwd: "/work",
  sandbox: { type: readOnly ? "readOnly" : "workspaceWrite", networkAccess: false }, thread,
};
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const resumed = () => existsSync(rollout) && JSON.parse(readFileSync(rollout, "utf8")).id === session;
let started = false;
const rehearsal = existsSync("/cli-home/config.toml") &&
  readFileSync("/cli-home/config.toml", "utf8").includes('model_provider = "offline_rehearsal"');
let pending;

if (rehearsal && process.argv.includes("exec")) {
  if (!resumed() || process.argv[process.argv.indexOf("resume") + 1] !== session) process.exit(2);
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  const body = JSON.stringify({ model: "gpt-6.2-sol", stream: true, store: false, reasoning: { effort: "high" },
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: Buffer.concat(input).toString() }] }] });
  emit({ type: "thread.started", thread_id: session });
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: 36666, path: "/v1/responses", method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, resolve);
    req.once("error", reject);
    req.end(body);
  });
  if (response.statusCode !== 200) process.exit(2);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  const frames = Buffer.concat(chunks).toString().split("\n\n");
  const delta = frames.find((frame) => frame.startsWith("event: response.output_text.delta"));
  if (!delta || !frames.some((frame) => frame.startsWith("event: response.completed"))) process.exit(2);
  if (existsSync("/work/hold-completion")) {
    const end = Date.now() + 8_000;
    while (!existsSync("/work/release-completion")) {
      if (Date.now() >= end) process.exit(2);
      await delay(15);
    }
  }
  emit({ type: "turn.started" });
  emit({ type: "item.completed", item: { type: "agent_message", text: JSON.parse(delta.split("\ndata: ")[1]).delta } });
  emit({ type: "turn.completed" });
} else for await (const line of createInterface({ input: process.stdin })) {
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
      } else reply({ config: { ...codexConfig, ...(rehearsal && { model_provider: "offline_rehearsal" }) }, origins: {} });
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
        fault === "foreign-session" ? { ...resolved, thread: { ...thread, id: "ba783142-425d-47d0-8847-fc992252a709" } } :
          { ...resolved, ...(rehearsal && { modelProvider: "offline_rehearsal" }) });
      break;
    case "turn/start": {
      if (!rehearsal || !resumed() || request.params.threadId !== session || pending ||
          request.params.input[0].text !== "Reply with exactly READY.") process.exit(2);
      // Only the bridge's connection, established before the worker starts, may reach the receiver.
      const direct = await new Promise((resolve) => {
        const connection = createConnection("/offline-provider.sock");
        connection.once("connect", () => { connection.destroy(); resolve(true); });
        connection.once("error", () => resolve(false));
      });
      if (direct) process.exit(2);
      const wire = {
        model: "gpt-6.2-sol", stream: true, store: false, reasoning: { effort: "high" },
        input: [{ type: "message", role: "developer", content: [{ type: "input_text", text: "" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly READY." }] }],
        ...(captureUnexpectedField && { unrecognized_field_sentinel: true }),
      };
      wire.input[0].content[0].text = "a".repeat(Math.max(0, captureBodyBytes - Buffer.byteLength(JSON.stringify(wire))));
      const body = JSON.stringify(wire);
      pending = httpRequest({ host: "127.0.0.1", port: 36666, path: "/v1/responses", method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-fixture-private": "fixture-private-value" } });
      pending.on("error", () => {});
      pending.end(body);
      reply({ turn: { id: "one-turn", status: "inProgress" } });
      break;
    }
    case "turn/interrupt":
      if (!pending || request.params.threadId !== session || request.params.turnId !== "one-turn") process.exit(2);
      pending.destroy();
      reply({});
      emit({ method: "turn/completed", params: { threadId: session, turn: { id: "one-turn", status: "interrupted" } } });
      break;
    default:
      process.exit(2);
  }
}
