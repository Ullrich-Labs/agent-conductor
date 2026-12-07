import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { previewCleanup } from "../scripts/ops/cleanup-preview.mjs";

const entry = fileURLToPath(new URL("../scripts/ops/ssh-inventory.mjs", import.meta.url));
const fakeSsh = new URL("./fixtures/ssh-inventory/ssh.mjs", import.meta.url);

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "inventory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ssh = join(dir, "ssh");
  copyFileSync(fakeSsh, ssh);
  chmodSync(ssh, 0o700);
  return {
    dir,
    run(hosts) {
      const config = join(dir, "config.json");
      writeFileSync(config, JSON.stringify({ hosts }), { mode: 0o600 });
      return spawnSync(process.execPath, [entry, config], {
        env: { ...process.env, PATH: dir + delimiter + process.env.PATH },
        encoding: "utf8",
        timeout: 15_000,
      });
    },
  };
}

function target(host, options) {
  return { host, user: "reader", repositories: ["/data volume/repo"], ...options };
}

test("collects normalized inventory and keeps partial and unreachable results independent", (t) => {
  const { run } = setup(t);
  const result = run([
    target("offline.invalid"),
    target("partial.invalid"),
    target("ready.invalid", { port: 2222, dockerSocket: "/run/example.sock" }),
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  assert.doesNotMatch(result.stdout, /synthetic|load average|1024-blocks/);
  const { startedAt, finishedAt, hosts: [offline, partial, ready] } = JSON.parse(result.stdout);
  assert.ok(Number.isSafeInteger(startedAt) && startedAt <= finishedAt && finishedAt <= Date.now());
  assert.equal(offline.status, "unavailable");
  assert.deepEqual(offline.load, { status: "ssh_failed" });
  assert.deepEqual(offline.repositories[0].branches, { status: "skipped" });
  assert.equal(partial.status, "partial");
  assert.equal(partial.load.status, "ok");
  assert.deepEqual(partial.containers, { status: "command_failed" });
  assert.equal(partial.repositories[0].disk.status, "ok");
  assert.deepEqual(partial.repositories[0].worktrees, { status: "missing_tool" });
  assert.deepEqual(partial.repositories[0].branches, { status: "missing_tool" });
  assert.equal(ready.status, "ok");
  assert.equal(ready.port, 2222);
  assert.deepEqual(ready.load.data, { oneMinute: 0.25, fiveMinutes: 1, fifteenMinutes: 2.5 });
  assert.deepEqual(ready.disk.data, {
    filesystem: "/dev/example", mount: "/", totalBytes: 1228800,
    usedBytes: 716800, availableBytes: 409600, usedPercent: 64,
  });
  assert.deepEqual(ready.containers.data, [
    { id: "123456789abc", name: "web", state: "running" },
    { id: "abcdef012345", name: "worker", state: "exited" },
  ]);
  const [repo] = ready.repositories;
  assert.equal(repo.disk.data.mount, "/data volume");
  assert.deepEqual(repo.branches.data, [
    { name: "feature/demo", head: "b".repeat(40) }, { name: "main", head: "a".repeat(40) },
  ]);
  assert.deepEqual(repo.worktrees.data.map(({ path, branch, detached, locked, prunable }) =>
    [path, branch, detached, locked, prunable]), [
    ["/data volume/repo", "refs/heads/main", false, false, false],
    ["/data volume/detached\ncheckout", null, true, true, false],
    ["/data volume/missing", "refs/heads/feature/demo", false, false, true],
  ]);
});

test("bounds probe time and output while classifying malformed output", (t) => {
  const { run } = setup(t);
  const result = run([target("limited.invalid", { repositories: [] })]);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const { hosts: [host] } = JSON.parse(result.stdout);
  assert.deepEqual(host.load, { status: "timeout" });
  assert.deepEqual(host.disk, { status: "output_limit" });
  assert.deepEqual(host.containers, { status: "invalid_output" });
});

test("passes a collector snapshot directly to cleanup preview with explicit evidence", (t) => {
  const { run } = setup(t);
  const result = run([target("cleanup-ready.invalid")]);
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(result.stdout);
  const { data: [main, detached] } = snapshot.hosts[0].repositories[0].worktrees;
  const report = previewCleanup(snapshot, {
    host: "cleanup-ready.invalid",
    port: 22,
    repository: main.path,
    inventoryStartedAt: snapshot.startedAt,
    observedAt: snapshot.finishedAt,
    protection: { complete: true, defaultBranch: { name: "main", head: main.head }, protectedBranches: [] },
    worktrees: [{ path: detached.path, branch: null, head: detached.head, activity: "inactive", dirty: false }],
    branches: [],
    ancestry: [{ head: detached.head, baseHead: main.head, isAncestor: true }],
  });
  assert.deepEqual(report.proposals.map(({ kind, path, approvalRequired }) => [kind, path, approvalRequired]), [
    ["worktree", detached.path, true],
  ]);
});

test("validates all configured targets before opening SSH", (t) => {
  const { run } = setup(t);
  for (const invalid of [
    target("-option"), target("ready.invalid", { repositories: ["relative/path"] }),
    target("ready.invalid", { port: 65536 }), target("ready.invalid", { user: "-option" }),
  ]) {
    const result = run([target("ready.invalid"), invalid]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Invalid inventory configuration/);
    assert.doesNotMatch(result.stderr, /ready\.invalid|relative\/path|-option/);
  }
});

test("runs the quoted Git probes against explicit temporary repositories only", (t) => {
  const { dir, run } = setup(t);
  const repo = join(dir, "with spaces and ' quote");
  const nested = join(repo, "nested");
  const bare = join(dir, "bare");
  execFileSync("git", ["init", "--quiet", "--initial-branch=sample", repo]);
  execFileSync("git", ["init", "--quiet", "--bare", bare]);
  mkdirSync(nested);

  const complete = run([target("local-fixture.invalid", { repositories: [repo, bare] })]);
  assert.equal(complete.status, 0, complete.stderr);
  const { hosts: [host] } = JSON.parse(complete.stdout);
  assert.equal(host.load.data.fiveMinutes, 1);
  assert.deepEqual(host.containers.data, []);
  assert.deepEqual(host.repositories[0].branches.data, []);
  assert.equal(host.repositories[0].worktrees.data[0].path, repo);
  assert.equal(host.repositories[0].worktrees.data[0].branch, "refs/heads/sample");
  assert.equal(host.repositories[1].worktrees.data[0].bare, true);

  const partial = run([target("local-fixture.invalid", { repositories: [nested] })]);
  assert.equal(partial.status, 1, partial.stderr);
  const { hosts: [limited] } = JSON.parse(partial.stdout);
  assert.equal(limited.repositories[0].disk.status, "ok");
  assert.deepEqual(limited.repositories[0].branches, { status: "invalid_repository" });
  assert.deepEqual(limited.repositories[0].worktrees, { status: "invalid_repository" });
});
