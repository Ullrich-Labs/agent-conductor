import { createHash, X509Certificate } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { request } from "node:https";
import { basename, join } from "node:path";
import { cliRecord } from "../cli-config.ts";
import { createHostCodexBroker, hasCodexLoginTime, openHostCodexLogin } from "./host-codex-broker.ts";
import { pinCodexProvider, type CodexProviderRoute, type ProviderSend } from "./pinned-codex-provider.ts";
import { CODEX_REFRESH_RECOVERY, MAX_CODEX_TRIAL_ATTEMPTS, openCodexBrokerDirectory,
  openCodexTrialState, parseCodexTrialState } from "./codex-broker-directory.ts";
import { assertDurableBrokerMount, inspectLinuxMountSource, parseLinuxMountInfo } from "./linux-mounts.ts";
import type { WorkerSandboxPlan } from "./worker-sandbox.ts";

type BrokerDirectory = ReturnType<typeof openCodexBrokerDirectory>;

export function matchesCodexOwnerApproval(path: string, raw: Buffer, approval: string): boolean {
  return createHash("sha256").update(path + "\0").update(raw).digest("hex") === approval;
}

function requireApproval(directory: BrokerDirectory, raw: Buffer): void {
  // The owner creates this file after approving the exact configuration and location.
  try {
    const approval = directory.readPrivateFile("owner-approval", 65).toString("utf8").trimEnd();
    if (matchesCodexOwnerApproval(directory.path, raw, approval)) return;
  } catch {
    // Report absence, bad ownership and unreadable contents alike.
  }
  throw new Error("Codex live broker requires owner approval for this configuration.");
}

export function verifyCodexProviderCa(bytes: Buffer, digest: unknown): Buffer {
  if (typeof digest !== "string" || createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error("Codex provider trust bundle digest mismatch.");
  }
  return bytes;
}

export function assertDirectCodexBrokerEnvironment(env: NodeJS.ProcessEnv, args: readonly string[]): void {
  if (Object.keys(env).some((name) => /^(?:node_use_env_proxy|https?_proxy|all_proxy)$/i.test(name)) ||
      args.some((arg) => /^--use-env-proxy(?:=|$)/.test(arg.replaceAll("_", "-"))) ||
      /--use[-_]env[-_]proxy\b/.test(env.NODE_OPTIONS ?? "")) {
    throw new Error("Codex live broker requires a direct connection without a proxy.");
  }
  if (env.NODE_DEBUG || env.NODE_DEBUG_NATIVE || env.NODE_OPTIONS || env.SSLKEYLOGFILE ||
      args.some((arg) => arg.startsWith("--tls-keylog"))) {
    throw new Error("Unsafe Codex live broker diagnostics.");
  }
}

function parseRoute(value: unknown, extra: readonly string[] = []): CodexProviderRoute {
  const route = cliRecord(value);
  if (!route || Object.keys(route).some((name) => !["host", "path", "addresses", ...extra].includes(name)) ||
      typeof route.host !== "string" || typeof route.path !== "string" || !Array.isArray(route.addresses) ||
      route.addresses.some((address) => typeof address !== "string")) {
    throw new Error("Invalid Codex provider route.");
  }
  return { host: route.host, path: route.path, addresses: route.addresses };
}

function parseConfig(raw: Buffer) {
  try {
    return cliRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)));
  } catch {
    throw new Error("Invalid Codex live broker configuration.");
  }
}

const directPost: ProviderSend = (options, payload) => new Promise((resolve, reject) => {
  const outgoing = request(options, resolve);
  outgoing.once("error", reject);
  outgoing.on("upgrade", (_reply, socket) => {
    socket.destroy();
    reject(new Error("Provider attempted a protocol upgrade."));
  });
  outgoing.end(payload);
});

