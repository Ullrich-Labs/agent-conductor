// Sample mode: serves the Now screen on sample data, so the owner can look at it before the real
// server (task 9) exists. One Node process, node:http, snapshot over HTTP, changes as server-sent
// events, following docs/design/now-screen-data.md sections 1 and 3. Run: npm run dev:sample
//
// Not for production: no sign-in, binds to 127.0.0.1, and the replies to posts are scripted.

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { NowSnapshot, StreamMessage } from "../contract.ts";
import { commandReply, decideReply, LIVE_SCRIPT, type Reply } from "./live.ts";
import { FIXED_CLOCK, SCENARIOS, type ScenarioName } from "./scenarios.ts";
import { guardHandler } from "./guard.ts";
import { personalizeMessage, ScriptedServer, type World } from "./world.ts";
import { pickSettingsScenario, SETTINGS_SCENARIO_NAMES, settingsSample } from "../../settings/sample/routes.ts";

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
  /** Open streams, each with the role of its session (rule 7: per-viewer fields are filled at send time). */
  streams: Map<ServerResponse, NowSnapshot["viewer"]["role"]>;
  bootNo: number;
  step: number;
}

const sessions = new Map<ScenarioName, Session>();

function session(name: ScenarioName): Session {
  let s = sessions.get(name);
  if (!s) {
    s = { name, server: new ScriptedServer(SCENARIOS[name](sampleNow(), `sample-${name}-1`)), streams: new Map(), bootNo: 1, step: 0 };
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
  if (!s.server.change(write, 0)) return;
  const neutral = s.server.ring[s.server.ring.length - 1];
  for (const [res, role] of s.streams) send(res, personalizeMessage(neutral, role));
}

/** A new boot: the server "restarts"; open streams get a reload (rule 6). */
function restart(s: Session): void {
  s.bootNo += 1;
  const boot = `sample-${s.name}-${s.bootNo}`;
  s.server = new ScriptedServer(SCENARIOS[s.name](sampleNow(), boot));
  s.step = 0;
  for (const res of s.streams.keys()) { send(res, { type: "reload", boot }); res.end(); }
  s.streams.clear();
}

// ---- The scripted live day (scenario "normal" only) ----------------------------------------------

function scriptStep(): void {
  const s = sessions.get("normal");
  if (!s || s.streams.size === 0) return;
  if (s.step >= LIVE_SCRIPT.length) return restart(s);
  publish(s, LIVE_SCRIPT[s.step]);
  s.step += 1;
}

/** Posts: check now, answer 202, publish the change a moment later (the button stays pending until then). */
function accept(s: Session, reply: Reply): number {
  const write = reply.write;
  if (write) setTimeout(() => publish(s, write), 600);
  return reply.status;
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

const settings = settingsSample(sampleNow);

function page(screen: "Now" | "Settings"): string {
  const html = readFileSync(join(staticDir, "index.html"), "utf8");
  const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const scenarios = screen === "Now" ? scenarioNames : SETTINGS_SCENARIO_NAMES;
  return html
    .replace("%APP_NAME%", esc(brand.name))
    .replace("%APP_TITLE%", `${esc(brand.name)} · ${screen} · sample data`)
    .replace("%APP_SCRIPT%", screen === "Now" ? "/app/web/main.js" : "/app/web/settings-main.js")
    .replace("%APP_SCREEN%", screen === "Now" ? "The Now screen" : "Settings")
    .replace("%APP_META%", `<meta name="app-sample-scenarios" content="${scenarios.join(",")}">`);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  // Only JSON: a cross-site form or text/plain post must not be applied.
  if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return null;
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) return null;
  }
  try { return JSON.parse(body) as Record<string, unknown>; } catch { return null; }
}

