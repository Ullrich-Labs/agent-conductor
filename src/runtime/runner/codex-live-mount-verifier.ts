import { spawn } from "node:child_process";
import { closeSync, fstatSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { join } from "node:path";
import { watchCodexLauncher } from "./codex-live-lifetime.ts";
import { inspectInheritedFile, inspectLinuxMountSource, parseLinuxMountInfo, pinLinuxMountSource,
  verifyPrivateWorkerMounts } from "./linux-mounts.ts";
import { WORKER_PROVIDER_FD, type LiveMountHandoff } from "./worker-sandbox.ts";
import { readMessage } from "./wire.ts";

/** The launcher invokes this trusted helper only after unshare has made mounts recursively private. */
async function run({ parentNamespace, handoff }: { parentNamespace: string; handoff: LiveMountHandoff }) {
  const namespace = readlinkSync("/proc/self/ns/mnt");
  const snapshot = readFileSync("/proc/self/mountinfo", "utf8");
  const opened: number[] = [];
  function pin(path: string) {
    if (path !== realpathSync(path)) throw new Error("Codex worker mount path changed.");
    const fd = pinLinuxMountSource(path);
    opened.push(fd);
    return fd;
  }
  function protectedMount(source: LiveMountHandoff["broker"]) {
    const mount = inspectLinuxMountSource(source.path, pin(source.path));
    if (mount.identities[0] !== source.identity) throw new Error("Codex private mount identity changed.");
    return mount;
  }

  let worker: ReturnType<typeof spawn>;
  try {
    const broker = protectedMount(handoff.broker);
    const state = protectedMount(handoff.state);
    const reports = protectedMount(handoff.reports);
    const socketPath = join(broker.path, "provider.sock");
    if (handoff.sources.length < 2 || handoff.sources.at(-1) !== socketPath) throw new Error("Missing Codex socket mount.");
    const { readme } = handoff;
    const readmeIndex = readme.slot - WORKER_PROVIDER_FD;
    const readmeArgument = handoff.args.indexOf("/work/README.md");
    if (readmeIndex <= 0 || readmeIndex >= handoff.sources.length - 1 || handoff.sources[readmeIndex] !== readme.path ||
        handoff.args[readmeArgument - 2] !== "--ro-bind-fd" ||
        handoff.args[readmeArgument - 1] !== String(readme.slot)) throw new Error("Invalid Codex trial README mount.");
    const fds = handoff.sources.map((path, index) => {
      const inherited = WORKER_PROVIDER_FD + index;
      if (index === 0 || index === readmeIndex) return inherited;
      const original = fstatSync(inherited, { bigint: true });
      const fd = pin(path);
      const current = fstatSync(fd, { bigint: true });
      if (original.dev !== current.dev || original.ino !== current.ino) {
        throw new Error("Codex worker mount source changed.");
      }
      return fd;
    });
    const table = parseLinuxMountInfo(snapshot);
    const sources = handoff.sources.map((path, index) => index === 0 || index === readmeIndex
      ? inspectInheritedFile(path, fds[index], table) : inspectLinuxMountSource(path, fds[index]));
    if (sources[readmeIndex].identities[0] !== readme.identity) throw new Error("Codex trial README identity changed.");
    const socket = sources.pop()!;
    if (!fstatSync(fds.at(-1)!).isSocket() || socket.mountId !== broker.mountId) throw new Error("Invalid Codex socket mount.");
    verifyPrivateWorkerMounts(parentNamespace, namespace, snapshot, broker, state, reports, sources);
    if (snapshot !== readFileSync("/proc/self/mountinfo", "utf8")) throw new Error("Codex worker mount table changed.");

    // The executable and README remain the exact descriptors verified by the operator.
    // The other mount descriptors are re-opened and verified inside this namespace.
    for (let index = 1; index < handoff.sources.length; index++) {
      if (index !== readmeIndex) closeSync(WORKER_PROVIDER_FD + index);
    }
    worker = spawn("/usr/bin/bwrap", handoff.args, {
      stdio: [0, 1, "ignore", "pipe", ...fds],
      env: { PATH: "/usr/bin:/bin", LANG: "C" },
    });
  } finally {
    for (const fd of opened) closeSync(fd);
  }

  const closed = new Promise<number | null>((resolve) => {
    worker.on("error", () => {});
    worker.once("close", resolve);
  });
  try {
    const ready = await readMessage(worker.stdio[3] as Readable, 8192);
    writeFileSync(3, JSON.stringify({ monitor: worker.pid, ready }));
    closeSync(3);
  } catch {
    worker.kill("SIGKILL");
    await closed;
    return 1;
  }
  return (await closed) ?? 1;
}

try {
  const input = JSON.parse(process.argv[2]);
  const disarm = await watchCodexLauncher(input.lifetimeFd);
  try { process.exitCode = await run(input); }
  finally { disarm(); }
} catch {
  // Mount or process diagnostics can contain private paths.
  process.exitCode = 1;
}
