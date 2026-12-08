import assert from "node:assert/strict";
import childProcess, { execFileSync, type SpawnOptions } from "node:child_process";
import fs, { mkdir, readdir, readFile, readlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import { gateFixture as fixture, gateRepo as repo, gateSandboxUnavailable as skip } from "./support/gate-runner.ts";

test("runner gates the exact detached commit with a scrubbed environment and isolated resources", { skip }, async (t) => {
  const f = await fixture(t, `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const { execFileSync } = require("node:child_process");
    assert.equal(process.env.APP_TEST_CREDENTIAL, undefined);
    assert.equal(process.env.DATABASE_URL, undefined);
    assert.equal(process.env.PORT, undefined);
    assert.equal(process.env.APP_DATABASE, undefined);
    assert.equal(process.env.HOME, "/gate/home");
    assert.equal(process.env.XDG_DATA_HOME, "/gate/data");
    assert.equal(process.env.TMPDIR, "/tmp");
    assert.equal(fs.existsSync(process.argv[2]), false);
    assert.notEqual(fs.readlinkSync("/proc/self/ns/net"), process.argv[4]);
    fs.writeFileSync(process.env.XDG_DATA_HOME + "/test.sqlite", "isolated");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    assert.equal(sha, process.argv[3]);
    assert.notEqual(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim(), "main");
  `);
  const marker = join(f.root, "owner-data");
  await writeFile(marker, "owner");
  const previous = { ...process.env };
  Object.assign(process.env, { APP_TEST_CREDENTIAL: "fixture", DATABASE_URL: marker, APP_DATABASE: marker, PORT: "12345" });
  t.after(() => {
    for (const name of ["APP_TEST_CREDENTIAL", "DATABASE_URL", "APP_DATABASE", "PORT"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  const netNamespace = await readlink("/proc/self/ns/net");
  const result = await f.runner(5_000, [marker, f.attempt.candidate_sha, netNamespace])
    .run(repo, f.attempt, new AbortController().signal);
  assert.deepEqual(result, { state: "passed", attempt_id: 1, checked_out_sha: f.attempt.candidate_sha, full_gate: true });
  assert.equal(f.git("rev-parse", "HEAD"), f.tip);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(await readFile(marker, "utf8"), "owner");
  assert.deepEqual(await readdir(f.tempRoot), []);
  const wrong = { ...f.attempt, candidate_sha: f.tip };
  const failure = await f.runner(5_000).run(repo, wrong, new AbortController().signal);
  assert.equal(failure.state, "failed");
  assert.equal(failure.attempt_id, 1);
  assert.equal(failure.checked_out_sha, f.tip);
  assert.equal(failure.reason, "The sandbox or full gate command failed.");
  assert.deepEqual(await readdir(f.tempRoot), []);
});

function gateProcesses(marker: string): string[] {
  return execFileSync("ps", ["-ww", "-eo", "stat=,args="], { encoding: "utf8" }).split("\n")
    .filter((line) => {
      const [state, title] = line.trim().split(/\s+/, 2);
      return state && !state.startsWith("Z") && title === marker;
    });
}

for (const stop of ["timeout", "abort"] as const) {
  test(`runner ${stop} stops the whole process group and removes scratch before settling`, { skip, timeout: 25_000 }, async (t) => {
    const f = await fixture(t, `
      const { spawn } = require("node:child_process");
      const marker = process.argv[2];
      process.title = marker;
      for (const detached of [false, true]) {
        const child = spawn(process.execPath,
          ["-e", "process.on('SIGTERM', () => {}); process.title = process.argv[1]; setInterval(() => {}, 1000)", marker],
          { detached, stdio: "ignore" });
        child.unref();
      }
      setInterval(() => {}, 1000);
    `);
    const control = new AbortController();
    const deadline = new AbortController();
    const timeoutMs = 25_000;
    // Trigger the deadline after the descendants are ready, independent of checkout and sandbox startup time.
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      assert.equal(ms, timeoutMs);
      return deadline.signal;
    }, { times: 1 });
    const marker = `gate-process-${process.pid}-${stop}`;
    let finished = false;
    const work = f.runner(timeoutMs, [marker]).run(repo, f.attempt, AbortSignal.any([control.signal, t.signal]))
      .finally(() => { finished = true; });
    try {
      const limit = performance.now() + 20_000;
      let ready = gateProcesses(marker).length;
      while (ready < 3 && !finished && performance.now() < limit) {
        await delay(25);
        ready = gateProcesses(marker).length;
      }
      assert.equal(ready, 3, "gate and both descendants reached the sandbox");
      if (stop === "abort") control.abort();
      else deadline.abort(new DOMException("The gate deadline elapsed.", "TimeoutError"));
      const result = await work;
      assert.deepEqual(result, { state: stop === "abort" ? "cancelled" : "failed", attempt_id: 1,
        checked_out_sha: f.attempt.candidate_sha,
        ...(stop === "timeout" ? { reason: "The full gate reached its runner deadline." } : {}) });
      assert.deepEqual(gateProcesses(marker), []);
      assert.deepEqual(await readdir(f.tempRoot), []);
    } finally {
      control.abort();
      await work;
    }
  });
}

test("runner rejects nested gitlinks even after a large tree listing", async (t) => {
  const f = await fixture(t, "process.exit(0);");
  // Put the gitlink after a long run of ordinary tree entries.
  f.git("read-tree", f.attempt.candidate_sha);
  const blob = f.git("rev-parse", "HEAD:gate.js");
  execFileSync("/usr/bin/git", ["update-index", "--index-info"], {
    cwd: f.mirror, input: Array.from({ length: 700 }, (_, i) => `100644 ${blob}\ta/${i}\n`).join(""),
  });
  f.git("update-index", "--add", "--cacheinfo", `160000,${f.tip},z/submodule`);
  const tree = f.git("write-tree");
  const candidate_sha = f.git("-c", "user.name=Example", "-c", "user.email=" + ["fixture", "github.com"].join("@"),
    "commit-tree", tree, "-p", f.tip, "-m", "gitlink candidate");
  const result = await f.runner(5_000).run(repo, { ...f.attempt, candidate_sha }, new AbortController().signal);
  assert.deepEqual(result, {
    state: "failed", attempt_id: 1, checked_out_sha: candidate_sha,
    reason: "The gate cannot run on a candidate with Git submodules.",
  });
});

test("runner retains bounded, redacted failure output from both sandbox pipes", async (t) => {
  const f = await fixture(t, "process.exit(0);");
  const privatePath = ["", "home", "sample", "workspace"].join("/");
  const credential = "ghp_" + "t".repeat(36);
  substituteSandbox(t, process.execPath, ["-e", String.raw`
    process.stdout.write("x".repeat(10000) + "\n");
    process.stdout.write("not ok 1 - reads the card\n");
    process.stderr.write("AssertionError: missing card\n");
    process.stderr.write(${JSON.stringify(privatePath + "\n" + credential + "\n")});
    process.exitCode = 1;
  `]);
  const result = await f.runner(5_000).run(repo, f.attempt, new AbortController().signal);
  assert.equal(result.state, "failed");
  assert.deepEqual(result.failing_tests, ["reads the card"]);
  assert.match(result.log_excerpt ?? "", /AssertionError: missing card/);
  assert.ok(!result.log_excerpt?.includes(privatePath));
  assert.ok(!result.log_excerpt?.includes(credential));
  assert.ok(!result.log_excerpt?.includes("x".repeat(100)));
});

function substituteSandbox(t: TestContext, executable: string, args: string[], started?: (pid: number) => void): void {
  const spawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, "spawn", (command: string, argv: string[], options: SpawnOptions) => {
    if (command !== "/usr/bin/bwrap") return spawn(command, argv, options);
    const child = spawn(executable, args, options);
    if (child.pid !== undefined) started?.(child.pid);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

for (const code of ["ENOENT", "EACCES"] as const) {
  test(`runner reports a short reason when Bubblewrap fails to spawn with ${code}`, async (t) => {
    const f = await fixture(t, "process.exit(0);");
    const inaccessible = join(f.root, "no-execute");
    await writeFile(inaccessible, "");
    substituteSandbox(t, code === "ENOENT" ? join(f.root, "missing-sandbox") : inaccessible, []);
    const result = await f.runner(5_000).run(repo, f.attempt, new AbortController().signal);
    assert.deepEqual(result, {
      state: "failed", attempt_id: 1, checked_out_sha: f.attempt.candidate_sha,
      reason: code === "ENOENT" ? "Bubblewrap is unavailable on the gate host." : "The runner could not start Bubblewrap.",
    });
  });
}

test("runner logs a cleanup failure and preserves the gate result", async (t) => {
  const f = await fixture(t, "process.exit(0);");
  substituteSandbox(t, "/usr/bin/true", []);
  const warn = t.mock.method(console, "warn", () => {});
  const remove = fs.rm;
  const mock = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
    if (String(args[0]).startsWith(join(f.tempRoot, "app-gate-"))) throw new Error("fixture cleanup failure");
    await remove(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const result = await f.runner(5_000).run(repo, f.attempt, new AbortController().signal);
  assert.equal(result.state, "passed");
  assert.equal(warn.mock.callCount(), 1);
});

test("runner startup sweeps abandoned scratch directories and keeps active and unrelated entries", async (t) => {
  const f = await fixture(t, "process.exit(0);");
  const active = `app-gate-${process.pid}-abcdef`;
  const stale = ["app-gate-2147483647-abcdef", "app-gate-abcdef"];
  const freshLegacy = "app-gate-ghijkl";
  await Promise.all([active, ...stale, freshLegacy, "unrelated"].map((entry) => mkdir(join(f.tempRoot, entry))));
  const old = new Date(Date.now() - 26 * 24 * 60 * 60_000);
  await utimes(join(f.tempRoot, stale[1]!), old, old);
  f.runner(5_000);
  const limit = Date.now() + 1_000;
  let entries = await readdir(f.tempRoot);
  while (entries.some((name) => stale.includes(name)) && Date.now() < limit) {
    await delay(10);
    entries = await readdir(f.tempRoot);
  }
  assert.deepEqual(entries.sort(), [active, freshLegacy, "unrelated"].sort());
});

test("runner settles as failed when stopping its gate process is denied", async (t) => {
  const f = await fixture(t, "process.exit(0);");
  const kill = process.kill;
  let childPid: number | undefined;
  substituteSandbox(t, "/usr/bin/sleep", ["30"], (pid) => { childPid = pid; });
  t.mock.method(process, "kill", (pid: number, signal?: Parameters<typeof process.kill>[1]) => {
    if (pid === -(childPid ?? 0)) throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    return kill(pid, signal);
  });
  const controller = new AbortController();
  const work = f.runner(5_000).run(repo, f.attempt, controller.signal);
  try {
    const limit = Date.now() + 1_000;
    while (!childPid && Date.now() < limit) await delay(10);
    assert.ok(childPid, "the gate process started");
    controller.abort();
    const timer = new AbortController();
    try {
      const result = await Promise.race([work, delay(1_500, undefined, { signal: timer.signal })]);
      assert.deepEqual(result, { state: "failed", attempt_id: 1, checked_out_sha: f.attempt.candidate_sha,
        reason: "The gate process could not be stopped." });
    } finally {
      timer.abort();
    }
    assert.deepEqual(await readdir(f.tempRoot), []);
  } finally {
    controller.abort();
    if (childPid !== undefined) kill(-childPid, "SIGKILL");
    await work;
  }
});
