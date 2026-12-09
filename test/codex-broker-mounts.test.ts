import assert from "node:assert/strict";
import fs, { closeSync, fstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertWorkerMountIsolation, parseLinuxMountInfo, pinLinuxMountSource } from "../src/runtime/runner/linux-mounts.ts";

const mounts = [
  "10 1 8:1 / / rw - ext4 fixture rw",
  "11 10 0:42 / /private\\040broker rw - tmpfs fixture rw",
  "12 10 0:42 /sessions /worker/cli-home rw - tmpfs fixture rw",
  "13 10 0:42 /sessions/attempt /worker/project/deeper/mirror rw - tmpfs fixture rw",
  "14 11 8:1 /worker/assets /private\\040broker/sessions/attempt/assets rw - ext4 fixture rw",
  "15 10 0:5 net:[1234] /run/fixture-net rw - nsfs fixture rw",
].join("\n") + "\n";
const broker = { path: "/private broker/sessions/attempt", mountId: "11", identities: ["42:71", "42:55", "42:2", "1:2"] };
const project = { path: "/worker/project", mountId: "10", identities: ["1:80", "1:8", "1:2"] };

test("mountinfo decodes escaped names and detects bind aliases with different mount IDs", () => {
  const table = parseLinuxMountInfo(mounts);
  assert.equal(table.get("11")?.point, "/private broker");
  assert.throws(() => assertWorkerMountIsolation(broker, [
    { path: "/worker/cli-home", mountId: "12", identities: ["42:55", "1:8", "1:2"] },
  ], table), /worker mount/i);
  assert.throws(() => parseLinuxMountInfo(mounts + mounts), /mount table/i);
});

test("mountinfo keeps filesystem types and refuses layered and user-space worker mounts", () => {
  const source = { path: "/worker/cli home/session", mountId: "16", identities: ["45:5", "45:2", "1:8", "1:2"] };
  for (const filesystem of ["overlay", "overlayfs", "fuse", "fuse.sshfs", "fuseblk", "aufs", "unionfs", "virtiofs", "unknown-fs"]) {
    const line = "16 10 0:45 / /worker/cli\\040home rw - " + filesystem + " fixture rw\n";
    const table = parseLinuxMountInfo(mounts + line);
    assert.equal(table.get("16")?.point, "/worker/cli home");
    assert.equal(table.get("16")?.filesystem, filesystem);
    assert.throws(() => assertWorkerMountIsolation(broker, [source], table), /unsupported worker filesystem/i);
  }
});

test("a native worker mount cannot bypass an unsafe ancestor or an unsafe recursive child mount", () => {
  const source = { path: "/worker/cli home/session", mountId: "17", identities: ["46:6", "45:2", "1:8", "1:2"] };
  const native = "17 16 0:46 / /worker/cli\\040home/session rw - tmpfs fixture rw\n";
  for (const line of [
    "16 10 0:45 / /worker/cli\\040home rw - overlay fixture rw\n",
    "16 17 0:45 / /worker/cli\\040home/session/deeper/mirror rw - fuse.mergerfs fixture rw\n",
  ]) {
    assert.throws(() => assertWorkerMountIsolation(broker, [source], parseLinuxMountInfo(mounts + line + native)),
      /unsupported worker filesystem/i);
  }
  const unrelated = "16 10 0:45 / /unrelated\\040mount rw - overlay fixture rw\n";
  assert.doesNotThrow(() => assertWorkerMountIsolation(broker, [source], parseLinuxMountInfo(mounts + unrelated + native.replace("17 16", "17 10"))));
});

test("the broker refuses its mount ID even for a sibling directory", () => {
  assert.throws(() => assertWorkerMountIsolation(broker, [
    { path: "/private broker/unrelated", mountId: "11", identities: ["42:81", "42:2", "1:2"] },
  ], parseLinuxMountInfo(mounts)), /shares the broker mount/i);
});

test("worker aliases hidden below its source and broker aliases hidden below the broker both fail closed", () => {
  const table = parseLinuxMountInfo(mounts);
  assert.throws(() => assertWorkerMountIsolation(broker, [project], table), /worker mount/i);
  assert.throws(() => assertWorkerMountIsolation(broker, [
    { path: "/worker/assets", mountId: "10", identities: ["1:90", "1:8", "1:2"] },
  ], table), /worker mount/i);
  assert.doesNotThrow(() => assertWorkerMountIsolation(broker, [
    { path: "/worker/other-project", mountId: "10", identities: ["1:91", "1:8", "1:2"] },
  ], table));
});

test("a physical directory identity in either ancestor chain blocks an alias", () => {
  const table = parseLinuxMountInfo(mounts);
  for (const identities of [["1:80", "42:71", "1:8", "1:2"], ["42:55", "1:8", "1:2"]]) {
    assert.throws(() => assertWorkerMountIsolation(broker, [
      { path: "/worker/other-project", mountId: "10", identities },
    ], table), /worker mount/i);
  }
});

