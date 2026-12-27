import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { before, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claimCodexBrokerPreflight, codexRuntimeSha256, inspectCodexOperatorPreflight } from "../src/runtime/runner/codex-live-operator.ts";
import { launchLiveCodexTrial } from "../src/runtime/runner/codex-live-launcher.ts";
import type { MountObject } from "../src/runtime/runner/linux-mounts.ts";
import { nativeStoreStamp } from "../src/runtime/runner/native-store.ts";

const entry = fileURLToPath(new URL("../src/runtime/runner/main.ts", import.meta.url));
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
let syntheticCa: Buffer;

before(() => {
  const root = mkdtempSync(join(tmpdir(), "trial-cert-"));
  try {
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ed25519", "-noenc", "-days", "1",
      "-subj", "/CN=Offline Trial Fixture", "-keyout", join(root, "key"), "-out", join(root, "ca.pem")],
    { stdio: "ignore" });
    syntheticCa = readFileSync(join(root, "ca.pem"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function syntheticSshKey(byte: number) {
  return Buffer.concat([Buffer.from("0000000b", "hex"), Buffer.from("ssh-ed25519"),
    Buffer.from("00000020", "hex"), Buffer.alloc(32, byte)]).toString("base64");
}

function fixture(t: TestContext, fault = "", approvedEntry = entry, approvedRuntime = codexRuntimeSha256(entry)) {
  const root = mkdtempSync(join(homedir(), "codex-operator-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const broker = join(root, "broker");
  const ledger = join(root, "ledger");
  const reports = join(root, "reports");
  const tree = join(root, "tree");
  const checkout = join(tree, "checkout");
  const native = join(root, "native");
  const config = join(broker, "trial-config.json");
  const reportPath = join(reports, "codex-trial.json");
  const executable = join(root, "codex-fixture");
  for (const dir of [broker, ledger, reports, checkout, native]) mkdirSync(dir, { mode: 0o700, recursive: true });
  writeFileSync(executable, "synthetic executable", { mode: 0o500 });
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: checkout, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8",
  }).trim();
  const readme = "# Synthetic checkout\n";
  git("init", "-q", "--template=", "--initial-branch=main");
  writeFileSync(join(checkout, "README.md"), readme);
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "-qm", "Fixture");
  const commit = git("rev-parse", "HEAD");
  const session = "0c731f4c-8259-4219-a654-73c802ffd9aa";
  const history = "sessions/2026/01/01/rollout-2026-01-01T00-00-00-" + session + ".jsonl";
  mkdirSync(dirname(join(native, history)), { recursive: true, mode: 0o700 });
  writeFileSync(join(native, history), "fixture rollout\n", { mode: 0o400 });
  writeFileSync(join(native, "config.toml"), "", { mode: 0o444 });
  chmodSync(join(native, "config.toml"), 0o444);
  const store = nativeStoreStamp(native, history, session);
  const host = hostname();
  const pinnedEd25519 = syntheticSshKey(17);
  const keyLine = (name: string, blob: string) => name + " ssh-ed25519 " + blob + "\n";
  const knownHosts = keyLine(fault === "known-host-entry" ? "wrong.invalid" : host,
    fault === "known-host-key-format" ? "AAAA" : pinnedEd25519);
  writeFileSync(join(root, "known_hosts"), knownHosts, { mode: 0o600 });
  const firewall = Buffer.from("synthetic approved firewall rules\n");
  const identity = (path: string) => {
    const { dev, ino } = statSync(path, { bigint: true });
    return dev + ":" + ino;
  };
  const operator = JSON.stringify({
    host, entrypoint: approvedEntry, runtimeSha256: fault === "runtime-integrity" ? "1".repeat(64) : approvedRuntime,
    knownHostsSha256: sha256(knownHosts),
    reportsIdentity: fault === "report-identity" ? identity(ledger) : identity(reports),
    rehearsal: { executable, executableSha256: fault === "executable-digest" ? "1".repeat(64) : sha256(readFileSync(executable)),
      tree, commit, readmeSha256: fault === "checkout-digest" ? "1".repeat(64) : sha256(readme), permissionMode: "read-only", store,
      report: { reply: "READY", exited: true, requests: 1, forwardedAccountHeaders: 0,
        session, rollout: history, digest: store.contents,
        request: { senderExecutable: "native", bodyBytes: 100, payloadBytes: 100 } } },
    egress: { resolver: "192.0.2.53", nftSha256: sha256(firewall) },
  });
  const id = "c769884a-b168-45b0-a0c5-bea2efe47c20";
  const state = (spent: number) => JSON.stringify({ id, spent, refreshPending: false });
  const path = join(ledger, "ledger.json");
  const spent = fault === "attempts-exhausted" ? 1 : 0;
  writeFileSync(path, state(spent), { mode: 0o600 });
  if (spent) writeFileSync(join(broker, "approval-spent"), "", { mode: 0o600 });
  const raw = JSON.stringify({
    live: fault !== "live-disabled", account: "fixture",
    responses: { host: "chatgpt.com", path: "/backend-api/codex/responses", addresses: ["93.184.215.14"] },
    caSha256: sha256(syntheticCa), attemptLimit: 1,
    attemptState: { path, id, initialSha256: sha256(state(0)),
      brokerIdentity: identity(broker), stateIdentity: identity(ledger) },
    operatorSha256: sha256(operator),
  });
  writeFileSync(config, raw, { mode: 0o600 });
  writeFileSync(join(broker, "provider-ca.pem"), syntheticCa, { mode: 0o600 });
  if (fault !== "operator-missing") {
    writeFileSync(join(broker, "operator.json"), fault === "operator-digest" ? operator + "\n" : operator, { mode: 0o600 });
  }
  if (fault === "report-exists") writeFileSync(reportPath, "synthetic existing report", { mode: 0o600 });
  const checks = {
    readApproval: () => fault === "approval-missing" ? undefined :
      sha256(broker + "\0" + (fault === "approval-mismatch" ? raw + "\n" : raw)),
    readCurrentHostKey: () => keyLine("127.0.0.1", fault === "ssh-key-rotated" ? syntheticSshKey(42) : pinnedEd25519),
    verifyMounts: (broker: MountObject, ledger: MountObject, reports: MountObject) => {
      for (const directory of [broker, ledger, reports]) {
        assert.deepEqual(Object.keys(directory).sort(), ["identities", "mountId", "path"]);
      }
    },
    readFirewall: () => fault === "firewall-mismatch" ? Buffer.from("different rules\n") : firewall,
    probeNamespaces: () => true,
    resolver: {
      getServers: () => ["192.0.2.53"],
      resolve4: async () => [fault === "dns-pin-mismatch" ? "93.184.215.15" : "93.184.215.14"],
    },
  };
  return { config, checks, reportPath, path, initial: state(spent) };
}

test("the synthetic prerequisites pass inspection without obtaining a launch proof", async (t) => {
  const f = fixture(t);
  assert.equal(await inspectCodexOperatorPreflight(f.config, entry, new AbortController().signal, f.checks), undefined);
  assert.throws(() => claimCodexBrokerPreflight({}, f.config, readFileSync(f.config)), { code: "preflight-required" });
  assert.equal(existsSync(f.reportPath), false);
  assert.equal(readFileSync(f.path, "utf8"), f.initial);
});

test("operator preflight ignores a keyscan banner and still checks the pinned key", async (t) => {
  const signal = new AbortController().signal;
  const inspectKeyscan = (fault?: string) => {
    const f = fixture(t, fault);
    return inspectCodexOperatorPreflight(f.config, entry, signal, {
      ...f.checks,
      readCurrentHostKey: () => "# 127.0.0.1:22 SSH-2.0-OpenSSH_10.2\n" + f.checks.readCurrentHostKey(),
    });
  };
  await inspectKeyscan();
  await assert.rejects(inspectKeyscan("ssh-key-rotated"), { code: "ssh-key-rotated" });
});

for (const expected of ["live-disabled", "approval-missing", "approval-mismatch", "operator-missing", "operator-digest",
  "runtime-integrity", "executable-digest", "checkout-digest", "report-identity", "report-exists",
  "known-host-entry", "known-host-key-format", "ssh-key-rotated",
  "firewall-mismatch", "dns-pin-mismatch", "attempts-exhausted"]) {
  test("operator preflight refuses " + expected + " for its own reason before launch", async (t) => {
    const f = fixture(t, expected);
    await assert.rejects(inspectCodexOperatorPreflight(f.config, entry, new AbortController().signal, f.checks),
      { code: expected });
    assert.equal(readFileSync(f.path, "utf8"), f.initial);
    if (expected === "report-exists") assert.equal(readFileSync(f.reportPath, "utf8"), "synthetic existing report");
    else assert.equal(existsSync(f.reportPath), false);
  });
}

test("the CLI reports a specific refusal without printing config paths", (t) => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry, "run-live-codex", f.config], {
    env: { PATH: "/usr/bin:/bin", LANG: "C" }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "The Codex live trial was refused (approval-missing).\n");
  assert.equal(existsSync(f.reportPath), false);
});

