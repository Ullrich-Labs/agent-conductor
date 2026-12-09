import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { processGone } from "../src/runtime/runner/platform.ts";
import { createCliSshTransport } from "../src/runtime/openssh-transport.ts";
import { CliSshRuntime, parseCliInventory } from "../src/runtime/index.ts";

const entry = fileURLToPath(new URL("../src/runtime/runner/main.ts", import.meta.url));
const profile = { provider: "codex", model: "gpt-6.2-sol", effort: "high" };
const project = "fixture/project";

for (const { cancelFirst, readOnly } of [
  { cancelFirst: false, readOnly: false },
  { cancelFirst: true, readOnly: false },
  { cancelFirst: false, readOnly: true },
]) test(cancelFirst
  ? "the offline SSH runner withholds READY when cancellation wins before worker notification"
  : "the offline SSH runner resumes Codex, reports READY privately and proves worker exit" +
    (readOnly ? " in the live trial's read-only mode" : ""), {
  skip: (process.env.APP_TEST_OPENSSH !== "1" || (cancelFirst && !!process.env.APP_TEST_NATIVE_CODEX)) && "requires Linux Bubblewrap and the applicable fixture",
  timeout: 35_000,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-a2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const repository = join(root, "project");
  mkdirSync(state, { mode: 0o700 });
  const git = (...args: string[]) => execFileSync("/usr/bin/git", args, {
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: "ignore",
  });
  git("init", "-q", "--template=", "--initial-branch=main", repository);
  if (cancelFirst) {
    writeFileSync(join(repository, "hold-completion"), "");
    git("-C", repository, "add", "hold-completion");
  }
  if (readOnly) {
    writeFileSync(join(repository, "README.md"), "# Offline trial fixture\n");
    git("-C", repository, "add", "README.md");
  }
  git("-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "--allow-empty", "-qm", "Fixture");
  const fixture = join(root, "provider");
  const script = readFileSync(new URL("./fixtures/cli-runner/offline-provider.mjs", import.meta.url), "utf8");
  writeFileSync(fixture, "#!/runtime/node\n" + script, { mode: 0o700 });
  const executable = process.env.APP_TEST_NATIVE_CODEX ?? fixture;
  const config = join(root, "runner.json");
  writeFileSync(config, JSON.stringify({ state, profile, executable, offlineCodexRehearsal: true,
    projects: { [project]: repository } }), { mode: 0o600 });
  const { identity } = JSON.parse(execFileSync(process.execPath, [entry, "init", config], { encoding: "utf8" }));
  const ssh = join(root, "ssh");
  writeFileSync(ssh, `#!/bin/sh
for argument do last=$argument; done
[ "$last" = app-cli-runner ] || exit 1
exec '${process.execPath}' '${entry}' exchange '${config}'
`, { mode: 0o700 });
  const [host] = parseCliInventory({ hosts: [{ name: "Offline fixture", host: "127.0.0.1", user: "fixture",
    knownHosts: join(root, "unused"), identity, profile, projects: { [project]: repository } }] });
  const transport = createCliSshTransport(ssh);
  t.after(() => transport.close?.());
  const runner = new CliSshRuntime(host, transport, () => undefined, {
    identity: () => identity, role: () => readOnly ? "review" : "work", reporting: () => undefined,
  });
  await assert.rejects(runner.start({ launchKey: "wrong-prompt", project, prompt: "Try a different message.",
    worktree: { base: "main" } }), { kind: "refused" });
  const launchKey = "rehearsal";
  const handle = await runner.start({ launchKey, project, prompt: "Reply with exactly READY.", worktree: { base: "main" } });
  const deadline = AbortSignal.timeout(15_000);
  if (cancelFirst) {
    const digest = createHash("sha256").update(JSON.stringify([handle.reference, launchKey])).digest("hex");
    const control = join(state, digest.slice(0, 24) + ".sock");
    // Commit the real cancel exchange while preventing delivery to the still-running supervisor.
    renameSync(control, control + ".held");
    try {
      const cancel = await transport.exchange(host, { operation: "cancel", handle }, undefined) as { run: { status: string } };
      assert.equal(cancel.run.status, "running");
    } finally {
      renameSync(control + ".held", control);
    }
    writeFileSync(join(state, "trees", handle.reference, "checkout", "release-completion"), "");
  }
  let observation = await runner.status(handle, deadline);
  while (observation.status === "running") {
    await new Promise((resolve) => setTimeout(resolve, 40));
    observation = await runner.status(handle, deadline);
  }
  assert.equal(observation.status, cancelFirst ? "gone" : "idle");
  const stopped = await transport.exchange(host, { operation: "status", handle }, undefined) as { run: { workerStopped: boolean } };
  assert.equal(stopped.run.workerStopped, true);
  const path = join(state, "rehearsal-report.json");
  const result = spawnSync(process.execPath, [entry, "read-rehearsal-report", config], { encoding: "utf8" });
  if (cancelFirst) {
    assert.equal(existsSync(path), false);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    return;
  }
  assert.equal(lstatSync(join(state, "journal.db")).mode & 0o777, 0o600);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.reply, "READY");
  assert.equal(report.reference, handle.reference);
  assert.equal(report.requests, 1);
  assert.equal(report.forwardedAccountHeaders, 0);
  assert.equal(report.exited, true);
  assert.equal(processGone(report.sandbox.pid, report.sandbox.started), true);
  assert.equal(report.request.senderExecutable, process.env.APP_TEST_NATIVE_CODEX ? "native" : "fixture");
  assert.ok(report.request.bodyBytes <= 65_536);
  if (process.env.APP_TEST_NATIVE_CODEX) assert.ok(report.request.bodyBytes > 8192);
  if (process.env.APP_TEST_REHEARSAL_EVIDENCE) {
    writeFileSync(process.env.APP_TEST_REHEARSAL_EVIDENCE, JSON.stringify(report) + "\n", { mode: 0o600 });
  }
  await assert.rejects(runner.start({ launchKey: "another-turn", project, prompt: "Reply with exactly READY.",
    worktree: { base: "main" } }), { kind: "refused" });
  await runner.cancel(handle);
  assert.equal(execFileSync(process.execPath, [entry, "read-rehearsal-report", config], { encoding: "utf8" }), result.stdout);
});
