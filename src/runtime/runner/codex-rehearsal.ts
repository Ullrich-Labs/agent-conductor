import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cliRecord } from "../cli-config.ts";
import { cliCommand } from "../cli-ssh.ts";
import { type RunnerConfig, revision } from "./journal.ts";
import { prepareCodexProvisioning } from "./launch.ts";
import { provisionCodexSession, rehearseNativeCodex } from "./native.ts";
import { REHEARSAL_PROMPT } from "./rehearsal-transport.ts";
import { rehearsalReceiver, type RehearsalRequestEvidence } from "./rehearsal-request.ts";

// The old 256 KiB capture budget was for fake-only observation outside D-021.
// This entry point now uses the same 65,536-byte validation as the SSH rehearsal.
const LEGACY_FIXTURE_LIMIT = 8192;

function captureShape(body: Record<string, unknown>) {
  // This is the projected body. Its field names and protocol tags already passed the shared allowlists.
  const items = (body.input as unknown[]).map((value) => {
    const item = cliRecord(value)!;
    const content = Array.isArray(item.content) ? item.content.map(cliRecord) : [];
    const tools = Array.isArray(item.tools) ? item.tools.map(cliRecord) : [];
    return {
      fields: Object.keys(item).sort(), type: item.type, role: item.role,
      contentTypes: [...new Set(content.map((part) => part?.type))],
      textBytes: content.reduce((bytes, part) => bytes + (typeof part?.text === "string" ? Buffer.byteLength(part.text) : 0), 0),
      toolCount: tools.length, toolTypes: [...new Set(tools.map((tool) => tool?.type))],
    };
  });
  return { shape: "array", items };
}

/** Local operator entry point. It owns the fake receiver and has no upstream or reporting route. */
export async function rehearseCodex(config: RunnerConfig) {
  if (config.profile.provider !== "codex" || config.profile.model !== "gpt-6.2-sol" ||
      config.profile.effort !== "high" || config.offlineCodexRehearsal || config.reportOrigin ||
      existsSync(join(config.state, "journal.db"))) {
    throw new Error("Expected a disposable offline Codex rehearsal configuration.");
  }
  const root = mkdtempSync(join(config.state, "rehearsal-"));
  const socket = join(root, "provider.sock");
  const signal = AbortSignal.timeout(20_000);
  type Capture = RehearsalRequestEvidence & { input: ReturnType<typeof captureShape> };
  let captured!: (request: Capture) => void;
  const requested = new Promise<Capture>((resolve) => { captured = resolve; });
  let closed!: () => void;
  const disconnected = new Promise<void>((resolve) => { closed = resolve; });
  const rejected = new AbortController();
  const server = rehearsalReceiver(({ evidence, body }, res) => {
    res.once("close", closed);
    captured({ ...evidence, input: captureShape(body) });
  }, () => rejected.abort());
  try {
    const reference = revision();
    const expected = { provider: "codex", model: config.profile.model, effort: config.profile.effort,
      permissionMode: "workspace-write", speed: "standard" } as const;
    const draft = prepareCodexProvisioning(config.executable, {
      reference, key: "rehearsal", command: cliCommand(expected, REHEARSAL_PROMPT, false),
    }, join(root, "config"), true);
    const provisioned = await provisionCodexSession(draft, root, signal);
    if (!provisioned) throw new Error("Unconfirmed rehearsal provisioning.");
    server.listen(socket);
    await once(server, "listening", { signal });
    const runSignal = AbortSignal.any([signal, rejected.signal, AbortSignal.timeout(10_000)]);
    const copy = mkdtempSync(join(root, "turn-"));
    const result = await rehearseNativeCodex(provisioned.launch, copy, {
      socket, requested, disconnected, signal: runSignal,
    }, runSignal);
    if (!result) throw new Error("Unconfirmed rehearsal turn.");
    const request = await requested;
    return {
      session: { id: result.session, rollout: result.history, digest: provisioned.launch.nativeStore?.contents },
      request: { ...request, exceedsFixtureLimit: request.bodyBytes > LEGACY_FIXTURE_LIMIT }, cancelled: true, exited: true,
    };
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  }
}
