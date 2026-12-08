import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/runtime/runner/main.ts", import.meta.url));
const profile = { provider: "codex", model: "gpt-6.2-sol", effort: "high" };

test("the local rehearsal command provisions, captures and cancels one fake Codex turn", {
  skip: process.env.APP_TEST_OPENSSH !== "1" && "requires Linux Bubblewrap",
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-rehearsal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const project = join(root, "project");
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(project, { mode: 0o700 });
  const executable = join(root, "fixture");
  const fixture = readFileSync(new URL("./fixtures/cli-runner/offline-provider.mjs", import.meta.url), "utf8");
  function stagedFixture(bytes: number, unexpected = false) {
    writeFileSync(executable, "#!/runtime/node\n" + fixture
      .replace("const captureBodyBytes = 0;", `const captureBodyBytes = ${bytes};`)
      .replace("const captureUnexpectedField = false;", `const captureUnexpectedField = ${unexpected};`), { mode: 0o700 });
  }
  stagedFixture(65_536);
  const config = join(root, "runner.json");
  const run = () => spawnSync(process.execPath, [entry, "rehearse-codex", config], { encoding: "utf8", timeout: 20_000 });
  const settings = { state, profile, executable, projects: { "fixture/project": project } };
  writeFileSync(config, JSON.stringify({ ...settings, reportOrigin: "http:" + "//127.0.0.1:65535" }), { mode: 0o600 });
  assert.equal(run().status, 1);
  writeFileSync(config, JSON.stringify(settings));
  const journal = join(state, "journal.db");
  writeFileSync(journal, "", { mode: 0o600 });
  assert.equal(run().status, 1);
  rmSync(journal);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const evidence = JSON.parse(result.stdout);
  assert.equal(evidence.session.id, "eb783142-425d-47d0-8847-fc992252a709");
  assert.equal(evidence.request.method, "POST");
  assert.equal(evidence.request.path, "/v1/responses");
  assert.equal(evidence.request.bodyBytes, 65_536);
  assert.ok(evidence.request.senderPid > 1);
  assert.equal(evidence.request.senderExecutable, "fixture");
  assert.ok(!evidence.request.headerNames.includes("x-fixture-private"));
  assert.equal(evidence.request.unknownHeaderCount, 1);
  assert.ok(!result.stdout.includes("fixture-private-value"));
  assert.equal(evidence.cancelled, true);
  assert.equal(evidence.exited, true);
  stagedFixture(65_537);
  const oversized = run();
  assert.equal(oversized.status, 1);
  assert.equal(oversized.stdout, "");
  stagedFixture(500, true);
  const malformed = run();
  assert.equal(malformed.status, 1);
  assert.equal(malformed.stdout, "");
  assert.ok(!malformed.stderr.includes("unrecognized_field_sentinel"));
});
