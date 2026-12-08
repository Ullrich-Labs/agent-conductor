import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync,
  writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { readJson, RequestError } from "../../auth/http.ts";
import { cliRecord } from "../cli-config.ts";
import { verifiedCliProfile, type CliCommand } from "../cli-ssh.ts";
import { REPORT_PATH } from "../reports.ts";
import { fakeProviderRelay, type FakeProviderAccess } from "./fake-provider-relay.ts";
import { makeWorktree } from "./git.ts";
import { digest, findRun, findTurn, locked, openJournal, retryBusy, revision, type RunnerConfig } from "./journal.ts";
import { controlPath, readMessage } from "./wire.ts";
import { processGone, processStart, SYSTEM_MOUNTS } from "./platform.ts";
import { bindProvisionedCodex, launchSeal, prepareCodexProvisioning, prepareLaunch, type LaunchVerifier, type TrustedLaunch } from "./launch.ts";
import { nativeLaunchVerifier, provisionCodexSession } from "./native.ts";
import { copyNativeHistory, readNativeStore } from "./native-store.ts";
import { clearRelayProxyEnvironment, postDirect } from "./relay-http.ts";
import { approvedCodexRehearsalProvider, readRehearsalReply } from "./approved-codex-rehearsal.ts";
import { REHEARSAL_BRIDGE, REHEARSAL_PROMPT } from "./rehearsal-transport.ts";

export interface WorkerJob {
  readonly reference: string;
  readonly key: string;
  readonly command: CliCommand;
  readonly base?: { readonly project: string; readonly ref: string; readonly commit: string; readonly branch?: string };
  readonly session?: string;
}

type Reporting = { readonly url: string; readonly token: string };
const MAX_REPORTS_PER_TURN = 4;
const MAX_RELAY_CONNECTIONS = 4;
const PROVIDER_FD = 4;

const REPORT_CLIENT = `#!/runtime/node
const request = require("node:http").request({ socketPath: "/relay/report.sock", method: "POST",
  headers: { "content-type": "application/json" } }, (response) => {
    response.resume();
    process.exitCode = response.statusCode === 204 ? 0 : 1;
  });
request.setTimeout(3000, () => request.destroy());
request.on("error", () => { process.exitCode = 1; });
process.stdin.pipe(request);
`;

async function sandboxIdentity(info: Readable, monitor: number | undefined) {
  const ready = cliRecord(await readMessage(info, 8192));
  const pid = ready?.["child-pid"];
  const network = ready?.["net-namespace"];
  if (typeof pid !== "number" || monitor === undefined || typeof network !== "number" ||
      !Number.isSafeInteger(network) || network === statSync("/proc/self/ns/net").ino) {
    throw new Error("Invalid sandbox readiness signal.");
  }
  const started = processStart(pid, monitor);
  const namespacePids = /^NSpid:\s*(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1].trim().split(/\s+/);
  if (!started || !namespacePids || namespacePids.length < 2 || namespacePids.at(-1) !== "1") {
    throw new Error("Unconfirmed sandbox namespace owner.");
  }
  return { pid, started };
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
}

function workerArgs(launch: TrustedLaunch, readOnly: boolean, tree: string, relayDir: string, rehearsalHome?: string): string[] {
  return [
    "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--clearenv", "--info-fd", "3",
    ...SYSTEM_MOUNTS.flatMap((path) => [path === "/usr" ? "--ro-bind" : "--ro-bind-try", path, path]),
    "--symlink", "usr/bin", "/bin", "--dev", "/dev", "--tmpfs", "/tmp",
    ...(rehearsalHome ? ["--proc", "/proc", "--ro-bind", join(relayDir, "provider.sock"), "/offline-provider.sock"] : []),
    "--ro-bind", realpathSync(process.execPath), "/runtime/node", "--ro-bind-fd", String(PROVIDER_FD), "/runtime/provider",
    readOnly ? "--ro-bind" : "--bind", join(tree, "checkout"), "/work",
    ...(rehearsalHome ? [] : ["--bind", join(tree, "scratch"), "/scratch", "--ro-bind", relayDir, "/relay"]),
    ...(launch.nativeStore
      ? [rehearsalHome ? "--bind" : "--ro-bind", rehearsalHome ?? launch.nativeStore.path, "/cli-home",
        "--ro-bind", join(launch.home, "config.toml"), "/cli-home/config.toml"]
      : ["--ro-bind", launch.home, "/cli-home"]),
    "--remount-ro", "/",
    ...Object.entries(launch.environment).flatMap(([key, value]) => ["--setenv", key, value]),
    "--chdir", launch.nativeStore ? "/work" : "/cli-home", "--",
    ...(rehearsalHome ? ["/usr/bin/python3", "-I", "-c", REHEARSAL_BRIDGE] : []), "/runtime/provider", ...launch.args,
  ];
}

