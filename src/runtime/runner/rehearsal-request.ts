import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { RequestError } from "../../auth/http.ts";
import { cliRecord } from "../cli-config.ts";
import { REHEARSAL_PEER_HEADER, REHEARSAL_PROMPT, REHEARSAL_ROUTE } from "./rehearsal-transport.ts";

export const REHEARSAL_BODY_LIMIT = 65_536;
const HEADER_NAMES = new Set([
  "accept", "accept-encoding", "authorization", "chatgpt-account-id", "connection", "content-length",
  "content-type", "cookie", "host", "originator", "session-id", "thread-id", "transfer-encoding", "user-agent",
  "x-client-request-id", "x-codex-beta-features", "x-codex-exclude", "x-codex-exclude-stream-fields",
  "x-codex-turn-metadata", "x-codex-window-id", "x-openai-internal-codex-responses-lite",
]);
type Projector = (value: unknown) => unknown;
type Fields = Record<string, Projector>;

class UnrecognizedFields extends RequestError {
  readonly count: number;

  constructor(count: number) {
    super(400);
    this.count = count;
  }
}

function invalid(): never {
  throw new RequestError(400);
}

function projectAll<T, U>(items: readonly T[], project: (item: T) => U, unknown = 0): U[] {
  const projected: U[] = [];
  let malformed = false;
  // Visit siblings even when one fails so the rejection reports the whole count.
  for (const item of items) {
    try {
      projected.push(project(item));
    } catch (error) {
      if (error instanceof UnrecognizedFields) unknown += error.count;
      else if (error instanceof RequestError && error.status === 400) malformed = true;
      else throw error;
    }
  }
  if (unknown) throw new UnrecognizedFields(unknown);
  if (malformed) return invalid();
  return projected;
}

function recognizedFields(record: Record<string, unknown>, recognizes: (name: string) => boolean,
  project: (name: string, value: unknown) => unknown) {
  const entries = Object.entries(record);
  const known = entries.filter(([name]) => recognizes(name));
  return Object.fromEntries(projectAll(known, ([name, value]) => [name, project(name, value)], entries.length - known.length));
}

function fields(value: unknown, spec: Fields, required: readonly string[] = []) {
  const record = cliRecord(value);
  if (!record) return invalid();
  const projected = recognizedFields(record, (name) => Object.hasOwn(spec, name), (name, item) => spec[name](item));
  if (required.some((key) => !Object.hasOwn(record, key))) return invalid();
  return projected;
}

function literal<T>(...values: T[]) {
  return (value: unknown) => values.find((candidate) => candidate === value) ?? invalid();
}
const text = (value: unknown) => typeof value === "string" ? value : invalid();
const flag = (value: unknown) => typeof value === "boolean" ? value : invalid();
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
function list<T>(value: unknown, project: (item: unknown) => T): T[] {
  return Array.isArray(value) ? projectAll(value, project) : invalid();
}

const PARAMETERS = new Set([
  "cell_id", "description", "duration_ms", "header", "id", "label", "max_tokens", "message", "options", "question",
  "questions", "terminate", "title", "yield_time_ms",
]);

function schema(value: unknown, depth = 0): unknown {
  if (depth >= 12) return invalid();
  const projected = fields(value, {
    type: literal("number", "string", "array", "boolean", "object"),
    description: text, minItems: count, additionalProperties: literal(false),
    items: (item) => schema(item, depth + 1),
    required: (items) => list(items, (item) => {
      const name = text(item);
      return PARAMETERS.has(name) ? name : invalid();
    }),
    properties: (value) => {
      const record = cliRecord(value);
      if (!record) return invalid();
      return recognizedFields(record, (name) => PARAMETERS.has(name), (_name, item) => schema(item, depth + 1));
    },
  });
  if (!projected.type) return invalid();
  return projected;
}

function tool(value: unknown) {
  const identity = { name: text, description: text };
  switch (cliRecord(value)?.type) {
    case "custom": {
      const grammar = (value: unknown) => fields(value, {
        type: literal("grammar"), syntax: literal("lark"), definition: text,
      }, ["type", "syntax", "definition"]);
      return fields(value, { ...identity, type: literal("custom"), format: grammar }, ["name", "description", "format"]);
    }
    case "function":
      return fields(value, { ...identity, type: literal("function"), strict: flag, parameters: schema },
        ["name", "description", "strict", "parameters"]);
    default:
      return invalid();
  }
}

function inputItem(value: unknown) {
  const record = cliRecord(value);
  if (record?.type === "additional_tools") {
    const namespace = (value: unknown) => fields(value, {
      type: literal("namespace"), name: text, description: text, tools: (tools) => list(tools, tool),
    }, ["type", "name", "description", "tools"]);
    const item = fields(record, {
      type: literal("additional_tools"), id: text, role: literal("developer"), tools: (tools) => list(tools, namespace),
    });
    if (item.role !== "developer" || !Array.isArray(item.tools)) return invalid();
    return item;
  }
  const item = fields(value, {
    type: literal("message"), id: text, role: literal("developer", "user"), content: (content) => list(content, (value) => {
      const part = fields(value, { type: literal("input_text"), text });
      if (part.type !== "input_text" || typeof part.text !== "string") return invalid();
      return part;
    }),
  });
  if (item.type !== "message" || !item.role || !Array.isArray(item.content) || !item.content.length) return invalid();
  return item;
}