test("a source swapped between lookup and open is refused", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mount-swap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  mkdirSync(source);
  const originalOpen = openSync;
  const hook = t.mock.method(fs, "openSync", (...args: Parameters<typeof originalOpen>) => {
    if (args[0] === source) {
      renameSync(source, join(root, "original"));
      mkdirSync(source);
    }
    return originalOpen(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => pinLinuxMountSource(source), /mount source changed/i);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("mount descriptors retain the verified tree after its path is replaced", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mount-fd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "fixture"), "verified");
  const fd = pinLinuxMountSource(source);
  t.after(() => closeSync(fd));
  renameSync(source, join(root, "original"));
  mkdirSync(source);
  writeFileSync(join(source, "fixture"), "replacement");
  assert.equal(readFileSync("/proc/self/fd/" + fd + "/fixture", "utf8"), "verified");
  assert.equal(fstatSync(fd).isDirectory(), true);
  if (process.env.APP_TEST_OPENSSH === "1") {
    const worker = spawnSync("/usr/bin/bwrap", [
      "--unshare-all", "--unshare-user", "--disable-userns", "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib",
      "--symlink", "usr/lib64", "/lib64", "--ro-bind-fd", "3", "/work", "--",
      "/usr/bin/cat", "/work/fixture",
    ], { stdio: ["ignore", "pipe", "pipe", fd], encoding: "utf8" });
    assert.equal(worker.status, 0, worker.stderr);
    assert.equal(worker.stdout, "verified");
  }
});

test("the live worker plan refuses a real nested bind alias and hands off descriptors for safe mounts", {
  skip: process.env.APP_TEST_OPENSSH !== "1" && "requires Linux Bubblewrap",
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), "mount-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "broker"));
  mkdirSync(join(root, "ledger"));
  mkdirSync(join(root, "reports"));
  mkdirSync(join(root, "worker", "tainted", "inner"), { recursive: true });
  mkdirSync(join(root, "worker", "checkout"));
  mkdirSync(join(root, "worker", "home"));
  writeFileSync(join(root, "worker", "checkout", "README.md"), "synthetic checkout");
  writeFileSync(join(root, "worker", "home", "config.toml"), "");
  const code = new URL("../src/runtime/runner/", import.meta.url);
  const runtime = realpathSync(process.execPath);
  const worker = spawnSync("/usr/bin/bwrap", [
    "--unshare-all", "--unshare-user", "--disable-userns", "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--proc", "/proc",
    "--ro-bind", runtime, "/runtime/node", "--ro-bind", fileURLToPath(code), "/code",
    "--bind", join(root, "broker"), "/broker", "--bind", join(root, "worker"), "/worker",
    "--ro-bind", join(root, "ledger"), "/ledger", "--ro-bind", join(root, "reports"), "/reports",
    "--ro-bind", join(root, "broker"), "/worker/tainted/inner", "--",
    "/runtime/node", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { closeSync, fstatSync, openSync, readlinkSync } from "node:fs";
      import { createServer } from "node:net";
      import { once } from "node:events";
      import { planWorkerSandbox, WORKER_PROVIDER_FD } from "/code/worker-sandbox.ts";
      import { inspectLinuxMountSource, pinLinuxMountSource } from "/code/linux-mounts.ts";

      const socket = "/broker/provider.sock";
      const fd = openSync("/broker", "r");
      const ledgerFd = openSync("/ledger", "r");
      const reportsFd = openSync("/reports", "r");
      const ledger = inspectLinuxMountSource("/ledger", ledgerFd);
      const reports = inspectLinuxMountSource("/reports", reportsFd);
      const readmePath = "/worker/checkout/README.md";
      const readmeFd = openSync(readmePath, "r");
      const { dev, ino } = fstatSync(readmeFd, { bigint: true });
      const readme = { path: readmePath, fd: readmeFd, identity: dev + ":" + ino };
      const executable = openSync("/runtime/node", "r");
      const launch = { home: "/worker/home", executable: "/runtime/node", environment: {}, args: [],
        nativeStore: { path: "/worker/home" } };
      const plan = (home) => planWorkerSandbox(launch, true, "/worker", "/worker", { home, socket, live: true, readme });
      const directory = inspectLinuxMountSource("/broker", fd);
      const server = createServer();
      try {
        assert.throws(() => plan("/worker/tainted").checkLiveBrokerMounts(directory, socket), /overlaps a worker mount/);
        const safe = plan("/worker/home");
        safe.checkLiveBrokerMounts(directory, socket, ledger, reports, executable);
        server.listen(socket);
        await once(server, "listening");
        const socketFd = pinLinuxMountSource(socket);
        try {
          const handoff = safe.pinLiveBrokerMounts(directory, socket, executable, ledger, reports, socketFd);
          try {
            assert.equal(handoff.reports.path, reports.path);
            assert.equal(handoff.readme.identity, readme.identity);
            assert.equal(handoff.fds[handoff.readme.slot - WORKER_PROVIDER_FD - 1], readmeFd);
            for (const [destination, source, option] of [
              ["/work/README.md", readmePath, "--ro-bind-fd"],
              ["/cli-home", "/worker/home", "--bind-fd"],
              ["/offline-provider.sock", socket, "--ro-bind-fd"],
            ]) {
              const target = handoff.args.indexOf(destination);
              assert.equal(handoff.args[target - 2], option);
              const inherited = Number(handoff.args[target - 1]);
              const pinned = handoff.fds[inherited - WORKER_PROVIDER_FD - 1];
              assert.equal(readlinkSync("/proc/self/fd/" + pinned), source);
            }
          } finally {
            handoff.close();
          }
        } finally {
          closeSync(socketFd);
        }
      } finally {
        server.close();
        closeSync(executable);
        closeSync(readmeFd);
        closeSync(reportsFd);
        closeSync(ledgerFd);
        closeSync(fd);
      }
    `,
  ], { encoding: "utf8", timeout: 8_000 });
  assert.equal(worker.status, 0, worker.stderr);
});
