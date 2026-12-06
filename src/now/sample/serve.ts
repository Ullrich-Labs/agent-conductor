// Sample mode: serves the Now screen on sample data, so the owner can look at it before the real
// server (task 9) exists. One Node process, node:http, snapshot over HTTP, changes as server-sent
// events, following docs/design/now-screen-data.md sections 1 and 3. Run: npm run dev:sample
//
// Not for production: no sign-in, binds to 127.0.0.1, and the replies to posts are scripted.

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { OPEN_RUN_STATES, type StreamMessage } from "../contract.ts";
import { healthDegraded, runOverdue, waitLonger, workFinishes } from "./fixtures.ts";
import { FIXED_CLOCK, SCENARIOS, type ScenarioName } from "./scenarios.ts";
import { ScriptedServer, waitingOnFor, type WCard, type World } from "./world.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const staticDir = join(root, "src", "web", "static");
const distDir = join(root, "dist");
const brand = JSON.parse(readFileSync(join(root, "config", "brand.json"), "utf8")) as { name: string };
const port = Number(process.env.PORT ?? 4317);
const host = "127.0.0.1";
const BEAT_MS = 15_000;
const STEP_MS = 9_000;
const startedAt = Date.now();
const scenarioNames = Object.keys(SCENARIOS) as ScenarioName[];

/** Sample time: starts at the fixed clock and runs at real speed. */
const sampleNow = () => FIXED_CLOCK + (Date.now() - startedAt);

interface Session {
  name: ScenarioName;
  server: ScriptedServer;
  streams: Set<ServerResponse>;
  bootNo: number;
  step: number;
}

const sessions = new Map<ScenarioName, Session>();

function session(name: ScenarioName): Session {
  let s = sessions.get(name);
  if (!s) {
    s = { name, server: new ScriptedServer(SCENARIOS[name](sampleNow(), `sample-${name}-1`)), streams: new Set(), bootNo: 1, step: 0 };
    sessions.set(name, s);
  }
  s.server.world.now = sampleNow();
  return s;
}

function send(res: ServerResponse, message: StreamMessage): void {
  res.write(`data: ${JSON.stringify(message)}\n\n`);
}

function publish(s: Session, write: (w: World) => void): void {
  s.server.world.now = sampleNow();
  const message = s.server.change(write, 0);
  if (message) for (const res of s.streams) send(res, message);
}

/** A new boot: the server "restarts"; open streams get a reload (rule 6). */
function restart(s: Session): void {
  s.bootNo += 1;
  const boot = `sample-${s.name}-${s.bootNo}`;
  s.server = new ScriptedServer(SCENARIOS[s.name](sampleNow(), boot));
  s.step = 0;
  for (const res of s.streams) { send(res, { type: "reload", boot }); res.end(); }
  s.streams.clear();
}

// ---- The scripted live day (scenario "normal" only) ----------------------------------------------

const card = (w: World, id: number) => w.cards.find((c) => c.id === id)!;
const nextActivityId = (w: World) => Math.max(0, ...w.activity.map((a) => a.id)) + 1;
const note = (w: World, cardId: number | null, text: string) => w.activity.push({ id: nextActivityId(w), at: w.now, cardId, text });

const script: ((w: World) => void)[] = [
  (w) => { // #437 starts running
    const c = card(w, 114);
    const run = c.runs[0];
    run.state = "running";
    run.startedAt = w.now;
    c.past.push([c.stage, waitingOnFor(c.reason), c.since]);
    c.reason = "agent_working";
    c.since = w.now;
    note(w, 114, "#437 work started on vm-1");
  },
  workFinishes,
  healthDegraded,
  runOverdue,
  (w) => { w.runtimes = [{ name: "T3 Code", state: "connected", checkedAt: w.now }]; note(w, null, "T3 Code connected again"); },
  waitLonger,
];

function scriptStep(): void {
  const s = sessions.get("normal");
  if (!s || s.streams.size === 0) return;
  if (s.step >= script.length) return restart(s);
  publish(s, script[s.step]);
  s.step += 1;
}

// ---- Scripted replies to posts ---------------------------------------------------------------------

