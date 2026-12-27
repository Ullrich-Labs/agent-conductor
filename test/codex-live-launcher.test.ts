import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as mountPolicy from "../src/runtime/runner/linux-mounts.ts";
import { processGone, processGroup } from "../src/runtime/runner/platform.ts";
import { spawnLiveCodexWorker } from "../src/runtime/runner/codex-live-launcher.ts";
import { copyCodexTrialExecutable, pinCodexTrialReadme, verifyCodexExecutableFd } from "../src/runtime/runner/codex-live-operator.ts";
import { createCodexTrialSnapshot, verifyCodexTrialCheckout } from "../src/runtime/runner/git.ts";
import { planWorkerSandbox } from "../src/runtime/runner/worker-sandbox.ts";

test("the live worker inherits the exact mount slots after private namespace setup", async () => {
  const executable = openSync("/dev/zero", "r");
  const sources = ["/dev/null", "/dev/urandom"].map((path) => openSync(path, "r"));
  const args = ["--ro-bind-fd", "4", "/runtime/provider", "--ro-bind-fd", "5", "/work", "--ro-bind-fd", "6", "/offline-provider.sock"];
  const expected = [executable, ...sources].map((fd) => fstatSync(fd).rdev);
  const handoff = { args, sources: ["/dev/zero", "/dev/null", "/dev/urandom"],
    broker: { path: "/synthetic/broker", identity: "1:2" },
    state: { path: "/synthetic/state", identity: "1:3" },
    reports: { path: "/synthetic/reports", identity: "1:4" },
    readme: { path: "/dev/null", identity: "1:5", slot: 5 } };
  const child = spawnLiveCodexWorker(executable, {
    ...handoff, fds: sources, close: () => sources.forEach((fd) => closeSync(fd)),
  }, (program, command, options) => {
    assert.equal(program, "/usr/bin/unshare");
    assert.deepEqual(command.slice(0, 6), ["--user", "--map-current-user", "--mount", "--propagation", "private", "--"]);
    assert.equal(command.at(-3), process.execPath);
    assert.match(command.at(-2) ?? "", /codex-live-mount-verifier\.(?:js|ts)$/);
    const verification = JSON.parse(command.at(-1) ?? "");
    assert.deepEqual(verification.handoff, handoff);
    assert.match(verification.parentNamespace, /^mnt:\[\d+\]$/);
    return spawn(process.execPath, ["--input-type=module", "-e", `
      import { fstatSync } from 'node:fs';
      process.stdout.write(JSON.stringify([4, 5, 6].map((fd) => fstatSync(fd).rdev)));
    `], options);
  });
  for (const fd of [executable, ...sources]) assert.throws(() => fstatSync(fd), { code: "EBADF" });
  const chunks: Buffer[] = [];
  child.stdout!.on("data", (chunk: Buffer) => chunks.push(chunk));
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), expected);
});

test("worker descriptors are closed if process creation throws", () => {
  const executable = openSync("/dev/zero", "r");
  const source = openSync("/dev/null", "r");
  assert.throws(() => spawnLiveCodexWorker(executable, {
    args: [], sources: [],
    broker: { path: "/synthetic/broker", identity: "1:2" },
    state: { path: "/synthetic/state", identity: "1:3" },
    reports: { path: "/synthetic/reports", identity: "1:4" },
    readme: { path: "/dev/null", identity: "1:5", slot: 5 },
    fds: [source], close: () => closeSync(source),
  }, () => { throw new Error("synthetic spawn failure"); }), /synthetic spawn failure/);
  for (const fd of [executable, source]) assert.throws(() => fstatSync(fd), { code: "EBADF" });
});

