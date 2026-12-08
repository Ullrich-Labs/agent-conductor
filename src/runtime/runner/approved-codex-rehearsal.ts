import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { cliRecord } from "../cli-config.ts";
import { rehearsalReceiver, type RehearsalRequestEvidence } from "./rehearsal-request.ts";

const REPLY = "READY";

function fakeResponse(payload: string): string {
  const model: unknown = JSON.parse(payload).model;
  const item = { id: "msg_offline", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: REPLY, annotations: [] }] };
  const response = { id: "resp_offline", object: "response", model, status: "completed", output: [item] };
  return [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: REPLY },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("");
}

/** The fake consumes the validated body in process. */
export function approvedCodexRehearsalProvider() {
  let request: RehearsalRequestEvidence | undefined;
  const server = rehearsalReceiver((accepted, res) => {
    const result = fakeResponse(accepted.payload);
    request = accepted.evidence;
    res.writeHead(200, { "content-type": "text/event-stream", "content-length": Buffer.byteLength(result),
      connection: "close" }).end(result);
  });
  return { server, request: () => request };
}

/** Verify the selected rollout and actual Agent Message on Codex's exec JSON channel. */
export async function readRehearsalReply(stdout: Readable, session: string, stop: () => void) {
  let bytes = 0;
  stdout.on("data", (chunk: Buffer) => { if ((bytes += chunk.length) > 128 * 1024) stop(); });
  let started = false;
  let turning = false;
  let replied = false;
  let completed = false;
  let codeModeUnavailable = false;
  try {
    for await (const line of createInterface({ input: stdout, crlfDelay: Infinity })) {
      const event = cliRecord(JSON.parse(line));
      if (event?.type === "thread.started") {
        if (started || event.thread_id !== session) return;
        started = true;
      }
      if (event?.type === "turn.started") {
        if (!started || turning) return;
        turning = true;
      }
      if (event?.type === "item.completed") {
        const item = cliRecord(event.item);
        // The isolated install omits the optional Code Mode helper. Codex emits
        // this warning before the turn and explicitly disables that tool host.
        if (started && !turning && item?.type === "error" && typeof item.message === "string" &&
            item.message.startsWith("Code Mode is unavailable because failed to spawn code-mode host ") &&
            item.message.includes("Code mode will fail closed;")) {
          codeModeUnavailable = true;
          continue;
        }
        if (!turning || completed || replied || item?.type !== "agent_message" || item.text !== REPLY) return;
        replied = true;
      }
      if (event?.type === "turn.completed") {
        if (!replied || completed) return;
        completed = true;
      }
      if (event?.type === "error" || event?.type === "turn.failed") return;
    }
    if (completed && bytes <= 128 * 1024) return { text: REPLY, codeModeUnavailable };
  } catch {
    return;
  }
}
