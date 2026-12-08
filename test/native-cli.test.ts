import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { cliCommand, type CliEffectiveProfile } from "../src/runtime/cli-ssh.ts";
import { prepareCodexProvisioning, prepareLaunch } from "../src/runtime/runner/launch.ts";
import { inspectNativeLaunch, nativeLaunchVerifier, provisionCodexSession } from "../src/runtime/runner/native.ts";

const codex = { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: "standard", permissionMode: "workspace-write" } as const;
const claude = { provider: "claude", model: "claude-opus-5-5", effort: "medium", speed: "standard", permissionMode: "plan" } as const;
const session = "eb783142-425d-47d0-8847-fc992252a709";
const options = { skip: process.env.APP_TEST_OPENSSH !== "1" && "requires Linux Bubblewrap", timeout: 20_000 } as const;
const signal = () => new AbortController().signal;

function fixture(t: TestContext, mode: string) {
  const root = mkdtempSync(join(tmpdir(), "ac-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, "provider");
  const script = readFileSync(new URL("./fixtures/cli-runner/offline-provider.mjs", import.meta.url), "utf8")
    .replace('const fault = "recorded-codex";', "const fault = " + JSON.stringify(mode) + ";");
  writeFileSync(executable, "#!/runtime/node\n" + script, { mode: 0o700 });
  const home = join(root, "config");
  const store = join(root, "native");
  mkdirSync(store, { mode: 0o700 });
  function job(profile: CliEffectiveProfile, selected?: string) {
    return { reference: "fixture", key: "fixture", session: selected, command: cliCommand(profile, "must never reach offline CLI", !!selected) };
  }
  return { root, executable, home, store, job };
}

test("recorded Claude SDK evidence cannot attest an invented model or effort", options, async (t) => {
  const { executable, home, job } = fixture(t, "claude-forged-init");
  const launch = prepareLaunch(executable, job(claude), home);
  assert.deepEqual(await inspectNativeLaunch(launch, signal()), {
    provider: "claude", speed: "standard", permissionMode: "plan", session: launch.session,
  });
  assert.equal(await nativeLaunchVerifier()(launch, signal()), undefined);
});

test("Claude offline evidence refuses a second conflicting initialization reply", options, async (t) => {
  const { executable, home, job } = fixture(t, "claude-conflicting-reply");
  const launch = prepareLaunch(executable, job(claude), home);
  assert.equal(await inspectNativeLaunch(launch, signal()), undefined);
});

for (const fault of ["conflicting-reply", "duplicate-field", "missing-effort", "forged-notification", "foreign-session"]) {
  test(`Codex offline evidence refuses ${fault}`, options, async (t) => {
    const { executable, home, store, job } = fixture(t, fault);
    const draft = prepareCodexProvisioning(executable, job(codex), home);
    assert.equal(await provisionCodexSession(draft, store, signal()), undefined);
    assert.deepEqual(readdirSync(join(store, "native-codex")), [], "failed provisioning leaves no store or probe caches");
  });
}

test("Codex provisions and rereads a native session in separate credential-free processes", options, async (t) => {
  const { executable, home, store, job } = fixture(t, "recorded-codex");
  const draft = prepareCodexProvisioning(executable, job(codex), home);
  assert.equal(draft.args.includes("resume"), false);
  const provisioned = await provisionCodexSession(draft, store, signal());
  assert.ok(provisioned);
  assert.equal(provisioned.launch.session, session);
  assert.deepEqual(provisioned.launch.args.slice(-3), ["resume", session, "-"]);
  assert.notEqual(provisioned.launch.seal, draft.seal);
  assert.deepEqual(provisioned.attestation, { effective: codex, session, seal: provisioned.launch.seal });
  assert.deepEqual(readdirSync(provisioned.launch.nativeStore!.path).sort(), ["config.toml", "sessions"]);
  assert.equal(await provisionCodexSession(draft, store, signal()), undefined);
  assert.ok(await nativeLaunchVerifier(store)(provisioned.launch, signal()), "a refusal preserves the existing store");
});

test("a second provisioned store returning the same UUID cannot attest the first launch", options, async (t) => {
  const first = fixture(t, "recorded-codex");
  const second = fixture(t, "recorded-codex");
  const a = await provisionCodexSession(prepareCodexProvisioning(first.executable, first.job(codex), first.home), first.store, signal());
  const b = await provisionCodexSession(prepareCodexProvisioning(second.executable, second.job(codex), second.home), second.store, signal());
  assert.ok(a && b);
  assert.equal(a.launch.session, b.launch.session);
  assert.ok(await nativeLaunchVerifier(first.store)(a.launch, signal()));
  assert.equal(await nativeLaunchVerifier(second.store)(a.launch, signal()), undefined);
});

test("a native-looking copy or relocation inside worker scratch cannot attest a launch", options, async (t) => {
  const { executable, home, store, job } = fixture(t, "recorded-codex");
  const launch = await provisionCodexSession(prepareCodexProvisioning(executable, job(codex), home), store, signal());
  assert.ok(launch);
  const scratch = join(store, "trees", "worker", "scratch");
  mkdirSync(join(scratch, ".."), { recursive: true, mode: 0o700 });
  const sealedPath = launch.launch.nativeStore!.path;
  renameSync(sealedPath, scratch);
  symlinkSync(scratch, sealedPath);
  assert.equal(await nativeLaunchVerifier(store)(launch.launch, signal()), undefined);
  assert.equal(await nativeLaunchVerifier(scratch)(launch.launch, signal()), undefined);
});

test("the provisioner refuses to create a valid session store under an existing supervisor's worker scratch", options, async (t) => {
  const { executable, home, store, job } = fixture(t, "recorded-codex");
  writeFileSync(join(store, "journal.db"), "", { mode: 0o600 });
  const scratch = join(store, "trees", "worker", "scratch");
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const draft = prepareCodexProvisioning(executable, job(codex), home);
  assert.equal(await provisionCodexSession(draft, scratch, signal()), undefined);
  assert.deepEqual(readdirSync(scratch), []);
});

test("native verifier refuses changed sealed launch inputs", options, async (t) => {
  for (const field of ["executable", "config", "argv", "run", "history"] as const) {
    const { executable, home, store, job, root } = fixture(t, "recorded-codex");
    const reserved = await provisionCodexSession(prepareCodexProvisioning(executable, job(codex), home), store, signal());
    assert.ok(reserved);
    let { launch } = reserved;
    if (field === "argv") launch = { ...launch, args: [...launch.args.slice(0, -1), "different"] };
    else if (field === "run") launch = { ...launch, reference: "other-turn" };
    else if (field === "history") {
      const { path, history } = launch.nativeStore!;
      const file = join(path, history);
      chmodSync(file, 0o600);
      writeFileSync(file, '{"replaced":true}\n');
      chmodSync(file, 0o400);
    }
    else {
      const original = field === "config" ? join(home, "config.toml") : executable;
      const replacement = join(root, "replacement");
      writeFileSync(replacement, readFileSync(original, "utf8") + "\n", { mode: field === "config" ? 0o400 : 0o700 });
      renameSync(replacement, original);
    }
    assert.equal(await nativeLaunchVerifier(store)(launch, signal()), undefined, field);
  }
});

for (const entry of ["auth.json", "AGENTS.md", "skills", ".codex", "public-directory", "nested-symlink"]) {
  test(`native store rejects ${entry}`, options, async (t) => {
    const { executable, home, store, job } = fixture(t, "recorded-codex");
    const reserved = await provisionCodexSession(prepareCodexProvisioning(executable, job(codex), home), store, signal());
    assert.ok(reserved);
    const { path } = reserved.launch.nativeStore!;
    if (entry === "public-directory") chmodSync(join(path, "sessions"), 0o755);
    else if (entry === "nested-symlink") {
      renameSync(join(path, "sessions"), join(path, "elsewhere"));
      symlinkSync("elsewhere", join(path, "sessions"));
    } else if (entry === "skills" || entry === ".codex") mkdirSync(join(path, entry), { mode: 0o700 });
    else writeFileSync(join(path, entry), "fixture", { mode: 0o600 });
    assert.equal(await nativeLaunchVerifier(store)(reserved.launch, signal()), undefined);
  });
}
