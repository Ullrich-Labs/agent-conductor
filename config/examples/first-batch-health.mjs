import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const header = "x-first-batch-health-secret";
const loopback = "127.0.0.1";
const shellPath = "/api/orchestration/shell";
const digest = (secret) => createHash("sha256").update(secret).digest();

async function probe(target, authorization) {
  try {
    const response = await fetch(new URL(shellPath, target.endpoint), {
      headers: { authorization, "x-t3-orchestration-protocol": "2" },
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
    });
    void response.body?.cancel().catch(() => {});
    return response.ok ? 204 : response.status === 404 ? 422 : response.status;
  } catch {
    return 503;
  }
}

export function createHealthListener(servers, secret) {
  if (typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret) ||
      Buffer.from(secret, "base64url").toString("base64url") !== secret) {
    throw new Error("Configure healthSecret as 32 random bytes encoded in base64url in the private runtime JSON.");
  }
  const expected = digest(secret);
  const server = createServer(async (req, res) => {
    const url = URL.parse(req.url, "http://" + loopback);
    if (req.method !== "GET" || !url || !["/connection", "/server"].includes(url.pathname)) {
      return void res.writeHead(404).end();
    }
    const supplied = req.headers[header];
    if (typeof supplied !== "string" || !timingSafeEqual(digest(supplied), expected)) {
      return void res.writeHead(401).end();
    }
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) return void res.writeHead(401).end();
    const targets = url.pathname === "/connection"
      ? [...servers.values()] : [servers.get(url.searchParams.get("server"))].filter(Boolean);
    if (!targets.length) return void res.writeHead(422).end();
    const statuses = await Promise.all(targets.map((target) => probe(target, authorization)));
    res.writeHead(statuses.find((code) => code !== 204) ?? 204).end();
  });

  return {
    server,
    fetch(input, init) {
      const endpoint = new URL(input);
      const address = server.address();
      if (!address || endpoint.protocol !== "http:" || ![loopback, "localhost"].includes(endpoint.hostname) ||
          endpoint.port !== String(address.port) || endpoint.username || endpoint.password) {
        throw new Error("Configure the runtime health check to use the local health listener.");
      }
      // The listener binds IPv4. Keep localhost aliases on that exact address.
      endpoint.hostname = loopback;
      const headers = new Headers(init?.headers);
      headers.set(header, secret);
      return fetch(endpoint, { ...init, headers, redirect: "manual" });
    },
  };
}
