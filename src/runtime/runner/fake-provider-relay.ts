import { createServer } from "node:http";
import { readJson, RequestError } from "../../auth/http.ts";
import { postDirect } from "./relay-http.ts";

export interface FakeProviderAccess {
  readonly port: number;
  readonly token: string;
}

/** Offline trial only. A worker gets an operation socket, while authorization stays with the supervisor. */
export function fakeProviderRelay({ port, token }: FakeProviderAccess, active: AbortSignal, allowed: () => boolean) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^fixture-[0-9a-f]{32}$/.test(token)) {
    throw new Error("Invalid fake provider access.");
  }
  const route = "/v1/messages";
  const endpoint = ["http:", "", "127.0.0.1:" + port + route].join("/");
  let pending = false;
  let admissions = 0;
  const relay = createServer({ requestTimeout: 2000, headersTimeout: 2000 }, async (req, res) => {
    if (req.method !== "POST" || req.url !== route) return void res.writeHead(404).end();
    if (active.aborted || !allowed()) return void res.writeHead(410).end();
    if (pending || admissions >= 4) return void res.writeHead(429).end();
    pending = true;
    admissions++;
    const bodyDeadline = setTimeout(() => req.destroy(), 2000);
    try {
      const { input } = await readJson(req, 4096);
      clearTimeout(bodyDeadline);
      if (typeof input !== "string" || !input || Buffer.byteLength(input) > 2048) return void res.writeHead(400).end();
      if (active.aborted || !allowed()) return void res.writeHead(410).end();
      const status = await postDirect(endpoint, { input }, token, AbortSignal.any([active, AbortSignal.timeout(1500)]));
      res.writeHead(status >= 200 && status < 300 ? 204 : 502).end();
    } catch (error) {
      res.writeHead(error instanceof RequestError ? error.status : 502).end();
    } finally {
      clearTimeout(bodyDeadline);
      pending = false;
    }
  });
  // Node emits CONNECT and upgrade on separate paths. No tunnels are offered on this socket.
  relay.on("connect", (_req, socket) => socket.destroy());
  relay.on("upgrade", (_req, socket) => socket.destroy());
  relay.maxConnections = 4;
  relay.maxRequestsPerSocket = 1;
  relay.setTimeout(2000, (socket) => socket.destroy());
  return relay;
}