export async function supervise(config: RunnerConfig, job: WorkerJob,
  options: { sandbox?: string; verifyLaunch?: LaunchVerifier; fakeProvider?: FakeProviderAccess; offlineCodexFixture?: true } = {}): Promise<void> {
  clearRelayProxyEnvironment();
  const { sandbox = "/usr/bin/bwrap", verifyLaunch } = options;
  const rehearsal = config.offlineCodexRehearsal;
  if (rehearsal && (config.reportOrigin || job.session || !job.base || job.command.expected.provider !== "codex" ||
      job.command.stdin !== REHEARSAL_PROMPT || sandbox !== "/usr/bin/bwrap" || options.fakeProvider || verifyLaunch)) {
    throw new Error("Invalid offline rehearsal turn.");
  }
  const { journal, boot, namespace } = openJournal(config);
  journal.exec("PRAGMA busy_timeout = 0");
  const started = processStart(process.pid);
  if (!started || !namespace) {
    journal.close();
    throw new Error("Supervisor identity unavailable.");
  }
  const owner = revision();
  const { reference, key } = job;
  const turn = await retryBusy(() => locked(journal, () => {
    const row = findTurn(journal, reference, key);
    if (row?.state !== "reserved" || row.request_digest !== digest(job)) return;
    journal.prepare(`UPDATE turns SET state='starting',owner=?,revision=?,owner_boot=?,owner_namespace=?,owner_pid=?,owner_started=?
      WHERE reference=? AND key=?`).run(owner, revision(), boot, namespace, process.pid, started, reference, key);
    return row;
  })).catch((error: unknown) => {
    journal.close();
    throw error;
  });
  if (!turn) {
    journal.close();
    return;
  }
  const controlSocket = controlPath(config.state, reference, key);
  const relayDir = join(config.state, digest([reference, key]).slice(0, 24));
  const tree = join(config.state, "trees", turn.tree);
  const launchHome = join(config.state, owner.slice(0, 24) + "-home");
  let worker: ChildProcess | undefined;
  let verified = false;
  let cancel = false;
  let stopRecorded = false;
  let reporting: Reporting | undefined;
  let startup: NodeJS.Timeout | undefined;
  let rehearsalDeadline: NodeJS.Timeout | undefined;
  let rehearsalHome: string | undefined;
  let sandboxProcess: { pid: number; started: string } | undefined;
  let approvedProvider: ReturnType<typeof approvedCodexRehearsalProvider> | undefined;
  let rehearsalReport: string | undefined;
  const active = new AbortController();
  let confirmStop!: () => void;
  const stopped = new Promise<void>((resolve) => { confirmStop = resolve; });
  function canReport(): boolean {
    if (!verified || active.signal.aborted) return false;
    try {
      return findRun(journal, reference)?.cancelled === 0;
    } catch {
      return false;
    }
  }
  const controlServer = createServer({ allowHalfOpen: true }, async (socket) => {
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    try {
      const request = cliRecord(await readMessage(socket, 8_192));
      if (request?.owner !== owner) return void socket.end("false");
      if (request.operation === "cancel") {
        cancel = true;
        active.abort();
        worker?.kill("SIGTERM");
        await stopped;
        return void socket.end(stopRecorded ? "true" : "false");
      }
      if (request.operation === "ping") return void socket.end(active.signal.aborted ? "false" : "true");
      const incoming = cliRecord(request.reporting);
      if (request.operation !== "enable-relay" || !canReport() ||
          !config.reportOrigin || incoming?.url !== config.reportOrigin + REPORT_PATH || typeof incoming.token !== "string" ||
          (reporting && (reporting.url !== incoming.url || reporting.token !== incoming.token))) return void socket.end("false");
      const { url, token } = incoming;
      reporting = { url, token };
      socket.end("true");
    } catch {
      socket.destroy();
    }
  });

  let inFlight = false;
  let submissions = 0;
  const relay = createHttpServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    if (req.method !== "POST" || req.url !== "/") return void res.writeHead(404).end();
    const capability = reporting;
    if (!capability || !canReport()) return void res.writeHead(410).end();
    if (inFlight || submissions >= MAX_REPORTS_PER_TURN) return void res.writeHead(429, { connection: "close" }).end();
    inFlight = true;
    submissions++;
    try {
      const body = await readJson(req);
      if (!canReport()) return void res.writeHead(410).end();
      const status = await postDirect(capability.url, body, capability.token, AbortSignal.any([active.signal, AbortSignal.timeout(2500)]));
      res.writeHead(status).end();
    } catch (error) {
      res.writeHead(error instanceof RequestError ? error.status : 502).end();
    } finally {
      inFlight = false;
    }
  });
  relay.maxConnections = MAX_RELAY_CONNECTIONS;
  relay.maxRequestsPerSocket = 1;
  relay.setTimeout(5000, (socket) => socket.destroy());

  let exitCode: number | null = null;
  let confirmedStopped = true;
  let provider: ReturnType<typeof fakeProviderRelay> | undefined;
  try {
    await listen(controlServer, controlSocket);
    const startupBy = performance.now() + config.startupTimeoutMs;
    startup = setTimeout(() => {
      active.abort();
      worker?.kill("SIGTERM");
    }, config.startupTimeoutMs);
    let launch: TrustedLaunch;
    let attestation: Awaited<ReturnType<LaunchVerifier>>;
    if (rehearsal) {
      const draft = prepareCodexProvisioning(config.executable, job, launchHome, true);
      const provisioned = await provisionCodexSession(draft, config.state, active.signal);
      if (!provisioned?.launch.nativeStore) return;
      ({ launch, attestation } = provisioned);
      rehearsalHome = mkdtempSync(join(config.state, "turn-"));
      copyNativeHistory(provisioned.launch.nativeStore, rehearsalHome);
    } else {
      launch = prepareLaunch(config.executable, job, launchHome);
      let verify = verifyLaunch;
      if (launch.provider === "codex") {
        if (!options.offlineCodexFixture) return;
        launch = bindProvisionedCodex(launch, readNativeStore(config.state, launch, launch.session));
        verify = nativeLaunchVerifier(config.state);
      }
      attestation = verify && await Promise.race([
        verify(launch, active.signal),
        new Promise<undefined>((resolve) => active.signal.addEventListener("abort", () => resolve(undefined), { once: true })),
      ]);
    }
    if (!attestation || attestation.session !== launch.session || attestation.seal !== launch.seal ||
        !verifiedCliProfile(attestation.effective, job.command.expected) || launchSeal(launch) !== launch.seal) return;
    active.signal.throwIfAborted();

    mkdirSync(join(config.state, "trees"), { recursive: true, mode: 0o700 });
    if (job.base) await makeWorktree(tree, config.projects[job.base.project], job.base.commit, job.base.branch, active.signal);
    mkdirSync(relayDir, { mode: 0o700 });
    if (rehearsal) {
      approvedProvider = approvedCodexRehearsalProvider();
      await listen(approvedProvider.server, join(relayDir, "provider.sock"));
    } else {
      writeFileSync(join(relayDir, "agent-report"), REPORT_CLIENT, { mode: 0o500 });
      await listen(relay, join(relayDir, "report.sock"));
    }
    if (options.fakeProvider) {
      provider = fakeProviderRelay(options.fakeProvider, active.signal, canReport);
      await listen(provider, join(relayDir, "provider.sock"));
    }

    const allowed = await retryBusy(() => locked(journal, () => {
      if (active.signal.aborted || findRun(journal, reference)?.cancelled) return false;
      return journal.prepare("UPDATE turns SET sandbox_issued=1 WHERE reference=? AND key=? AND owner=? AND state='starting'")
        .run(reference, key, owner).changes === 1;
    }));
    if (!allowed || active.signal.aborted) return;

    const mode = job.command.expected.permissionMode;
    const args = workerArgs(launch, rehearsal || mode === "plan" || mode === "read-only", tree, relayDir, rehearsalHome);
    const limit = "/usr/bin/prlimit";
    const limitArgs = ["--core=0:0", "--nofile=256:256", "--fsize=134217728:134217728", "--cpu=120:125", "--"];
    const limited = existsSync(limit);
    const executableFd = openSync(launch.executable, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let child: ChildProcess;
    try {
      if (launchSeal(launch, executableFd) !== launch.seal) return;
      child = spawn(limited ? limit : sandbox, limited ? [...limitArgs, sandbox, ...args] : args, {
        stdio: ["pipe", rehearsal ? "pipe" : "ignore", "ignore", "pipe", executableFd], env: { PATH: "/usr/bin:/bin", LANG: "C" },
      });
    } finally {
      closeSync(executableFd);
    }
    worker = child;
    confirmedStopped = false;
    const info = child.stdio[3] as Readable;
    const closed = new Promise<void>((resolve) => {
      function finish(code: number | null) {
        exitCode = code;
        confirmedStopped = true;
        active.abort();
        resolve();
      }
      child.once("close", finish);
      child.on("error", () => {
        if (child.pid === undefined) {
          info.destroy();
          finish(null);
        }
      });
    });
    child.stdin!.on("error", () => child.kill("SIGTERM"));
    const reply = rehearsal && readRehearsalReply(child.stdout!, launch.session, () => child.kill("SIGKILL"));
    if (rehearsal) rehearsalDeadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const ready = (async () => {
      const jail = await sandboxIdentity(info, child.pid);
      sandboxProcess = jail;
      verified = await retryBusy(() => {
        if (active.signal.aborted || performance.now() >= startupBy) return false;
        return locked(journal, () => {
          if (findRun(journal, reference)?.cancelled) return false;
          return journal.prepare(`UPDATE turns SET state='running',session=?,evidence=?,revision=?,sandbox_pid=?,sandbox_started=?
            WHERE reference=? AND key=? AND owner=? AND state='starting'`)
            .run(attestation.session, JSON.stringify(attestation.effective), revision(), jail.pid, jail.started,
              reference, key, owner).changes === 1;
        });
      });
      if (verified) clearTimeout(startup);
      else if (!confirmedStopped) {
        active.abort();
        child.kill("SIGTERM");
      }
    })().catch(() => {
      active.abort();
      child.kill("SIGTERM");
    });
    if (rehearsal) await ready;
    child.stdin!.end(!rehearsal || verified ? job.command.stdin : undefined);
    await Promise.all([closed, ready]);
    if (rehearsal) {
      if (!sandboxProcess) {
        confirmedStopped = false;
        return;
      }
      const exitDeadline = performance.now() + 1000;
      while (!processGone(sandboxProcess.pid, sandboxProcess.started)) {
        if (performance.now() >= exitDeadline) {
          confirmedStopped = false;
          return;
        }
        await delay(25);
      }
      if (exitCode !== 0 || !verified || cancel) return;
      exitCode = null;
      const request = approvedProvider?.request();
      const completed = await reply;
      if (!request || !completed) return;
      rehearsalReport = JSON.stringify({
        reference, session: launch.session, rollout: launch.nativeStore?.history, digest: launch.nativeStore?.contents,
        reply: completed.text, codeModeUnavailable: completed.codeModeUnavailable,
        request, requests: 1, forwardedAccountHeaders: 0, sandbox: sandboxProcess, exited: true,
      });
      exitCode = 0;
    }
  } finally {
    clearTimeout(startup);
    clearTimeout(rehearsalDeadline);
    active.abort();
    reporting = undefined;
    try {
      provider?.close();
      provider?.closeAllConnections();
      approvedProvider?.server.close();
      approvedProvider?.server.closeAllConnections();
      relay.close();
      relay.closeAllConnections();
      if (confirmedStopped) {
        const state = cancel ? "gone" : verified && exitCode === 0 ? "idle" : "errored";
        stopRecorded = await retryBusy(() => locked(journal, () => {
          const result = journal.prepare(`UPDATE turns SET
            state=CASE WHEN (SELECT cancelled FROM runs WHERE runs.reference=turns.reference)=1 THEN 'gone' ELSE ? END,
            revision=? WHERE reference=? AND key=? AND owner=? RETURNING state`).get(state, revision(), reference, key, owner);
          // Report publication and terminal state must win the same transaction against cancel.
          if (result?.state === "idle" && rehearsalReport) {
            journal.prepare("INSERT INTO rehearsal_report VALUES (?, ?)").run(reference, rehearsalReport);
          }
          return result !== undefined;
        }));
      }
    } finally {
      try {
        confirmStop();
      } finally {
        try {
          controlServer.close();
        } finally {
          try {
            if (confirmedStopped) {
              rmSync(relayDir, { force: true, recursive: true });
              rmSync(launchHome, { force: true, recursive: true });
              if (rehearsalHome) rmSync(rehearsalHome, { force: true, recursive: true });
            }
          } finally {
            journal.close();
          }
        }
      }
    }
  }
}