/** A trusted local launcher supplies the same mount plan it will use to start the worker. */
export async function startLiveCodexBroker(configPath: string, signal: AbortSignal, plan?: WorkerSandboxPlan) {
  signal.throwIfAborted();
  const name = basename(configPath);
  if (["auth.json", "owner-approval", "provider-ca.pem", "provider.sock"].includes(name) ||
      name.startsWith("approval-spent") || name.startsWith(".codex-write-")) {
    throw new Error("Invalid broker configuration path.");
  }
  const directory = openCodexBrokerDirectory(configPath);
  let keepDirectory = false;
  let trial: ReturnType<typeof openCodexTrialState> | undefined;
  const closeDirectories = () => {
    try { trial?.close(); }
    finally { directory.close(); }
  };
  try {
    const raw = directory.readPrivateFile(name, 16_384);
    const config = parseConfig(raw);
    if (config?.live !== true) throw new Error("Codex live broker is disabled.");
    assertDirectCodexBrokerEnvironment(process.env, process.execArgv);
    const socket = join(directory.path, "provider.sock");
    const anchoredSocket = directory.entry("provider.sock");
    plan?.checkLiveBrokerMounts(directory, socket);
    requireApproval(directory, raw);
    if (!plan) throw new Error("Codex live broker requires the trusted worker mount plan.");
    if (Object.keys(config).some((key) => !["live", "account", "responses", "caSha256", "allowRefresh", "refresh", "attemptLimit", "attemptState"].includes(key)) ||
        typeof config.account !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(config.account) ||
        typeof config.caSha256 !== "string" || !/^[a-f0-9]{64}$/.test(config.caSha256) ||
        typeof config.attemptLimit !== "number" || !Number.isInteger(config.attemptLimit) ||
        config.attemptLimit < 1 || config.attemptLimit > MAX_CODEX_TRIAL_ATTEMPTS ||
        (config.allowRefresh !== undefined && typeof config.allowRefresh !== "boolean") ||
        (config.allowRefresh === true) !== (config.refresh !== undefined)) {
      throw new Error("Invalid Codex live broker configuration.");
    }
    const expectedState = parseCodexTrialState(config.attemptState);
    const responses = parseRoute(config.responses);
    const refresh = config.allowRefresh === true ? cliRecord(config.refresh) : undefined;
    const clientId = refresh?.clientId;
    if (config.allowRefresh === true &&
        (typeof clientId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(clientId))) {
      throw new Error("Invalid Codex refresh grant configuration.");
    }
    const routes = {
      responses, ...(refresh && typeof clientId === "string" && { refresh: { ...parseRoute(refresh, ["clientId"]), clientId } }),
    };
    if (Buffer.byteLength(socket) > 107 || Buffer.byteLength(anchoredSocket) > 107) throw new Error("Invalid live broker socket path.");
    directory.assertCurrent();
    const ca = verifyCodexProviderCa(directory.readPrivateFile("provider-ca.pem", 65_536), config.caSha256);
    const pem = ca.toString("ascii");
    const certificatePattern = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
    const certificates = pem.match(certificatePattern);
    if (!certificates || pem.replace(certificatePattern, "").trim()) {
      throw new Error("Invalid Codex provider trust bundle.");
    }
    for (const certificate of certificates) new X509Certificate(certificate);

    const mounts = parseLinuxMountInfo(readFileSync("/proc/self/mountinfo", "utf8"));
    assertDurableBrokerMount(inspectLinuxMountSource(directory.path, directory.fd), mounts);
    const ledger = openCodexTrialState(directory, expectedState);
    trial = ledger;
    assertDurableBrokerMount(inspectLinuxMountSource(ledger.directory.path, ledger.directory.fd), mounts);
    plan.checkLiveBrokerMounts(directory, socket, ledger.directory);
    // A killed broker can leave its socket pathname behind. The directory lock proves no other
    // trial launcher can still own it. A previous worker's bind stays on the old socket inode.
    const staleSocket = lstatSync(anchoredSocket, { throwIfNoEntry: false });
    if (staleSocket) {
      if (!staleSocket.isSocket() || staleSocket.uid !== process.getuid?.()) throw new Error("Invalid live broker socket.");
      unlinkSync(anchoredSocket);
    }
    directory.assertCurrent();
    const attempt = trial.reserveAttempt(config.attemptLimit);
    const credentials = openHostCodexLogin(directory, config.account, config.allowRefresh === true, trial);
    const { login } = credentials;
    if (!hasCodexLoginTime(login, Date.now())) throw new Error("Codex login has less than 60 seconds remaining.");
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    const provider = await pinCodexProvider(routes, ca, {
      resolve: (host) => {
        signal.throwIfAborted();
        return resolver.resolve4(host + ".");
      },
      send: directPost,
    });
    directory.assertCurrent();
    plan.checkLiveBrokerMounts(directory, socket, ledger.directory);
    const { server, whenIdle, completed, needsReconciliation } = createHostCodexBroker({ provider, ...credentials, signal });
    const stop = async () => {
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
      await whenIdle();
      if (needsReconciliation()) throw new Error(CODEX_REFRESH_RECOVERY);
    };
    try {
      const ready = once(server, "listening", { signal });
      server.listen(anchoredSocket);
      await ready;
      directory.assertCurrent();
    } catch {
      await stop();
      throw new Error("Codex live broker could not listen.");
    }
    keepDirectory = true;
    let pinned = false;
    let closing: Promise<void> | undefined;
    return {
      attempt, completed, guardWorkerGroup: ledger.guardWorkerGroup,
      workerArgs(executableFd: number) {
        if (pinned || closing || signal.aborted) throw new Error("Codex trial worker handoff is unavailable.");
        pinned = true;
        directory.assertCurrent();
        if (!lstatSync(anchoredSocket).isSocket()) throw new Error("Codex broker socket is unavailable.");
        return plan.pinLiveBrokerMounts(directory, socket, executableFd, ledger.directory);
      },
      close: () => closing ??= stop().finally(closeDirectories),
    };
  } finally {
    if (!keepDirectory) closeDirectories();
  }
}