function settleCard(w: World, c: WCard, optionId: string): void {
  if (w.needs.some((n) => n.cardId === c.id)) return;
  c.past.push([c.stage, waitingOnFor(c.reason), c.since]);
  c.since = w.now;
  c.line = null;
  const open = c.runs.find((r) => OPEN_RUN_STATES.includes(r.state));
  if (optionId === "drop") {
    for (const r of c.runs) if (OPEN_RUN_STATES.includes(r.state)) { r.state = "cancelled"; r.endedAt = w.now; r.deadlineAt = null; }
    c.stage = "dropped";
    c.closedAt = w.now;
    c.hold = "none";
    c.reason = "none";
    c.past = c.past.slice();
    if (c.batch) c.batch.state = "finished";
  } else if (optionId === "hold" || optionId === "cancel_hold") {
    c.hold = "blocked";
    c.holdReason = "held by you";
    c.reason = "held";
  } else {
    c.hold = "none";
    c.reason = open === undefined ? "no_free_slot"
      : open.cancelRequestedAt !== null ? "cancel_pending" : open.state === "unknown" ? "run_unclear"
        : open.state === "running" ? "agent_working" : "run_starting";
    c.waitText = open === undefined ? "Waits for a free slot (scripted reply in sample mode)." : null;
  }
}

function decide(s: Session, needId: number, optionId: string): number {
  const need = s.server.world.needs.find((n) => n.id === needId);
  if (!need) return 404;
  const option = s.server.snapshot().needs.find((n) => n.id === needId)!.options.find((o) => o.id === optionId);
  if (!option || option.kind !== "decide") return 400;
  setTimeout(() => publish(s, (w) => {
    w.needs = w.needs.filter((n) => n.id !== needId);
    if (need.cardId !== null) {
      const c = card(w, need.cardId);
      settleCard(w, c, optionId);
      note(w, c.id, `#${c.number} you chose: ${option.label.toLowerCase()}`);
    } else {
      note(w, null, `You chose: ${option.label.toLowerCase()}`);
    }
  }), 600);
  return 202;
}

function command(s: Session, batchId: number, name: string, cardId: number | undefined): number {
  const batch = s.server.world.batches.find((b) => b.id === batchId);
  if (!batch) return 404;
  const allowedByState: Record<string, string[]> = { draft: ["start"], running: ["pause", "stop"], paused: ["resume", "stop"], done: [], stopped: [] };
  const allowed = allowedByState[batch.state];
  if (name === "remove") {
    const c = s.server.world.cards.find((x) => x.id === cardId && x.batch?.id === batchId && x.batch.state === "queued");
    if (!c) return 409;
  } else if (!allowed.includes(name)) {
    return 409;
  }
  setTimeout(() => publish(s, (w) => {
    const b = w.batches.find((x) => x.id === batchId)!;
    if (name === "remove") {
      const c = card(w, cardId!);
      c.batch!.state = "removed";
      note(w, c.id, `#${c.number} removed from ${b.name}`);
      return;
    }
    if (name === "start") { b.state = "running"; b.startedAt = w.now; }
    if (name === "pause") b.state = "paused";
    if (name === "resume") b.state = "running";
    if (name === "stop") {
      b.state = "stopped";
      b.finishedAt = w.now;
      for (const c of w.cards) if (c.batch?.id === batchId && c.batch.state === "queued") c.batch.state = "removed";
    }
    note(w, null, `${b.name}: ${name} by you`);
  }), 600);
  return 202;
}

// ---- HTTP ------------------------------------------------------------------------------------------

