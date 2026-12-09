import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { closeSync, mkdirSync, readlinkSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cliCommand } from "../cli-ssh.ts";
import { readRehearsalReply } from "./approved-codex-rehearsal.ts";
import { CODEX_LAUNCH_GRANT } from "./codex-live-lifetime.ts";
import { startLiveCodexBroker } from "./codex-live-broker.ts";
import { claimCodexLaunchPreflight, codexRuntimeSha256, verifyCodexExecutableFd } from "./codex-live-operator.ts";
import { CodexTrialRefusal } from "./codex-trial-refusal.ts";
import { bindProvisionedCodex, launchSeal, prepareCodexProvisioning } from "./launch.ts";
import { copyNativeHistory, nativeStoreStamp, sameNativeStore } from "./native-store.ts";
import { processGone } from "./platform.ts";
import { REHEARSAL_PROMPT } from "./rehearsal-transport.ts";
import { planWorkerSandbox, WORKER_PROVIDER_FD, type WorkerSandboxPlan } from "./worker-sandbox.ts";
import { sandboxIdentity } from "./sandbox-identity.ts";

type WorkerMounts = ReturnType<WorkerSandboxPlan["pinLiveBrokerMounts"]>;

export function codexLiveLauncherFiles() {
  return [fileURLToPath(import.meta.url),
    fileURLToPath(new URL("./codex-live-mount-verifier" + extname(import.meta.url), import.meta.url))] as const;
}

/** Transfer the sealed executable at fd 4 and the broker's mounts starting at fd 5. */
export function spawnLiveCodexWorker(executableFd: number, mounts: WorkerMounts,
  start: (program: string, args: string[], options: SpawnOptions) => ChildProcess = spawn): ChildProcess {
  try {
    return start("/usr/bin/unshare", ["--user", "--map-current-user", "--mount", "--propagation", "private", "--",
      "/usr/bin/prlimit", "--core=0:0", "--", process.execPath,
      codexLiveLauncherFiles()[1],
      JSON.stringify({ parentNamespace: readlinkSync("/proc/self/ns/mnt"),
        lifetimeFd: WORKER_PROVIDER_FD + mounts.fds.length + 1,
        handoff: { args: mounts.args, sources: mounts.sources, broker: mounts.broker, state: mounts.state,
          reports: mounts.reports, readme: mounts.readme } })], {
      stdio: ["pipe", "pipe", "ignore", "pipe", executableFd, ...mounts.fds, "pipe"],
      detached: true, cwd: "/", env: { PATH: "/usr/bin:/bin", LANG: "C" },
    });
  } finally {
    try { mounts.close(); }
    finally { closeSync(executableFd); }
  }
}

/** The local operator is the sole issuer of the proof required by the launcher and broker. */
export async function launchLiveCodexTrial(proof: object) {
  const approved = claimCodexLaunchPreflight(proof);
  const { configPath, executable, executableFd, nativeStore, scratch, signal } = approved;
  const cancel = new AbortController();
  // Keep caller-supplied abort reasons outside diagnostics.
  const stop = () => cancel.abort();
  const deadline = AbortSignal.any([cancel.signal, AbortSignal.timeout(60_000)]);
  signal.throwIfAborted();
  signal.addEventListener("abort", stop, { once: true });
  let broker: Awaited<ReturnType<typeof startLiveCodexBroker>> | undefined;
  try {
    if (!sameNativeStore(nativeStore, nativeStoreStamp(nativeStore.path, nativeStore.history, nativeStore.session))) {
      throw new Error("Codex trial session no longer matches the selected rollout.");
    }
    const home = join(scratch, "home");
    mkdirSync(home, { mode: 0o700 });
    copyNativeHistory(nativeStore, home);
    const command = cliCommand({ provider: "codex", model: "gpt-6.2-sol", effort: "high",
      permissionMode: "read-only", speed: "standard" }, REHEARSAL_PROMPT, false);
    const draft = prepareCodexProvisioning(executable, { reference: nativeStore.session, key: "live-trial", command },
      join(scratch, "config"), true);
    const launch = bindProvisionedCodex(draft, nativeStore);
    const plan = planWorkerSandbox(launch, true, scratch, scratch,
      { home, socket: join(dirname(configPath), "provider.sock"), live: true, readme: approved.readme });
    if (launchSeal(launch, executableFd) !== launch.seal) throw new CodexTrialRefusal("executable-digest");
    if (codexRuntimeSha256(approved.entrypoint) !== approved.runtimeSha256) throw new CodexTrialRefusal("runtime-integrity");
    broker = await startLiveCodexBroker(configPath, deadline, plan, proof);
    verifyCodexExecutableFd(executableFd, approved.executableSha256);
    if (launchSeal(launch, executableFd) !== launch.seal) throw new CodexTrialRefusal("executable-digest");
    if (codexRuntimeSha256(approved.entrypoint) !== approved.runtimeSha256) throw new CodexTrialRefusal("runtime-integrity");
    const mounts = broker.workerArgs(executableFd);
    const child = spawnLiveCodexWorker(approved.takeExecutable(), mounts);
    const lifetime = child.stdio.at(-1) as Writable;
    const kill = () => { lifetime.destroy(); };
    lifetime.on("error", kill);
    const exited = new Promise<number | null>((resolve) => {
      child.once("close", resolve);
      child.on("error", kill);
    });
    deadline.addEventListener("abort", kill, { once: true });
    child.stdin!.on("error", kill);
    const reply = readRehearsalReply(child.stdout!, nativeStore.session, kill);
    try {
      if (child.pid === undefined) throw new Error("Codex worker verifier could not start.");
      broker.guardWorkerGroup(child.pid);
      deadline.throwIfAborted();
      lifetime.write(CODEX_LAUNCH_GRANT);
      const sandbox = await sandboxIdentity(child.stdio[3] as Readable, child.pid, true);
      deadline.throwIfAborted();
      child.stdin!.end(REHEARSAL_PROMPT);
      const [exit, response] = await Promise.all([exited, reply]);
      const exitBy = performance.now() + 1000;
      while (!processGone(sandbox.pid, sandbox.started) && performance.now() < exitBy) await delay(25);
      if (deadline.aborted || exit !== 0 || !response || !broker.completed() || !processGone(sandbox.pid, sandbox.started)) {
        throw new Error("Unconfirmed Codex trial outcome.");
      }
      return { attempt: broker.attempt, reply: response.text, session: nativeStore.session,
        rolloutDigest: nativeStore.contents, exited: true as const };
    } catch {
      throw new Error("Codex live trial worker did not complete safely.");
    } finally {
      deadline.removeEventListener("abort", kill);
      if (child.exitCode === null && child.signalCode === null) kill();
      await exited;
    }
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    await broker?.close();
  }
}