test("a direct launcher call and a forged proof are refused before any file is opened", async () => {
  await assert.rejects(launchLiveCodexTrial(undefined as unknown as object), { code: "preflight-required" });
  await assert.rejects(launchLiveCodexTrial(Object.freeze({ configPath: "/absent", approvedConfig: Buffer.from("fake") })),
    { code: "preflight-required" });
});

test("runtime integrity follows the loaded checkout and refuses identical source in a second checkout", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "runtime-integrity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL("../src/", import.meta.url)), join(root, "src"), { recursive: true });
  const runner = join(root, "src/runtime/runner");
  const otherEntry = join(runner, "main.ts");
  const other = await import(pathToFileURL(join(runner, "codex-live-operator.ts")).href) as
    typeof import("../src/runtime/runner/codex-live-operator.ts");
  const modules = ["operator", "broker", "launcher", "mount-verifier"].map((file) => join(runner, "codex-live-" + file + ".ts"));
  const pinned = other.codexRuntimeSha256(otherEntry);
  assert.equal(pinned, codexRuntimeSha256(entry));
  const f = fixture(t, "", otherEntry, pinned);
  const signal = new AbortController().signal;
  await assert.rejects(inspectCodexOperatorPreflight(f.config, otherEntry, signal, f.checks), { code: "runtime-integrity" });
  await other.inspectCodexOperatorPreflight(f.config, otherEntry, signal, f.checks);
  for (const file of [otherEntry, ...modules]) {
    const bytes = readFileSync(file);
    writeFileSync(file, "export const changed = true;\n");
    assert.notEqual(other.codexRuntimeSha256(otherEntry), pinned);
    assert.equal(codexRuntimeSha256(entry), pinned);
    writeFileSync(file, bytes);
    assert.equal(other.codexRuntimeSha256(otherEntry), pinned);
  }
});
