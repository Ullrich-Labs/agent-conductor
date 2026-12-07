import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { previewCleanup } from "../scripts/ops/cleanup-preview.mjs";

const entry = fileURLToPath(new URL("../scripts/ops/ssh-inventory.mjs", import.meta.url));
const fakeSsh = new URL("./fixtures/ssh-inventory/ssh.mjs", import.meta.url);

function setup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "inventory-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ssh = join(dir, "ssh");
  copyFileSync(fakeSsh, ssh);
  chmodSync(ssh, 0o700);
  symlinkSync(process.execPath, join(dir, "node"));
  return {
    dir,
    run(hosts, environment = process.env) {
      const config = join(dir, "config.json");
      writeFileSync(config, JSON.stringify({ hosts }), { mode: 0o600 });
      return spawnSync(process.execPath, [entry, config], {
        env: { ...environment, PATH: dir },
        encoding: "utf8",
        timeout: 20_000,
      });
    },
  };
}

function target(host, options) {
  return { host, user: "reader", repositories: ["/data volume/repo"], ...options };
}

function setupLocalGit(t) {
  const fixture = setup(t);
  const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const env = execFileSync("/bin/sh", ["-c", "command -v env"], { encoding: "utf8" }).trim();
  symlinkSync(git, join(fixture.dir, "git"));
  symlinkSync(env, join(fixture.dir, "env"));
  symlinkSync("/bin/sh", join(fixture.dir, "sh"));
  return { ...fixture, git };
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
  assert.deepEqual(ready.checkoutPaths.data.at(-1), { path: "/data volume/missing" });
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

test("applies a total deadline to each host and still collects subsequent hosts", (t) => {
  const { run } = setup(t);
  const result = run([target("timed.invalid"), target("cleanup-ready.invalid")]);
  assert.equal(result.status, 1, result.stderr);
  const { hosts: [timed, next] } = JSON.parse(result.stdout);
  assert.equal(timed.status, "unavailable");
  assert.deepEqual(timed.load, { status: "timeout" });
  assert.deepEqual(timed.repositories[0].branches, { status: "host_deadline" });
  assert.equal(next.status, "ok");
});

test("withholds malformed worktree records while preserving successful branch inventory", (t) => {
  const { run } = setup(t);
  const result = run([target("ambiguous.invalid")]);
  assert.equal(result.status, 1, result.stderr);
  const { hosts: [host] } = JSON.parse(result.stdout);
  assert.equal(host.status, "partial");
  assert.deepEqual(host.repositories[0].worktrees, { status: "invalid_output" });
  assert.equal(host.repositories[0].branches.status, "ok");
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

test("both Git inventory commands include the pinned sanitisation for every Git invocation", (t) => {
  const { run } = setup(t);
  const result = run([target("ready.invalid", { port: 2222 })]);
  const [repository] = JSON.parse(result.stdout).hosts[0].repositories;
  assert.equal(repository.worktrees.status, "ok");
  assert.equal(repository.branches.status, "ok");
});

test("Git inventory creates no trace files from global config or inherited environment", (t) => {
  const { dir, run, git } = setupLocalGit(t);
  const home = join(dir, "home");
  const repo = join(dir, "checkout");
  const globalTrace = join(dir, "global-trace.jsonl");
  const environment = { HOME: home, PATH: dir };
  mkdirSync(home);
  execFileSync(git, ["init", "--quiet", repo], { env: environment });
  execFileSync(git, ["config", "--global", "trace2.eventTarget", globalTrace], { env: environment });

  // Confirm this Git installation really writes to the configured target without sanitisation.
  execFileSync(git, ["-C", repo, "rev-parse", "--is-inside-work-tree"], { env: environment });
  assert.equal(existsSync(globalTrace), true);
  rmSync(globalTrace);

  const hosts = [target("local-fixture.invalid", { repositories: [repo] })];
  const tracedEnvironment = {
    ...environment,
    GIT_TRACE: join(dir, "git-trace"),
    GIT_TRACE_SETUP: join(dir, "setup-trace"),
    GIT_TRACE2_EVENT: join(dir, "event-trace"),
    GIT_TRACE2_PERF: join(dir, "performance-trace"),
  };
  for (const probeEnvironment of [environment, tracedEnvironment]) {
    const result = run(hosts, probeEnvironment);
    const [repository] = JSON.parse(result.stdout).hosts[0].repositories;
    assert.equal(repository.worktrees.status, "ok");
    assert.equal(repository.branches.status, "ok");
    assert.equal(existsSync(globalTrace), false, "Git wrote a trace from global config");
    for (const [name, path] of Object.entries(tracedEnvironment)) {
      if (name.startsWith("GIT_TRACE")) assert.equal(existsSync(path), false, name);
    }
  }
});

test("runs the quoted Git probes against explicit temporary repositories only", (t) => {
  const { dir, run } = setupLocalGit(t);
  const python = spawnSync("/bin/sh", ["-c", "command -v python3"], { encoding: "utf8" });
  const version = python.status === 0 &&
    spawnSync(python.stdout.trim(), ["-c", "import sys; sys.exit(sys.version_info < (3, 10))"]).status;
  const canProbePaths = process.platform === "linux" && existsSync("/proc/self/mountinfo") && version === 0;
  if (canProbePaths) symlinkSync(python.stdout.trim(), join(dir, "python3"));
  const repo = join(dir, "with spaces and ' quote");
  const nested = join(repo, "nested");
  const bare = join(dir, "bare");
  execFileSync("git", ["init", "--quiet", "--initial-branch=sample", repo]);
  execFileSync("git", ["init", "--quiet", "--bare", bare]);
  mkdirSync(nested);

  const alias = join(dir, "bare-alias");
  symlinkSync(bare, alias);
  const complete = run([target("local-fixture.invalid", { repositories: [repo, bare, alias] })]);
  assert.equal(complete.status, canProbePaths ? 0 : 1, complete.stderr);
  const { hosts: [host] } = JSON.parse(complete.stdout);
  assert.equal(host.load.data.fiveMinutes, 1);
  assert.deepEqual(host.containers.data, []);
  assert.deepEqual(host.repositories[0].branches.data, []);
  assert.equal(host.repositories[0].worktrees.data[0].path, repo);
  assert.equal(host.repositories[0].worktrees.data[0].branch, "refs/heads/sample");
  assert.equal(host.repositories[1].worktrees.data[0].bare, true);
  if (canProbePaths) {
    const barePaths = host.checkoutPaths.data.filter(({ realPath }) => realPath === bare);
    assert.deepEqual(barePaths.map(({ path }) => path), [bare, alias]);
    assert.deepEqual(new Set(barePaths.map(({ device, inode }) => device + "/" + inode)).size, 1);
  }

  execFileSync("git", [
    "-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "fixture",
  ]);
  const attachedRef = "feature/with\u2007figure-space";
  const freeRef = "feature/another\u2007ref";
  const checkout = join(dir, "linked");
  execFileSync("git", ["-C", repo, "worktree", "add", "--quiet", "-b", attachedRef, checkout]);
  execFileSync("git", ["-C", repo, "branch", freeRef]);
  const unicode = run([target("local-fixture.invalid", { repositories: [repo] })]);
  assert.equal(unicode.status, canProbePaths ? 0 : 1, unicode.stderr);
  const snapshot = JSON.parse(unicode.stdout);
  const { branches, worktrees } = snapshot.hosts[0].repositories[0];
  const physical = snapshot.hosts[0].checkoutPaths;
  if (canProbePaths) {
    assert.equal(physical.status, "ok");
    assert.deepEqual(physical.data.map(({ path, realPath }) => [path, realPath]), [[repo, repo], [checkout, checkout]]);
    assert.ok(physical.data.every(({ device, inode, mountId, mountPoint, mountRoot, filesystem, hasSubmounts }) =>
      /^\d+:\d+$/.test(device) && /^\d+$/.test(inode) && /^\d+$/.test(mountId) &&
      mountPoint.startsWith("/") && mountRoot.startsWith("/") && filesystem && hasSubmounts === false));
  } else {
    assert.deepEqual(physical, { status: "missing_tool" });
  }
  const head = branches.data.find(({ name }) => name === "sample").head;
  assert.deepEqual(branches.data, [freeRef, attachedRef, "sample"].map((name) => ({ name, head })));
  assert.equal(worktrees.data[1].branch, "refs/heads/" + attachedRef);
  const report = previewCleanup(snapshot, {
    host: "local-fixture.invalid",
    port: 22,
    repository: repo,
    inventoryStartedAt: snapshot.startedAt,
    observedAt: snapshot.finishedAt,
    protection: { complete: true, defaultBranch: { name: "sample", head }, protectedBranches: [] },
    worktrees: [{ path: checkout, branch: worktrees.data[1].branch, head, activity: "inactive", dirty: false }],
    branches: [
      { name: attachedRef, head, activity: "inactive", checkedOut: true },
      { name: freeRef, head, activity: "inactive", checkedOut: false },
    ],
    ancestry: [{ head, baseHead: head, isAncestor: true }],
  });
  const supported = canProbePaths && physical.data.every(({ mountRoot, filesystem }) =>
    mountRoot === "/" && ["ext2", "ext3", "ext4", "xfs", "tmpfs"].includes(filesystem));
  assert.deepEqual(report.proposals.map(({ path, name }) => path ?? name), supported ? [checkout, freeRef] : [freeRef]);

  const partial = run([target("local-fixture.invalid", { repositories: [nested, join(bare, "objects")] })]);
  assert.equal(partial.status, 1, partial.stderr);
  const { hosts: [limited] } = JSON.parse(partial.stdout);
  for (const repository of limited.repositories) {
    assert.equal(repository.disk.status, "ok");
    assert.deepEqual(repository.branches, { status: "invalid_repository" });
    assert.deepEqual(repository.worktrees, { status: "invalid_repository" });
  }
});
