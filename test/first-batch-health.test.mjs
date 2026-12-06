import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createHealthListener } from "../config/examples/first-batch-health.mjs";
import { createSettingsChecks } from "../src/server/settings-checks.ts";

async function listen(t, server) {
  const host = "127.0.0.1";
  server.listen(0, host);
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return "http://" + host + ":" + server.address().port;
}

test("the first-batch listener only forwards authenticated local Settings probes", async (t) => {
  const localProof = randomBytes(32).toString("base64url");
  const calls = [];
  const endpoint = await listen(t, createServer((req, res) => {
    calls.push({ url: req.url, headers: req.headers });
    res.writeHead(200).end();
  }));
  const servers = new Map([["worker", { endpoint }]]);
  const health = createHealthListener(servers, localProof);
  const base = await listen(t, health.server);
  const authorization = "Bearer test-only-placeholder";

  for (const path of ["/connection", "/server?server=worker"]) {
    for (const invalid of [undefined, "short", randomBytes(32).toString("base64url")]) {
      const headers = { authorization };
      if (invalid !== undefined) headers["x-first-batch-health-secret"] = invalid;
      const response = await fetch(base + path, { headers });
      assert.equal(response.status, 401);
    }
  }
  assert.equal(calls.length, 0);

  const checks = createSettingsChecks({
    APP_T3CODE_HEALTH_URL: base + "/connection",
    APP_T3CODE_SERVER_HEALTH_URL: base.replace("127.0.0.1", "localhost") + "/server",
  }, fetch, health.fetch);
  const bearer = Buffer.from("test-only-placeholder");
  assert.equal(await checks.runtime(bearer), "passed");
  assert.equal(await checks.server("worker")(bearer), "passed");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, "/api/orchestration/shell");
    assert.equal(call.headers.authorization, authorization);
    assert.equal(call.headers["x-first-batch-health-secret"], undefined);
  }
  assert.throws(() => health.fetch(new URL(endpoint + "/connection")), /local health listener/);
  assert.throws(() => createHealthListener(servers, undefined), /Configure healthSecret/);
});