const TYPES: Record<string, string> = { ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8" };

function reply(res: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
  res.writeHead(status, {
    "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  res.end(body);
}

function serveFile(res: ServerResponse, base: string, relative: string, allowed: string[]): void {
  const path = normalize(join(base, relative));
  if (!path.startsWith(base + sep) || !allowed.includes(extname(path))) return reply(res, 404, "Not found");
  try {
    reply(res, 200, readFileSync(path, "utf8"), TYPES[extname(path)]);
  } catch {
    reply(res, 404, relative.endsWith(".js") ? "Not found. Run npm run build first." : "Not found");
  }
}

function page(): string {
  const html = readFileSync(join(staticDir, "index.html"), "utf8");
  const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return html
    .replace("%APP_NAME%", esc(brand.name))
    .replace("%APP_TITLE%", `${esc(brand.name)} · Now · sample data`)
    .replace("%APP_META%", `<meta name="app-sample-scenarios" content="${scenarioNames.join(",")}">`);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) return null;
  }
  try { return JSON.parse(body) as Record<string, unknown>; } catch { return null; }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "file:///");
  const asked = url.searchParams.get("scenario") ?? "normal";
  const name: ScenarioName = scenarioNames.includes(asked as ScenarioName) ? asked as ScenarioName : "normal";
  const path = url.pathname;

  if (req.method === "GET" && path === "/") return reply(res, 200, page(), TYPES[".html"]);
  if (req.method === "GET" && path.startsWith("/static/")) return serveFile(res, staticDir, path.slice(8), [".css"]);
  if (req.method === "GET" && /^\/app\/(web|now)\//.test(path)) return serveFile(res, distDir, path.slice(5), [".js"]);
  if (req.method === "GET" && path === "/api/now") {
    return reply(res, 200, JSON.stringify(session(name).server.snapshot()), "application/json");
  }
  if (req.method === "GET" && path === "/api/now/stream") {
    const s = session(name);
    const boot = url.searchParams.get("boot") ?? "";
    const after = Number(url.searchParams.get("after"));
    const access = url.searchParams.get("access") ?? "";
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const missed = Number.isInteger(after) ? s.server.replay(boot, after) : null;
    if (missed === null || access !== s.server.snapshot().viewer.access) {
      send(res, { type: "reload", boot: s.server.world.boot });
      return res.end();
    }
    res.write(": sample mode\n\n");
    for (const message of missed) send(res, message);
    s.streams.add(res);
    req.on("close", () => s.streams.delete(res));
    return;
  }
  const decideMatch = /^\/api\/needs\/(\d+)\/decide$/.exec(path);
  const commandMatch = /^\/api\/batches\/(\d+)\/command$/.exec(path);
  if (req.method === "POST" && (decideMatch || commandMatch)) {
    const s = session(name);
    if (s.server.world.role === "viewer") return reply(res, 403, "Viewers can look but not act.");
    const body = await readJson(req);
    if (!body) return reply(res, 400, "Expected a JSON body.");
    const status = decideMatch
      ? decide(s, Number(decideMatch[1]), String(body.optionId ?? ""))
      : command(s, Number(commandMatch![1]), String(body.command ?? ""), typeof body.cardId === "number" ? body.cardId : undefined);
    return reply(res, status, status === 202 ? "Accepted" : "Not possible in this state");
  }
  if (req.method === "GET" && path.startsWith("/sample/agent/")) {
    return reply(res, 200, `<!doctype html><meta charset="utf-8"><title>Agent thread</title><body style="font:14px system-ui;padding:24px">
<p>Sample mode: this would open the agent thread of run ${Number(path.split("/").pop())} in the agent tool.</p></body>`, TYPES[".html"]);
  }
  if (req.method === "GET" && path === "/settings") {
    return reply(res, 200, `<!doctype html><meta charset="utf-8"><title>Settings</title><body style="font:14px system-ui;padding:24px">
<p>Settings are not part of this sample. <a href="/">Back to Now</a></p></body>`, TYPES[".html"]);
  }
  reply(res, 404, "Not found");
});

setInterval(() => {
  for (const s of sessions.values()) {
    s.server.world.now = sampleNow();
    for (const res of s.streams) send(res, { type: "beat", boot: s.server.world.boot, seq: s.server.world.seq, serverTime: s.server.world.now });
  }
}, BEAT_MS).unref();
setInterval(scriptStep, STEP_MS).unref();

server.listen(port, host, () => {
  console.log(`Sample mode on ${host} port ${port}; open it in a browser (scenarios: ${scenarioNames.join(", ")}; PORT=… to change)`);
});