const server = createServer(guardHandler(async (req, res) => {
  const url = new URL(req.url ?? "/", "file:///");
  const asked = url.searchParams.get("scenario") ?? "normal";
  const name: ScenarioName = scenarioNames.includes(asked as ScenarioName) ? asked as ScenarioName : "normal";
  const path = url.pathname;

  if (req.method === "GET" && path === "/favicon.ico") { res.writeHead(204); return res.end(); }
  if (req.method === "GET" && path === "/") return reply(res, 200, page("Now"), TYPES[".html"]);
  if (req.method === "GET" && path.startsWith("/static/")) return serveFile(res, staticDir, path.slice(8), [".css"]);
  if (req.method === "GET" && path === "/app/card-link.js") return serveFile(res, distDir, "card-link.js", [".js"]);
  if (req.method === "GET" && /^\/app\/(web|now|settings)\//.test(path)) return serveFile(res, distDir, path.slice(5), [".js"]);
  if (req.method === "GET" && path === "/api/now") {
    return reply(res, 200, JSON.stringify(session(name).server.snapshot()), "application/json");
  }
  if (req.method === "GET" && path === "/api/now/stream") {
    const s = session(name);
    const boot = url.searchParams.get("boot") ?? "";
    const after = Number(url.searchParams.get("after"));
    const access = url.searchParams.get("access") ?? "";
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const role = s.server.world.role;
    const missed = Number.isInteger(after) ? s.server.replay(boot, after, role) : null;
    if (missed === null || access !== s.server.snapshot().viewer.access) {
      send(res, { type: "reload", boot: s.server.world.boot });
      return res.end();
    }
    res.write(": sample mode\n\n");
    for (const message of missed) send(res, message);
    s.streams.set(res, role);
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
    let status: number;
    if (decideMatch) {
      const needId = Number(decideMatch[1]);
      const need = s.server.snapshot().needs.find((n) => n.id === needId);
      const labels = new Map((need?.options ?? []).filter((o) => o.kind === "decide").map((o) => [o.id, o.label]));
      status = accept(s, decideReply(s.server.world, labels, needId, String(body.optionId ?? "")));
    } else {
      status = accept(s, commandReply(s.server.world, Number(commandMatch![1]), String(body.command ?? ""),
        typeof body.cardId === "number" ? body.cardId : undefined));
    }
    return reply(res, status, status === 202 ? "Accepted" : "Not possible in this state");
  }
  if (req.method === "GET" && path.startsWith("/sample/agent/")) {
    return reply(res, 200, `<!doctype html><meta charset="utf-8"><title>Agent thread</title><body style="font:14px system-ui;padding:24px">
<p>Sample mode: this would open the agent thread of run ${Number(path.split("/").pop())} in the agent tool.</p></body>`, TYPES[".html"]);
  }
  const settingsName = pickSettingsScenario(url.searchParams.get("scenario"));
  if (req.method === "GET" && path === "/settings") return reply(res, 200, page("Settings"), TYPES[".html"]);
  if (req.method === "GET" && path === "/api/settings") return reply(res, 200, settings.snapshot(settingsName), "application/json");
  if (req.method === "GET" && path === "/api/settings/stream") return settings.stream(settingsName, url, req, res);
  if (req.method === "POST" && path === "/api/settings/command") {
    const body = await readJson(req);
    if (!body) return reply(res, 400, JSON.stringify({ error: "Expected a JSON body.", field: null }), "application/json");
    const answer = await settings.command(settingsName, body);
    return reply(res, answer.status, answer.body, answer.status === 202 ? undefined : "application/json");
  }
  reply(res, 404, "Not found");
}));

setInterval(() => {
  settings.beat();
  for (const s of sessions.values()) {
    s.server.world.now = sampleNow();
    for (const res of s.streams.keys()) send(res, { type: "beat", boot: s.server.world.boot, seq: s.server.world.seq, serverTime: s.server.world.now });
  }
}, BEAT_MS).unref();
setInterval(scriptStep, STEP_MS).unref();
setInterval(() => settings.step(), STEP_MS).unref();

server.listen(port, host, () => {
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  console.log(`Sample mode on ${host} port ${actual}; open it in a browser (scenarios: ${scenarioNames.join(", ")}; PORT=… to change)`);
});
