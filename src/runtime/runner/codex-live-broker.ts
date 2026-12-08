import { createHash, X509Certificate } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync,
} from "node:fs";
import { request } from "node:https";
import { basename, join } from "node:path";
import { cliRecord } from "../cli-config.ts";
import { createHostCodexBroker, hasCodexLoginTime, readHostCodexLogin } from "./host-codex-broker.ts";
import { pinCodexProvider, type CodexProviderRoute, type ProviderSend } from "./pinned-codex-provider.ts";
import { openCodexBrokerDirectory } from "./codex-broker-directory.ts";
import type { WorkerSandboxPlan } from "./worker-sandbox.ts";

function privateFile(path: string, limit: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.nlink !== 1 || stats.uid !== process.getuid?.() ||
        (stats.mode & 0o077) !== 0 || stats.size > limit) throw new Error("Invalid private broker file.");
    const buffer = Buffer.alloc(limit + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes > limit) throw new Error("Invalid private broker file.");
    return buffer.subarray(0, bytes);
  } finally {
    closeSync(fd);
  }
}

type BrokerDirectory = ReturnType<typeof openCodexBrokerDirectory>;

function requireApproval(directory: BrokerDirectory, raw: Buffer): void {
  // The owner creates this file after approving the exact configuration and location.
  const expected = createHash("sha256").update(directory.path + "\0").update(raw).digest("hex");
  try {
    if (privateFile(directory.entry("owner-approval"), 65).toString("ascii").trimEnd() === expected) return;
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
  if (["auth.json", "owner-approval", "approval-spent", "provider-ca.pem", "provider.sock"].includes(name)) {
    throw new Error("Invalid broker configuration path.");
  }
  const directory = openCodexBrokerDirectory(configPath);
  let keepDirectory = false;
  try {
    const raw = privateFile(directory.entry(name), 16_384);
    const config = cliRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)));
    if (config?.live !== true) throw new Error("Codex live broker is disabled.");
    assertDirectCodexBrokerEnvironment(process.env, process.execArgv);
    const socket = join(directory.path, "provider.sock");
    const anchoredSocket = directory.entry("provider.sock");
    plan?.checkLiveBrokerMounts(directory, socket);
    requireApproval(directory, raw);
    if (!plan) throw new Error("Codex live broker requires the trusted worker mount plan.");
    if (Object.keys(config).some((key) => !["live", "account", "responses", "caSha256", "allowRefresh", "refresh"].includes(key)) ||
        typeof config.account !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(config.account) ||
        typeof config.caSha256 !== "string" || !/^[a-f0-9]{64}$/.test(config.caSha256) ||
        (config.allowRefresh !== undefined && typeof config.allowRefresh !== "boolean") ||
        (config.allowRefresh === true) !== (config.refresh !== undefined)) {
      throw new Error("Invalid Codex live broker configuration.");
    }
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
    if (Buffer.byteLength(socket) > 107 || existsSync(anchoredSocket)) throw new Error("Invalid live broker socket path.");
    directory.assertCurrent();
    const ca = verifyCodexProviderCa(privateFile(directory.entry("provider-ca.pem"), 65_536), config.caSha256);
    const pem = ca.toString("ascii");
    const certificatePattern = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
    const certificates = pem.match(certificatePattern);
    if (!certificates || pem.replace(certificatePattern, "").trim()) {
      throw new Error("Invalid Codex provider trust bundle.");
    }
    for (const certificate of certificates) new X509Certificate(certificate);

    // The verified directory carries the single-use record across crashes and pathname changes.
    directory.spendApproval();
    const login = readHostCodexLogin(privateFile(directory.entry("auth.json"), 65_536),
      config.account, config.allowRefresh === true);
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
    plan.checkLiveBrokerMounts(directory, socket);
    const server = createHostCodexBroker({ provider, login, signal });
    const ready = once(server, "listening", { signal });
    server.listen(anchoredSocket);
    try {
      await ready;
      const workerMounts = (executableFd: number) => {
        try {
          signal.throwIfAborted();
          directory.assertCurrent();
          const stats = lstatSync(anchoredSocket);
          if (!stats.isSocket()) throw new Error("Codex broker socket is unavailable.");
          return plan.pinLiveBrokerMounts(directory, socket, executableFd);
        } catch (error) {
          server.close();
          server.closeAllConnections();
          throw error;
        }
      };
      directory.assertCurrent();
      server.once("close", directory.close);
      keepDirectory = true;
      return { server, workerMounts };
    } catch (error) {
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
      throw error;
    }
  } finally {
    if (!keepDirectory) directory.close();
  }
}
