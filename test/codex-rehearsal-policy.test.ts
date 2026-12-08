import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approvedCodexRehearsalProvider } from "../src/runtime/runner/approved-codex-rehearsal.ts";

const prompt = { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with exactly READY." }] };
function body(size: number) {
  const serialize = (text: string) => JSON.stringify({
    reasoning: { effort: "high" }, model: "gpt-6.2-sol", stream: true, store: false,
    input: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }, prompt],
  });
  return serialize("a".repeat(size - Buffer.byteLength(serialize(""))));
}

for (const scenario of [
  { label: "accepts the full 65,536-byte allowance and returns the fixed fake reply", path: "/v1/responses", size: 65_536, status: 200 },
  { label: "refuses one byte over the allowance", path: "/v1/responses", size: 65_537, status: 413 },
  { label: "refuses any other path", path: "/v1/other", size: 500, status: 404 },
  { label: "refuses any other action", method: "PUT", path: "/v1/responses", size: 500, status: 404 },
  { label: "refuses the prior plain-string format", path: "/v1/responses", size: 500, plain: true, status: 400 },
  { label: "refuses an object in the cache key", path: "/v1/responses", size: 500, cacheObject: true, status: 400 },
  { label: "refuses unexpected input text metadata", path: "/v1/responses", size: 500, extraPart: true, status: 400 },
  { label: "refuses unrecognized request field names", path: "/v1/responses", size: 500, unknownField: true, status: 400 },
  { label: "counts unknown fields across input items", path: "/v1/responses", size: 500, extraItems: true, status: 400 },
  { label: "counts unknown tool schema property names at each depth", path: "/v1/responses", size: 500, extraProperties: true, status: 400 },
]) {
  test(`the fake-only Codex route ${scenario.label}`, { skip: process.platform === "win32", timeout: 8000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "cap-"));
    const path = join(root, "p.sock");
    const provider = approvedCodexRehearsalProvider();
    t.after(() => { provider.server.closeAllConnections(); provider.server.close(); rmSync(root, { recursive: true, force: true }); });
    provider.server.listen(path);
    await once(provider.server, "listening");
    const bridge = connect(path);
    t.after(() => bridge.destroy());
    const [ack] = await once(bridge, "data");
    assert.equal(String(ack), "R");
    const modified = JSON.parse(body(scenario.size));
    if (scenario.cacheObject) modified.prompt_cache_key = { unexpected: "redaction-sentinel" };
    if (scenario.extraPart) modified.input[0].content[0].unexpected = "redaction-sentinel";
    if (scenario.unknownField) modified.unrecognized_field_sentinel = true;
    if (scenario.extraItems) {
      modified.input[0].unknown_item_sentinel = true;
      modified.input[1].unknown_item_sentinel = true;
    }
    if (scenario.extraProperties) {
      modified.input.unshift({ type: "additional_tools", role: "developer", tools: [{
        type: "namespace", name: "fixture", description: "Fixture tools", tools: [{
          type: "function", name: "fixture", description: "Fixture function", strict: true,
          parameters: { type: "object", properties: {
            unknown_property_sentinel: { type: "string" },
            questions: { type: "array", items: { type: "object", properties: {
              unknown_nested_sentinel: { type: "string" },
            } } },
          } },
        }],
      }] });
    }
    const data = scenario.plain ? '{"model":"gpt-6.2-sol","input":"plain","stream":true,"store":false,"reasoning":{"effort":"high"}}'
      : JSON.stringify(modified);
    const request = [
      `${scenario.method ?? "POST"} ${scenario.path} HTTP/1.1`, "Host: fixture", "Content-Type: application/json",
      "X-Rehearsal-Native-Pid: 3 fixture", "ChatGPT-Account-Id: redaction-sentinel", "X-Unrecognized-Sentinel: ignored",
      "Content-Length: " + Buffer.byteLength(data), "", data,
    ].join("\r\n");
    bridge.write(scenario.status === 200 ? request + request : request);
    const chunks: Buffer[] = [];
    for await (const chunk of bridge) chunks.push(chunk as Buffer);
    const response = Buffer.concat(chunks).toString();
    assert.match(response, new RegExp("^HTTP/1.1 " + scenario.status + " "));
    assert.ok(!response.includes("redaction-sentinel"));
    assert.ok(!response.includes("unrecognized_field_sentinel"));
    if (scenario.unknownField || scenario.extraPart) assert.match(response, /"unknownFieldCount":1/);
    if (scenario.extraItems || scenario.extraProperties) {
      assert.equal(response.match(/\{"unknownFieldCount":\d+\}/)?.[0], '{"unknownFieldCount":2}');
      assert.doesNotMatch(response, /unknown_(?:item|property|nested)_sentinel/);
    }
    if (scenario.status === 200) {
      assert.match(response, /"delta":"READY"/);
      assert.equal(provider.request()?.bodyBytes, 65_536);
      assert.equal(provider.request()?.payloadBytes, 65_536);
      assert.equal((response.match(/HTTP\/1\.1 200/g) ?? []).length, 1);
      // The parser may drop the second pipelined request and close without a reply.
      assert.equal((response.match(/event: response\.completed/g) ?? []).length, 1);
      assert.match(response, /connection: close/i);
      assert.ok(!provider.request()?.headerNames.includes("x-unrecognized-sentinel"));
      assert.equal(provider.request()?.unknownHeaderCount, 1);
    } else {
      assert.equal(provider.request(), undefined);
    }
    const additional = connect(path);
    t.after(() => additional.destroy());
    const [error] = await once(additional, "error");
    assert.ok(["ENOENT", "ECONNREFUSED"].includes(error.code));
  });
}