for (const bubblewrap of [false, true]) {
  test("killing the launcher terminates " + (bubblewrap ? "Bubblewrap and its sandbox" : "the verifier's process group"), {
    skip: bubblewrap && process.env.APP_TEST_OPENSSH !== "1" && "requires Linux Bubblewrap",
    timeout: 7000,
  }, async (t) => {
    const launcher = new URL("../src/runtime/runner/codex-live-launcher.ts", import.meta.url).href;
    const watchdog = new URL("../src/runtime/runner/codex-live-lifetime.ts", import.meta.url).href;
    const platform = new URL("../src/runtime/runner/platform.ts", import.meta.url).href;
    const wire = new URL("../src/runtime/runner/wire.ts", import.meta.url).href;
    const command = bubblewrap ? ["/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent",
      "--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
      "--info-fd", "3", "--", "/usr/bin/sleep", "30"] : ["/usr/bin/sleep", "30"];
    const verifierCode = `
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      import { processStart } from ${JSON.stringify(platform)};
      import { watchCodexLauncher } from ${JSON.stringify(watchdog)};
      import { readMessage } from ${JSON.stringify(wire)};
      const done = await watchCodexLauncher(5);
      const [program, ...args] = ${JSON.stringify(command)};
      const sandbox = spawn(program, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
      const closed = once(sandbox, 'close');
      const nativePid = ${bubblewrap} ? (await readMessage(sandbox.stdio[3]))['child-pid'] : sandbox.pid;
      console.log(JSON.stringify({ group: process.pid, members: [sandbox.pid, nativePid].map((pid) => [pid, processStart(pid)]) }));
      await closed;
      done();
    `;
    const launcherCode = `
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      import { openSync } from 'node:fs';
      import { spawnLiveCodexWorker } from ${JSON.stringify(launcher)};
      const child = spawnLiveCodexWorker(openSync('/dev/null', 'r'), {
        args: [], sources: [], fds: [], close() {},
      }, (_program, _args, options) => spawn(process.execPath,
        ['--input-type=module', '-e', ${JSON.stringify(verifierCode)}], options));
      child.stdout.pipe(process.stdout);
      child.stdio[5].write('G');
      await once(child, 'close');
    `;
    const parent = spawn(process.execPath, ["--input-type=module", "-e", launcherCode], { stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => { parent.kill("SIGKILL"); });
    const diagnostic = once(parent, "close");
    const [output] = await Promise.race([
      once(parent.stdout, "data"),
      diagnostic.then(() => { throw new Error("Synthetic verifier did not start."); }),
    ]);
    const { group, members } = JSON.parse(String(output)) as { group: number; members: [number, string][] };
    for (const [pid, started] of members) {
      assert.equal(processGone(pid, started), false);
      assert.equal(processGroup(pid), group);
    }
    t.after(() => {
      for (const [pid, started] of members) {
        if (processGone(pid, started)) continue;
        // The process can end between the check and the signal.
        try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    });
    parent.kill("SIGKILL");
    await diagnostic;
    const alive = () => members.some(([pid, started]) => !processGone(pid, started));
    const deadline = performance.now() + 2500;
    while (alive() && performance.now() < deadline) await delay(20);
    assert.equal(alive(), false);
  });
}

test("the private namespace verifier refuses incoming propagation and new nested aliases", () => {
  const parent = "mnt:[12]";
  const current = "mnt:[13]";
  const snapshot = [
    "10 1 8:1 / / rw - ext4 fixture rw",
    "11 10 8:2 / /broker rw - ext4 fixture rw",
  ].join("\n");
  const broker = { path: "/broker", mountId: "11", identities: ["2:9", "1:2"] };
  const state = { path: "/state", mountId: "10", identities: ["1:4", "1:2"] };
  const reports = { path: "/reports", mountId: "10", identities: ["1:5", "1:2"] };
  const worker = { path: "/tree", mountId: "10", identities: ["1:3", "1:2"] };
  const check = (mounts: string, namespace = current) =>
    mountPolicy.verifyPrivateWorkerMounts(parent, namespace, mounts, broker, state, reports, [worker]);
  assert.doesNotThrow(() => check(snapshot));
  assert.throws(() => check(snapshot, parent), /private mount namespace/);
  assert.throws(() => check(snapshot.replace("rw -", "rw master:8 -")), /propagat/);
  assert.throws(() => check(snapshot + "\n12 10 8:2 / /tree/subdir/new-bind rw - ext4 fixture rw"), /worker mount/);
  assert.throws(() => check(snapshot + "\n12 10 8:1 /state /tree/subdir/new-bind rw - ext4 fixture rw"), /worker mount/);
  assert.throws(() => check(snapshot + "\n12 10 8:1 /reports /tree/subdir/new-bind rw - ext4 fixture rw"), /worker mount/);
});

test("the child receives the verified executable copy after the original is changed in place and replaced", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "trial-fd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "provider");
  writeFileSync(path, "approved bytes");
  const copy = join(root, "copy");
  const approvedDigest = createHash("sha256").update("approved bytes").digest("hex");
  const executable = copyCodexTrialExecutable(path, copy, approvedDigest);
  assert.equal(fstatSync(executable).mode & 0o777, 0o500);
  writeFileSync(path, "original inode changed");
  renameSync(path, join(root, "original"));
  writeFileSync(path, "replacement bytes");
  const replacement = openSync(path, "r");
  try {
    assert.throws(() => verifyCodexExecutableFd(replacement, approvedDigest), { code: "executable-digest" });
    verifyCodexExecutableFd(executable, approvedDigest);
  } finally {
    closeSync(replacement);
  }
  const child = spawnLiveCodexWorker(executable, {
    args: [], sources: [], fds: [], close() {},
    broker: { path: "/synthetic/broker", identity: "1:2" },
    state: { path: "/synthetic/state", identity: "1:3" },
    reports: { path: "/synthetic/reports", identity: "1:4" },
    readme: { path: "/synthetic/README.md", identity: "1:5", slot: 5 },
  }, (_program, _args, options) => spawn(process.execPath, ["--input-type=module", "-e",
    "process.stdout.write((await import('node:fs')).readFileSync(4));"], options));
  const chunks: Buffer[] = [];
  child.stdout!.on("data", (chunk: Buffer) => chunks.push(chunk));
  assert.equal((await once(child, "close"))[0], 0);
  assert.equal(Buffer.concat(chunks).toString(), "approved bytes");
});

test("the private read-only worker mount exposes the verified README and excludes Git metadata", {
  skip: process.env.APP_TEST_OPENSSH !== "1" && "requires Linux Bubblewrap",
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), "trial-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, "source");
  mkdirSync(repository);
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: repository, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8",
  }).trim();
  git("init", "-q", "--template=", "--initial-branch=main");
  writeFileSync(join(repository, "README.md"), "# Approved readme\n");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "-qm", "Fixture");
  git("remote", "add", "origin", "https:" + "//user:synthetic-redaction-fixture@invalid/repo");
  mkdirSync(join(repository, ".git/logs"), { recursive: true });
  writeFileSync(join(repository, ".git/logs/HEAD"), "synthetic log contents");
  const commit = git("rev-parse", "HEAD");
  const snapshot = join(root, "checkout");
  const readme = verifyCodexTrialCheckout(repository, commit);
  const expected = createHash("sha256").update("# Approved readme\n").digest("hex");
  createCodexTrialSnapshot(snapshot, readme, expected);
  const pinned = pinCodexTrialReadme(join(snapshot, "README.md"), expected);
  t.after(() => closeSync(pinned.fd));
  writeFileSync(join(repository, "README.md"), "# Source changed\n");
  const { args } = planWorkerSandbox({ executable: "/usr/bin/true", home: root, environment: {}, args: [] },
    true, root, root, { home: root, socket: join(root, "provider.sock"), live: true, readme: pinned });
  const mount = args.indexOf("/work/README.md");
  assert.deepEqual(args.slice(mount - 2, mount + 1), ["--ro-bind", join(snapshot, "README.md"), "/work/README.md"]);
  assert.equal(args.includes(snapshot), false);
  renameSync(pinned.path, join(snapshot, "original"));
  writeFileSync(pinned.path, "# Snapshot path replaced\n");
  assert.throws(() => mountPolicy.inspectInheritedFile(pinned.path, pinned.fd,
    mountPolicy.parseLinuxMountInfo(readFileSync("/proc/self/mountinfo", "utf8"))), /mount source changed/);
  const result = execFileSync("/usr/bin/bwrap", ["--unshare-all", "--die-with-parent", "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64", "--dir", "/work", "--ro-bind-fd", "3", "/work/README.md",
    "--", "/usr/bin/sh", "-ec",
    "test ! -e /work/.git/config && test ! -e /work/.git/logs && test ! -e /work/.git && cat /work/README.md"],
  { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe", pinned.fd] });
  assert.equal(result, "# Approved readme\n");
});
