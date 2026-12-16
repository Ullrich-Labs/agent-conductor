import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync,
  readFileSync, readSync, realpathSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { hostname } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cliRecord } from "../cli-config.ts";
import { openCodexBrokerDirectory, openCodexTrialState } from "./codex-broker-directory.ts";
import { codexLiveBrokerFile, readApprovedCodexConfig, readCodexProviderCa } from "./codex-live-broker.ts";
import { codexLiveLauncherFiles, launchLiveCodexTrial } from "./codex-live-launcher.ts";
import { CodexTrialRefusal } from "./codex-trial-refusal.ts";
import { createCodexTrialSnapshot, verifyCodexTrialCheckout } from "./git.ts";
import { assertDurableBrokerMount, assertWorkerMountIsolation, inspectLinuxMountSource, parseLinuxMountInfo,
  pinLinuxMountSource, type MountObject } from "./linux-mounts.ts";
import { nativeStoreStamp, type NativeStore } from "./native-store.ts";
import { pinCodexProvider } from "./pinned-codex-provider.ts";
import { SYSTEM_MOUNTS } from "./platform.ts";
import { REHEARSAL_BODY_LIMIT } from "./rehearsal-request.ts";
import type { TrialReadme } from "./worker-sandbox.ts";

const configName = "trial-config.json";
const reportName = "codex-trial.json";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = /^[a-f0-9]{64}$/;
const hostCommands = { env: { PATH: "/usr/bin:/bin", LANG: "C" }, timeout: 3000, killSignal: "SIGKILL" } as const;
const ed25519 = Buffer.from("0000000b7373682d6564323535313900000020", "hex");

type PrivateDirectory = ReturnType<typeof openCodexBrokerDirectory>;
type VerifiedTrial = {
  readonly configPath: string;
  readonly configSha256: string;
  readonly entrypoint: string;
  readonly runtimeSha256: string;
  readonly scratch: string;
  readonly executable: string;
  readonly executableFd: number;
  readonly executableSha256: string;
  readonly takeExecutable: () => number;
  readonly nativeStore: NativeStore;
  readonly readme: TrialReadme;
  readonly reports: PrivateDirectory;
  readonly signal: AbortSignal;
};

const proofs = new WeakMap<object, { verified: VerifiedTrial; claimed: boolean }>();

export function claimCodexLaunchPreflight(proof: unknown): VerifiedTrial {
  const state = typeof proof === "object" && proof !== null ? proofs.get(proof) : undefined;
  if (!state || state.claimed) throw new CodexTrialRefusal("preflight-required");
  state.claimed = true;
  return state.verified;
}

export function claimCodexBrokerPreflight(proof: object | undefined, configPath: string, raw: Buffer): VerifiedTrial {
  if (!proof) throw new CodexTrialRefusal("preflight-required");
  const state = proofs.get(proof);
  if (!state?.claimed || state.verified.configPath !== configPath || state.verified.configSha256 !== sha256(raw)) {
    throw new CodexTrialRefusal("preflight-required");
  }
  proofs.delete(proof);
  return state.verified;
}

/** Pin the source or build tree, including the verifier loaded in the child and transitive imports. */
export function codexRuntimeSha256(entrypoint: string): string {
  const operatorPath = fileURLToPath(import.meta.url);
  const runnerPath = dirname(operatorPath);
  const expectedEntry = join(runnerPath, "main" + extname(operatorPath));
  const files = [expectedEntry, operatorPath, codexLiveBrokerFile(), ...codexLiveLauncherFiles()];
  if (entrypoint !== expectedEntry || files.some((path) => dirname(path) !== runnerPath ||
      realpathSync(path) !== path || !lstatSync(path).isFile())) throw new CodexTrialRefusal("runtime-integrity");
  const root = resolve(runnerPath, "../..");
  const hash = createHash("sha256");
  function include(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) include(path);
      else if (stat.isFile()) hash.update(JSON.stringify([relative(root, path), sha256(readFileSync(path))]) + "\n");
      else throw new CodexTrialRefusal("runtime-integrity");
    }
  }
  include(root);
  return hash.digest("hex");
}

/** Hash with explicit offsets so the exact descriptor stays at its original offset for handoff. */
export function verifyCodexExecutableFd(fd: number, expected: string): void {
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || !before.size || before.size > 1024n * 1024n * 1024n || !digest.test(expected)) {
    throw new CodexTrialRefusal("executable-digest");
  }
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(64 * 1024);
  let offset = 0;
  while (offset < Number(before.size)) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset);
    if (count === 0) throw new CodexTrialRefusal("executable-digest");
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  const after = fstatSync(fd, { bigint: true });
  if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs ||
      hash.digest("hex") !== expected) throw new CodexTrialRefusal("executable-digest");
}