function projectBody(value: unknown) {
  const metadata = (value: unknown) => fields(value, {
    session_id: text, "x-codex-installation-id": text, turn_id: text, "x-codex-window-id": text,
    "x-codex-turn-metadata": text, root_turn_id: text, thread_id: text,
  });
  const reasoning = (value: unknown) => fields(value, { effort: literal("high"), context: literal("all_turns") });
  const body = fields(value, {
    model: literal("gpt-6.2-sol"), stream: literal(true), store: literal(false), reasoning, client_metadata: metadata,
    include: (items) => list(items, literal("reasoning.encrypted_content")), input: (items) => list(items, inputItem),
    parallel_tool_calls: literal(false), prompt_cache_key: text, tool_choice: literal("auto"),
    text: (value) => fields(value, { verbosity: literal("low") }),
  });
  const last = Array.isArray(body.input) && cliRecord(body.input.at(-1));
  const prompt = last && Array.isArray(last.content) && cliRecord(last.content.at(-1))?.text;
  if (body.model !== "gpt-6.2-sol" || body.stream !== true || body.store !== false ||
      cliRecord(body.reasoning)?.effort !== "high" || !last || last.role !== "user" || prompt !== REHEARSAL_PROMPT) return invalid();
  return body;
}

async function parseRequest(req: IncomingMessage) {
  if (req.method !== "POST" || req.url !== REHEARSAL_ROUTE) throw new RequestError(404);
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
    throw new RequestError(415);
  }
  const proof = req.headersDistinct[REHEARSAL_PEER_HEADER];
  const sender = /^([1-9][0-9]{0,9}) (native|fixture)$/.exec(proof?.[0] ?? "");
  if (!sender || Number(sender[1]) <= 1 || proof?.length !== 1) throw new RequestError(403);
  if (Number(req.headers["content-length"]) > REHEARSAL_BODY_LIMIT) throw new RequestError(413);
  const chunks: Buffer[] = [];
  let bodyBytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bodyBytes += chunk.length;
    if (bodyBytes > REHEARSAL_BODY_LIMIT) throw new RequestError(413);
    chunks.push(chunk);
  }
  const body = projectBody(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
  const payload = JSON.stringify(body);
  const payloadBytes = Buffer.byteLength(payload);
  if (payloadBytes > REHEARSAL_BODY_LIMIT) throw new RequestError(413);
  const names = Object.keys(req.headers).filter((name) => name !== REHEARSAL_PEER_HEADER);
  const headerNames = names.filter((name) => HEADER_NAMES.has(name)).sort();
  return {
    payload, body,
    evidence: {
      method: "POST", path: REHEARSAL_ROUTE, bodyBytes, payloadBytes, senderPid: Number(sender[1]),
      senderExecutable: sender[2], inputItems: (body.input as unknown[]).length,
      headerNames, unknownHeaderCount: names.length - headerNames.length,
      fields: Object.keys(body).sort(), unknownFieldCount: 0,
    },
  };
}

export type AcceptedRehearsalRequest = Awaited<ReturnType<typeof parseRequest>>;
export type RehearsalRequestEvidence = AcceptedRehearsalRequest["evidence"];

/** The trial brokers share this request and connection policy. */
export function rehearsalReceiver(
  receive: (request: AcceptedRehearsalRequest, res: ServerResponse) => void | Promise<void>,
  rejected?: () => void,
  idleTimeoutMs = 5000,
) {
  let attempted = false;
  const server = createServer({ requestTimeout: 4000, headersTimeout: 4000 }, async (req, res) => {
    if (attempted) return void res.writeHead(409, { connection: "close" }).end();
    attempted = true;
    try {
      await receive(await parseRequest(req), res);
    } catch (error) {
      req.resume();
      if (res.destroyed) return;
      if (error instanceof UnrecognizedFields) {
        res.writeHead(400, { connection: "close", "content-type": "application/json" })
          .end(JSON.stringify({ unknownFieldCount: error.count }));
      } else {
        res.writeHead(error instanceof RequestError ? error.status : 400, { connection: "close" }).end();
      }
      rejected?.();
    }
  });
  server.maxConnections = 1;
  server.maxRequestsPerSocket = 1;
  server.once("connection", (bridge) => {
    server.close();
    bridge.write("R");
  });
  server.on("connect", (_req, connection) => connection.destroy());
  server.on("upgrade", (_req, connection) => connection.destroy());
  server.setTimeout(idleTimeoutMs, (socket) => socket.destroy());
  return server;
}
