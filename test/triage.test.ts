import assert from "node:assert/strict";
import { hostname } from "node:os";
import test from "node:test";
import { gateFailureEvidence, safeGateReason, sanitizeTriageResult } from "../src/triage-evidence.ts";

test("triage evidence caps the log and test names after removing private material", () => {
  const secret = "ghp_" + "f".repeat(36);
  const path = ["", "mnt", "example", "work"].join("/");
  const windowsPath = ["C:", "example", "work"].join("\\");
  const output = [
    ...Array.from({ length: 50 }, (_, i) => `not ok ${i} - Example test ${i}`), ...Array(100).fill("z".repeat(80)),
    "not ok 51 - format a card", `Assertion failed at ${path}`, `Fixture error at ${windowsPath}`,
    "AUTHORIZATION: Bearer " + secret, "APP_SECRET=" + "short-value", "https:" + "//example.com?auth=value",
  ].join("\n");
  const evidence = gateFailureEvidence(output, [secret, ...Array(25).fill("m".repeat(161))])!;
  assert.ok(Buffer.byteLength(evidence.log_excerpt) <= 3_200);
  assert.equal(evidence.failing_tests.length, 12);
  assert.ok(evidence.failing_tests.includes("format a card"));
  for (const privateValue of [secret, path, windowsPath, "short-value", "example.com"]) {
    assert.ok(!JSON.stringify(evidence).includes(privateValue));
  }
});

test("classification accepts only complete high-confidence advice", () => {
  const advice = { category: "flaky_or_infrastructure", confidence: "high", reason: "The runner disconnected.", next_step: "Inspect runner logs." };
  assert.deepEqual(sanitizeTriageResult(advice), advice);
  for (const value of [null, [], { ...advice, confidence: "low" }, { ...advice, confidence: "medium" },
    { ...advice, category: "rerun" }, { ...advice, reason: "APP_PASSWORD=" + "private-value" },
    { ...advice, next_step: "x".repeat(401) }, { ...advice, merge: true }]) {
    assert.equal(sanitizeTriageResult(value).category, "unknown");
  }
});


test("triage withholds shell credentials and private names from excerpts and test names", (t) => {
  const denylist = process.env.PRIVACY_DENYLIST;
  process.env.PRIVACY_DENYLIST = ["Spécial Customer", "Review Laptop"].join("\n");
  t.after(() => {
    if (denylist === undefined) delete process.env.PRIVACY_DENYLIST;
    else process.env.PRIVACY_DENYLIST = denylist;
  });
  const credentials = [
    ["PGPASSWORD=", "example-db"], ["APP_TOKEN=", "ex-token"], ["EXAMPLE_SECRET=", "ex-secret"],
    ["SVC_SIGNING_KEY=", "ex-key"], ["PASSWORD=", "example-password"],
    ["curl\t-u ", "sample:ex-curl"], ["command --password ", "ex-flag-pw"], ["command --token=", "ex-flag-tok"],
    ["Authorization: Basic ", "ex-basic"], ["Authorization: Bearer ", "ex-bearer"],
    ["https:" + "//", "sample:ex-url@" + "github.com"],
  ];
  const names = [hostname(), "special.customer", "REVIEW_LAPTOP"];
  const sensitive = [...credentials.map(([prefix, value]) => prefix! + value), ...names];
  const log = [...sensitive.map((line) => "not ok 1 - " + line), "not ok 2 - Safe test"].join("\n");
  const evidence = gateFailureEvidence(log, sensitive)!;
  for (const value of [...credentials.map(([, value]) => value!), ...names]) {
    assert.ok(!JSON.stringify(evidence).includes(value));
  }
  for (const line of sensitive) assert.equal(safeGateReason(line), undefined);
  assert.deepEqual(evidence.failing_tests, ["Safe test"]);
});