export function copyCodexTrialExecutable(source: string, target: string, expected: string): number {
  const stat = lstatSync(source);
  if (realpathSync(source) !== source || !stat.isFile() || !stat.size || stat.size > 1024 ** 3) {
    throw new CodexTrialRefusal("executable-digest");
  }
  copyFileSync(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  chmodSync(target, 0o500);
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    verifyCodexExecutableFd(fd, expected);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function pinCodexTrialReadme(path: string, expected: string): TrialReadme {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || (stat.mode & 0o777n) !== 0o400n || stat.nlink !== 1n ||
        !stat.size || stat.size > 8192n) throw new CodexTrialRefusal("checkout-digest");
    const buffer = Buffer.alloc(8193);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (BigInt(read) !== stat.size || sha256(buffer.subarray(0, read)) !== expected) {
      throw new CodexTrialRefusal("checkout-digest");
    }
    return Object.freeze({ path, fd, identity: stat.dev + ":" + stat.ino });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function verifyTrialMounts(brokerMount: MountObject, ledgerMount: MountObject, reportMount: MountObject,
  executable: string, executableFd: number, readme: TrialReadme, workerPaths: readonly string[]) {
  const table = parseLinuxMountInfo(readFileSync("/proc/self/mountinfo", "utf8"));
  const sources = workerPaths.map((source) => {
    const path = realpathSync(source);
    const fd = pinLinuxMountSource(path);
    try { return inspectLinuxMountSource(path, fd); }
    finally { closeSync(fd); }
  });
  sources.push(inspectLinuxMountSource(executable, executableFd), inspectLinuxMountSource(readme.path, readme.fd));
  assertDurableBrokerMount(brokerMount, table);
  assertDurableBrokerMount(ledgerMount, table);
  assertWorkerMountIsolation(brokerMount, sources, table);
  assertWorkerMountIsolation(ledgerMount, sources, table, false);
  assertWorkerMountIsolation(reportMount, sources, table, false);
}

function publicHostKey(line: string, host: string): Buffer {
  const fields = line.trimEnd().split(" ");
  if (fields.length !== 3 || fields[0] !== host || fields[1] !== "ssh-ed25519") {
    throw new CodexTrialRefusal("known-host-entry");
  }
  const blob = Buffer.from(fields[2], "base64");
  if (blob.toString("base64") !== fields[2] || blob.length !== ed25519.length + 32 ||
      !blob.subarray(0, ed25519.length).equals(ed25519)) throw new CodexTrialRefusal("known-host-key-format");
  return blob;
}

type Observations = {
  readonly readApproval?: Parameters<typeof readApprovedCodexConfig>[2];
  readonly verifyMounts: typeof verifyTrialMounts;
  readonly readCurrentHostKey: () => string | undefined;
  readonly readFirewall: () => Buffer | undefined;
  readonly probeNamespaces: () => boolean;
  readonly resolver: { getServers(): string[]; resolve4(host: string): Promise<string[]> };
};

function hostObservations(): Observations {
  return {
    verifyMounts: verifyTrialMounts,
    resolver: new Resolver({ timeout: 2000, tries: 1 }),
    readCurrentHostKey() {
      const key = spawnSync("/usr/bin/ssh-keyscan", ["-4", "-T", "2", "-t", "ed25519", "127.0.0.1"],
        { ...hostCommands, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" });
      if (key.status === 0) return key.stdout;
    },
    readFirewall() {
      // The owner reviews the effective rules before approving their fingerprint.
      const firewall = spawnSync("/usr/bin/sudo", ["-n", "/usr/sbin/nft", "-s", "list", "ruleset"],
        { ...hostCommands, stdio: ["ignore", "pipe", "ignore"] });
      if (firewall.status === 0) return firewall.stdout;
    },
    probeNamespaces() {
      return spawnSync("/usr/bin/unshare", ["--user", "--map-current-user", "--mount", "--propagation", "private",
        "--", "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--", "/usr/bin/true"], { ...hostCommands, stdio: "ignore" }).status === 0;
    },
  };
}

async function withVerifiedPreflight(configPath: string, entrypoint: string, signal: AbortSignal, checks: Observations,
  ready: (verified: VerifiedTrial) => Promise<void>) {
  if (resolve(configPath) !== configPath || basename(configPath) !== configName) throw new CodexTrialRefusal("config-path");
  signal.throwIfAborted();
  const runtimeSha256 = codexRuntimeSha256(entrypoint);
  const broker = openCodexBrokerDirectory(configPath);
  const root = dirname(broker.path);
  let reports: PrivateDirectory | undefined;
  let executableFd: number | undefined;
  let readmePin: TrialReadme | undefined;
  let scratch: string | undefined;
  try {
    const config = readApprovedCodexConfig(broker, configName, checks.readApproval);
    if (!config.operatorSha256 || !lstatSync(broker.entry("operator.json"), { throwIfNoEntry: false })) {
      throw new CodexTrialRefusal("operator-missing");
    }
    const raw = broker.readPrivateFile("operator.json", 16_384);
    if (sha256(raw) !== config.operatorSha256) throw new CodexTrialRefusal("operator-digest");
    const operator = cliRecord(JSON.parse(raw.toString("utf8")));
    if (operator?.host !== hostname() || operator.entrypoint !== entrypoint || operator.runtimeSha256 !== runtimeSha256) {
      throw new CodexTrialRefusal("runtime-integrity");
    }
    const rehearsal = cliRecord(operator.rehearsal);
    const store = cliRecord(rehearsal?.store);
    const report = cliRecord(rehearsal?.report);
    const request = cliRecord(report?.request);
    const { executable, executableSha256, tree, commit, readmeSha256 } = rehearsal ?? {};
    if (typeof executable !== "string" || typeof executableSha256 !== "string" ||
        typeof tree !== "string" || typeof commit !== "string" || typeof readmeSha256 !== "string" || resolve(tree) !== tree ||
        rehearsal?.permissionMode !== "read-only" || typeof store?.path !== "string" ||
        typeof store.history !== "string" || typeof store.session !== "string" ||
        report?.reply !== "READY" || report.exited !== true || report.requests !== 1 || report.forwardedAccountHeaders !== 0 ||
        report.session !== store.session || report.rollout !== store.history || report.digest !== store.contents ||
        request?.senderExecutable !== "native" || !Number.isSafeInteger(request.bodyBytes) ||
        typeof request.bodyBytes !== "number" || request.bodyBytes < 1 || request.bodyBytes > REHEARSAL_BODY_LIMIT ||
        typeof request.payloadBytes !== "number" || !Number.isSafeInteger(request.payloadBytes) ||
        request.payloadBytes < 1 || request.payloadBytes > REHEARSAL_BODY_LIMIT) throw new CodexTrialRefusal("rehearsal-evidence");

    const nativeStore = nativeStoreStamp(store.path, store.history, store.session);
    if (nativeStore.contents !== store.contents || nativeStore.device !== store.device || nativeStore.inode !== store.inode) {
      throw new CodexTrialRefusal("rehearsal-evidence");
    }
    scratch = mkdtempSync(join(dirname(nativeStore.path), "live-"));
    const executableCopy = join(scratch, "codex");
    executableFd = copyCodexTrialExecutable(executable, executableCopy, executableSha256);

    const checkout = join(tree, "checkout");
    let readme: Buffer;
    try { readme = verifyCodexTrialCheckout(checkout, commit); }
    catch { throw new CodexTrialRefusal("checkout-digest"); }
    if (sha256(readme) !== readmeSha256) throw new CodexTrialRefusal("checkout-digest");
    const snapshot = join(scratch, "checkout");
    createCodexTrialSnapshot(snapshot, readme, readmeSha256);
    readmePin = pinCodexTrialReadme(join(snapshot, "README.md"), readmeSha256);
    const { responses, refresh } = config.routes;
    if (responses.host !== "chatgpt.com" || responses.path !== "/backend-api/codex/responses" ||
        (refresh && (refresh.host !== "auth.openai.com" || refresh.path !== "/oauth/token"))) {
      throw new CodexTrialRefusal("provider-routes");
    }
    const ca = readCodexProviderCa(broker, config.caSha256);

    const state = openCodexBrokerDirectory(join(root, "known_hosts"));
    try {
      const knownHosts = state.readPrivateFile("known_hosts", 8192);
      if (sha256(knownHosts) !== operator.knownHostsSha256) throw new CodexTrialRefusal("known-host-entry");
      const pinned = publicHostKey(knownHosts.toString("utf8"), operator.host);
      // OpenSSH can write the server banner as a comment on keyscan stdout.
      const current = checks.readCurrentHostKey()?.split("\n")
        .filter((line) => line && !line.startsWith("#")).join("\n");
      try {
        if (!current || !pinned.equals(publicHostKey(current, "127.0.0.1"))) throw new Error();
      } catch {
        throw new CodexTrialRefusal("ssh-key-rotated");
      }
    } finally {
      state.close();
    }

    reports = openCodexBrokerDirectory(join(root, "reports", reportName));
    if (reports.identity() !== operator.reportsIdentity) throw new CodexTrialRefusal("report-identity");
    reports.lockTrial();
    if (lstatSync(reports.entry(reportName), { throwIfNoEntry: false })) throw new CodexTrialRefusal("report-exists");
    const trial = openCodexTrialState(broker, config.attemptState);
    try {
      trial.assertReady(config.attemptLimit);
      checks.verifyMounts(inspectLinuxMountSource(broker.path, broker.fd),
        inspectLinuxMountSource(trial.directory.path, trial.directory.fd), inspectLinuxMountSource(reports.path, reports.fd),
        executableCopy, executableFd, readmePin, [process.execPath, scratch,
          ...SYSTEM_MOUNTS.filter((source) => lstatSync(source, { throwIfNoEntry: false }))]);
    } finally {
      trial.close();
    }

    const egress = cliRecord(operator.egress);
    const resolverAddress = egress?.resolver;
    if (typeof resolverAddress !== "string" || !isIPv4(resolverAddress) || checks.resolver.getServers().join(",") !== resolverAddress) {
      throw new CodexTrialRefusal("resolver-mismatch");
    }
    const firewall = checks.readFirewall();
    if (!firewall?.toString().trim() || sha256(firewall) !== egress?.nftSha256) throw new CodexTrialRefusal("firewall-mismatch");
    if (!checks.probeNamespaces()) throw new CodexTrialRefusal("namespaces");
    signal.throwIfAborted();
    try {
      await pinCodexProvider(config.routes, ca, {
        resolve: (host) => checks.resolver.resolve4(host + "."),
        send: async () => { throw new Error("The preflight resolver cannot send requests."); },
      });
    } catch {
      throw new CodexTrialRefusal("dns-pin-mismatch");
    }
    signal.throwIfAborted();
    broker.assertCurrent();
    reports.assertCurrent();
    await ready({
      configPath, configSha256: sha256(config.raw), entrypoint, runtimeSha256, scratch,
      executable: executableCopy, executableFd, executableSha256,
      takeExecutable() {
        if (executableFd === undefined) throw new CodexTrialRefusal("preflight-required");
        const fd = executableFd;
        executableFd = undefined;
        return fd;
      },
      nativeStore, readme: readmePin, reports, signal,
    });
  } finally {
    try { if (executableFd !== undefined) closeSync(executableFd); }
    finally {
      try { if (readmePin) closeSync(readmePin.fd); }
      finally {
        try { if (scratch) rmSync(scratch, { force: true, recursive: true }); }
        finally {
          try { reports?.close(); }
          finally { broker.close(); }
        }
      }
    }
  }
}

/** Inspect synthetic observations without issuing a launch proof. */
export async function inspectCodexOperatorPreflight(configPath: string, entrypoint: string, signal: AbortSignal,
  checks: Observations): Promise<void> {
  await withVerifiedPreflight(configPath, entrypoint, signal, checks, async () => {});
}

/** Only the local operator may issue a single-use proof after checking real host observations. */
export async function runLiveCodexOperator(configPath: string, entrypoint: string, signal: AbortSignal): Promise<void> {
  await withVerifiedPreflight(configPath, entrypoint, signal, hostObservations(), async (verified) => {
    const pending = JSON.stringify({ status: "pending" }) + "\n";
    verified.reports.createPrivateFile(reportName, pending);
    const proof = Object.freeze({});
    proofs.set(proof, { verified, claimed: false });
    let result: Awaited<ReturnType<typeof launchLiveCodexTrial>>;
    try {
      result = await launchLiveCodexTrial(proof);
    } catch (error) {
      verified.reports.replacePrivateFile(reportName, Buffer.from(pending), JSON.stringify({ status: "unconfirmed" }) + "\n");
      throw error;
    } finally {
      proofs.delete(proof);
    }
    verified.reports.replacePrivateFile(reportName, Buffer.from(pending), JSON.stringify({ status: "completed", ...result }) + "\n");
  });
}
