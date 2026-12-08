import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createAuthenticatedHandler } from "../src/auth/index.ts";
import { openDatabase, transitionRun } from "../src/db/index.ts";
import { parseCliInventory } from "../src/runtime/cli-config.ts";
import { CliSshRuntime, cliCommand, cliRunReference } from "../src/runtime/cli-ssh.ts";
import { createCliSshTransport } from "../src/runtime/openssh-transport.ts";
import { createAgentReports, REPORT_PATH } from "../src/runtime/reports.ts";
import { makeWorktree, resolveBase } from "../src/runtime/runner/git.ts";
import { prepareCodexProvisioning } from "../src/runtime/runner/launch.ts";
import { provisionCodexSession } from "../src/runtime/runner/native.ts";
import type { RuntimeHandle, RuntimeStart } from "../src/runtime/runtime.ts";
import { checkStateMounts, processGone, processStart, readBootId, readPidNamespace } from "../src/runtime/runner/platform.ts";
import { loopbackSsh } from "./support/cli-ssh-trial.ts";
import { rawFixture } from "./support/db.ts";

const entry = fileURLToPath(new URL("../src/runtime/runner/main.ts", import.meta.url));
const profile = { provider: "codex", model: "fixture-model", effort: "high" } as const;
const project = "example/runner";

function git(...args: string[]): void {
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    env: { PATH: "/usr/bin:/bin", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

test("runner rejects state under a host directory mounted into every worker", () => {
  for (const path of ["/usr", "/usr/local/runner/journal", "/lib/private", "/lib64/private"]) {
    assert.throws(() => checkStateMounts(path), /state would be visible/);
  }
  assert.doesNotThrow(() => checkStateMounts("/var/tmp/runner"));
});

test("runner commits an absence before refusing a crossed late start", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ac-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const repo = join(root, "repo");
  mkdirSync(state, { mode: 0o700 });
  git("init", "-q", "--template=", repo);
  const config = join(root, "runner.json");
  writeFileSync(config, JSON.stringify({ state, projects: { [project]: repo }, profile, executable: "/bin/false" }), { mode: 0o600 });
  function call(mode: string, input?: object) {
    return JSON.parse(execFileSync(process.execPath, [entry, mode, config], {
      input: input && JSON.stringify(input), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    }));
  }
  const { identity } = call("init");
  const launchKey = "test:crossed";
  const reference = createHash("sha256").update(JSON.stringify([identity, launchKey])).digest("hex");
  const handle = { reference, launchKey };
  assert.deepEqual(call("exchange", { identity, request: { operation: "lookup", handle } }),
    { identity, kind: "absent", reference });
  assert.deepEqual(call("exchange", { identity, request: {
    operation: "start", handle, project, repository: repo, worktree: { base: "main" },
    command: { executable: "codex", args: [], stdin: "Disposable fixture", expected: { ...profile, speed: "standard", permissionMode: "workspace-write" } },
  } }), { identity, kind: "refused", reference, retained: true });
});

async function until<T>(check: () => T | undefined | Promise<T | undefined>, timeoutMs = 6500): Promise<T> {
  const end = performance.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    assert.ok(performance.now() < end, "Runner fixture did not finish in time.");
    await delay(35);
  }
}

function relaySocket(state: string, handle: RuntimeHandle): string {
  const folder = createHash("sha256").update(JSON.stringify([handle.reference, handle.launchKey])).digest("hex").slice(0, 24);
  return join(state, folder, "report.sock");
}

function postReport(socketPath: string, body: object, path = "/"): Promise<number> {
  const data = JSON.stringify(body);
  return new Promise((resolve) => {
    const request = httpRequest({ socketPath, path, method: "POST", agent: false, headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(data),
    } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    request.setTimeout(4_000, () => request.destroy());
    request.on("error", () => resolve(0));
    request.end(data);
  });
}

const profiles = [
  { profile: { provider: "claude", model: "fixture-worker", effort: "medium" }, role: "work", writable: true },
  { profile: { provider: "claude", model: "fixture-reviewer", effort: "medium" }, role: "review", writable: false },
] as const;
const codexFixture = { profile, role: "work" } as const;

const fixtureEntry = fileURLToPath(new URL("./fixtures/cli-runner/interceptor.ts", import.meta.url));
const runnerOptions = {
  skip: process.env.APP_TEST_OPENSSH !== "1" && "set APP_TEST_OPENSSH=1 to exercise Linux worker isolation over loopback",
  timeout: 75_000,
} as const;

async function runnerFixture(t: TestContext, fixture: typeof profiles[number] | typeof codexFixture, options: {
  dropFirst?: boolean; trustedFixture?: boolean; startupTimeoutMs?: number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "ac-runner-"));
  const state = join(root, "state");
  const repo = join(root, "repo");
  mkdirSync(state, { mode: 0o700 });
  const db = rawFixture(openDatabase(join(root, "app.db")));
  const run = transitionRun(db, 1, "starting", 10, "test");
  const { launch_key } = run;
  const reports = createAgentReports(db, randomBytes(32), () => 30);
  const resources: {
    handler?: ReturnType<typeof createAuthenticatedHandler>;
    closeSsh?: () => Promise<void>;
    closeTransport?: () => void | Promise<void>;
    beforeReport?: () => Promise<void>;
  } = {};
  const listener = createServer(async (req, res) => {
    await resources.beforeReport?.();
    if (!res.destroyed) resources.handler?.(req, res);
  });
  const cleanup: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    try {
      await Promise.allSettled(cleanup.map((cancel) => cancel()));
      await resources.closeTransport?.();
      await resources.closeSsh?.();
    } finally {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const origin = ["http:", "", `127.0.0.1:${address.port}`].join("/");
  resources.handler = createAuthenticatedHandler(db, { origins: [origin], bearerPost: reports.route }, (_req, res) => {
    res.writeHead(404).end();
  });
  const config = join(root, "runner.json");
  git("init", "-q", "--template=", "--initial-branch=main", repo);
  writeFileSync(join(repo, "README.md"), "Disposable origin.\n");
  git("-C", repo, "add", "README.md");
  git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "-qm", "Fixture");
  const executable = join(root, "provider");
  const workerScript = readFileSync(new URL("./fixtures/cli-runner/provider.mjs", import.meta.url), "utf8");
  const script = fixture.profile.provider === "codex" ? (() => {
    const offline = readFileSync(new URL("./fixtures/cli-runner/offline-provider.mjs", import.meta.url), "utf8")
      .replaceAll('"gpt-6.2-sol"', JSON.stringify(fixture.profile.model));
    return 'await import("data:text/javascript;base64," + (process.argv.includes("app-server") ? ' +
      JSON.stringify(Buffer.from(offline).toString("base64")) + " : " + JSON.stringify(Buffer.from(workerScript).toString("base64")) + "));";
  })() : workerScript;
  writeFileSync(executable, "#!/runtime/node\n" + script, { mode: 0o700 });
  writeFileSync(config, JSON.stringify({ state, projects: { [project]: repo }, profile: fixture.profile, executable, reportOrigin: origin, startupTimeoutMs: options.startupTimeoutMs }),
    { mode: 0o600 });
  const { identity } = JSON.parse(execFileSync(process.execPath, [entry, "init", config], { encoding: "utf8" }));
  const sshEntry = join(root, "ssh-runner.mjs");
  writeFileSync(sshEntry, `#!${process.execPath}
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
if (process.env.SSH_ORIGINAL_COMMAND !== "app-cli-runner") process.exit(1);
let dropFirstReply = false;
if (${options.dropFirst ?? true}) try {
closeSync(openSync(new URL("reply-dropped", import.meta.url), "wx", 0o600));
dropFirstReply = true;
} catch (error) {
if (error.code !== "EEXIST") throw error;
}
const child = spawn(process.execPath, ${JSON.stringify([options.trustedFixture === false ? entry : fixtureEntry, "exchange", config])}, {
stdio: ["inherit", dropFirstReply ? "pipe" : "inherit", "inherit"],
});
child.stdout?.resume();
child.on("close", (code) => {
if (dropFirstReply) process.kill(process.pid, "SIGKILL");
else process.exitCode = code ?? 1;
});
`, { mode: 0o700 });
  const knownHosts = join(root, "known_hosts");
  const ssh = await loopbackSsh(root, sshEntry, userInfo().username, knownHosts);
  resources.closeSsh = ssh.close;
  const [host] = parseCliInventory({ hosts: [{
    name: "runner fixture", host: "127.0.0.1", user: userInfo().username, port: ssh.port,
    knownHosts, identity, profile: fixture.profile, projects: { [project]: repo },
  }] });
  const transport = createCliSshTransport();
  resources.closeTransport = transport.close;
  const bearer = reports.bridgeCredential(run.id);
  const reporting = fixture.role === "work"
    ? { url: origin + REPORT_PATH, token: bearer }
    : undefined;
  const context = { identity: () => host.identity, role: () => fixture.role,
    reporting: (key: string) => key === launch_key ? reporting : undefined };
  const restarted = new CliSshRuntime(host, transport, reports.result, context);
  function request(key: string, prompt = "Exercise the disposable fixture."): RuntimeStart {
    const handle = { reference: cliRunReference(identity, key), launchKey: key };
    cleanup.push(() => restarted.cancel(handle));
    return { launchKey: key, project, prompt, worktree: { base: "main" } };
  }

  return { state, repo, config, executable, reports, reporting, run, launch_key, host, transport, context, restarted, request, resources, identity };
}

test("a fresh Codex launch refuses before starting a worker", runnerOptions, async (t) => {
  const { state, identity, restarted, request } = await runnerFixture(t, codexFixture, { dropFirst: false });
  const input = request("fixture:new-codex");
  await assert.rejects(restarted.start(input), {
    kind: "permanent", reason: "codex-session-provisioner-required",
    message: "new Codex sessions need a native session provisioner; not supported yet",
  });
  assert.equal(existsSync(join(state, "trees", cliRunReference(identity, input.launchKey))), false);
  assert.deepEqual(await restarted.list(input.launchKey), []);
});

test("runner relays stay direct, keep authorization private, and stop on cancel or supervisor death", runnerOptions, async (t) => {
  const { state, restarted, request, reporting, run, launch_key } = await runnerFixture(t, profiles[0], { dropFirst: false });
  const token = "fixture-" + randomBytes(16).toString("hex");
  const observed: unknown[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    observed.push({ path: req.url, method: req.method, authorized: req.headers.authorization === "Bearer " + token, body });
    if (body.input === "redirect") return void res.writeHead(307, { location: "/elsewhere" }).end();
    res.writeHead(200, { authorization: "Bearer " + token }).end(token);
  });
  t.after(() => {
    upstream.closeAllConnections();
    return new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  const credentialPath = join(state, "fixture-provider-access");
  writeFileSync(credentialPath, JSON.stringify({ port, token }), { mode: 0o600 });
  let proxied = 0;
  const proxy = createServer((_req, res) => { proxied++; res.writeHead(500).end(); });
  proxy.on("connect", (_req, socket) => { proxied++; socket.destroy(); });
  t.after(() => {
    proxy.closeAllConnections();
    return new Promise<void>((resolve) => proxy.close(() => resolve()));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress !== "string");
  writeFileSync(join(state, "fixture-proxy-port"), String(proxyAddress.port), { mode: 0o600 });
  const handle = await restarted.start({ ...request(launch_key), reporting });
  const result = join(state, "trees", handle.reference, "scratch", "provider-outcome");
  const probe = join(dirname(result), "probe-provider");
  writeFileSync(probe + ".tmp", JSON.stringify({ port, credentialPath }));
  renameSync(probe + ".tmp", probe);
  assert.deepEqual(JSON.parse(await until(() => existsSync(result) ? readFileSync(result, "utf8") : undefined)), {
    direct: false, credentialFile: false, credentialEnvironment: false,
    allowed: { status: 204, body: "", authorization: null },
    wrongRoute: { status: 404, body: "", authorization: null },
    wrongMethod: { status: 404, body: "", authorization: null },
    absolute: { status: 404, body: "", authorization: null },
    redirect: { status: 502, body: "", authorization: null },
  });
  assert.deepEqual(observed, ["fixture", "redirect"].map((input) => ({
    path: "/v1/messages", method: "POST", authorized: true, body: { input },
  })));
  const report = { version: 1, report_id: randomUUID(), run_id: run.id, card_id: run.card_id, launch_key,
    role: "work", status: "blocked", result: { reason: "Disposable fixture report." } };
  assert.equal(await postReport(relaySocket(state, handle), report), 204);
  assert.deepEqual(await restarted.result(handle), report);
  assert.equal(proxied, 0);
  assert.equal((await restarted.cancel(handle)).workerProcess, "stopped");
  assert.equal(existsSync(join(dirname(relaySocket(state, handle)), "provider.sock")), false);

  const dying = await restarted.start(request("fixture:provider-killed"));
  const providerSocket = join(dirname(relaySocket(state, dying)), "provider.sock");
  const journal = new DatabaseSync(join(state, "journal.db"));
  const owner = journal.prepare("SELECT owner_pid,owner_started FROM turns WHERE reference=? AND key=?")
    .get(dying.reference, dying.launchKey);
  journal.close();
  assert.ok(typeof owner?.owner_pid === "number" && typeof owner.owner_started === "string");
  const { owner_pid: pid, owner_started: started } = owner;
  assert.equal(processStart(pid), started);
  assert.equal(await postReport(providerSocket, { input: "before supervisor death" }, "/v1/messages"), 204);
  process.kill(pid, "SIGKILL");
  await until(() => processGone(pid, started) ? true : undefined);
  assert.equal(await postReport(providerSocket, { input: "after supervisor death" }, "/v1/messages"), 0);
});

test("Codex can resume an existing fixture session only after host attestation", runnerOptions, async (t) => {
  const { state, repo, executable, identity, restarted, request } = await runnerFixture(t, codexFixture, { dropFirst: false });
  const launchKey = "fixture:prior-codex";
  const reference = cliRunReference(identity, launchKey);
  const parent = { launchKey, reference };
  const resumedKey = "fixture:resume-codex";
  const draft = prepareCodexProvisioning(executable, {
    reference: cliRunReference(identity, resumedKey), key: resumedKey,
    command: cliCommand({ ...profile, speed: "standard", permissionMode: "workspace-write" }, "Fixture", false),
  }, join(state, "fixture-native-config"));
  const provisioned = await provisionCodexSession(draft, state, AbortSignal.timeout(8000));
  assert.ok(provisioned);
  const { session } = provisioned.launch;
  const tree = join(state, "trees", reference);
  mkdirSync(dirname(tree), { mode: 0o700 });
  await makeWorktree(tree, repo, resolveBase(repo, "main"), undefined, new AbortController().signal);
  const scratch = join(tree, "scratch");
  const journal = new DatabaseSync(join(state, "journal.db"));
  try {
    journal.prepare("INSERT INTO runs (reference,launch_key,project,tree,read_only) VALUES (?,?,?,?,0)")
      .run(reference, launchKey, project, reference);
    journal.prepare(`INSERT INTO turns (reference,key,tree,request_digest,state,revision,session,evidence)
      VALUES (?,?,?,?,'idle',?,?,?)`).run(reference, launchKey, reference, "fixture", randomBytes(32).toString("hex"),
      randomUUID(), JSON.stringify({ ...profile, speed: "standard", permissionMode: "workspace-write" }));
    await assert.rejects(restarted.start({ ...request("fixture:unknown-codex-session"), worktree: undefined, resume: parent }),
      { kind: "unclear" });
    assert.equal(existsSync(join(scratch, "observed.json")), false);
    journal.prepare("UPDATE turns SET session=? WHERE reference=?").run(session, reference);
  } finally {
    journal.close();
  }
  const resumed = await restarted.start({ ...request(resumedKey), worktree: undefined, resume: parent });
  const observed = join(scratch, "observed.json");
  const effective = JSON.parse(await until(() => existsSync(observed) ? readFileSync(observed, "utf8") : undefined));
  assert.equal(effective.session, session);
  assert.equal(effective.resumed, true);
  assert.equal(effective.isolationFlags, true);
  assert.equal(effective.cwd, "/work");
  assert.equal(effective.homeWrite, false);
  assert.equal((await restarted.cancel(resumed)).workerProcess, "stopped");
});

for (const fixture of profiles) {
  test(`isolated runner supervises the Claude ${fixture.role} fixture over OpenSSH`, runnerOptions, async (t) => {
    const { state, repo, reporting, run, launch_key, host, transport, reports, context, restarted, request, resources, identity } =
      await runnerFixture(t, fixture);
    const first = request(launch_key, "Plant configuration before the next turn.");
    const original = new CliSshRuntime(host, transport, reports.result, context);
    await assert.rejects(original.start({ ...first, reporting }), { kind: "unclear" });
    const [{ handle, observation }] = await restarted.list(launch_key);
    assert.equal(observation.status, "running");
    assert.deepEqual(await restarted.start({ ...first, reporting }), handle);
    const scratch = join(state, "trees", handle.reference, "scratch");
    const observed = join(scratch, "observed.json");
    const firstObserved = JSON.parse(await until(() => existsSync(observed) ? readFileSync(observed, "utf8") : undefined));
    assert.equal(firstObserved.checkoutWrite, fixture.writable);
    assert.equal(firstObserved.outsideVisible, false);
    assert.equal(firstObserved.externalInterfaces, 0);
    assert.equal(firstObserved.procVisible, false);
    assert.equal(firstObserved.inheritedControlSocket, false);
    assert.equal(firstObserved.home, "/cli-home");
    assert.equal(firstObserved.cwd, "/cli-home");
    assert.equal(firstObserved.homeWrite, false);
    assert.equal(firstObserved.isolationFlags, true);
    assert.equal(firstObserved.relayCredentialPresent, false);
    assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "Disposable origin.\n");

    const delayed = request("fixture:late-start");
    assert.deepEqual(await restarted.list(delayed.launchKey), []);
    await assert.rejects(restarted.start(delayed), { kind: "refused", retainedStartRefusal: true });
    assert.deepEqual(await restarted.status(handle), observation, "the late refusal is scoped to its own reference");

    if (reporting) {
      const body = { version: 1, report_id: randomUUID(), run_id: run.id, card_id: run.card_id, launch_key,
        role: "work", status: "blocked", result: { reason: "Disposable fixture report." } };
      const reportStatus = join(scratch, "report-status");
      async function submit(value: object): Promise<string> {
        rmSync(reportStatus, { force: true });
        const temporary = join(scratch, "submit.tmp");
        writeFileSync(temporary, JSON.stringify(value));
        renameSync(temporary, join(scratch, "report.json"));
        return until(() => existsSync(reportStatus) ? readFileSync(reportStatus, "utf8") : undefined);
      }
      assert.equal(await submit({ ...body, card_id: run.card_id + 1 }), "1");
      assert.equal(await restarted.result(handle), undefined);
      assert.equal(await submit(body), "0");
      assert.deepEqual(await restarted.result(handle), body);
      const socket = relaySocket(state, handle);
      let arrived!: () => void;
      const contact = new Promise<void>((resolve) => { arrived = resolve; });
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      resources.beforeReport = async () => {
        arrived();
        await held;
      };
      const pending = postReport(socket, body);
      try {
        await contact;
        assert.equal(await postReport(socket, body), 429, "the relay rejects a concurrent report");
      } finally {
        resources.beforeReport = undefined;
        release();
      }
      assert.equal(await pending, 204);
      assert.equal(await postReport(socket, body), 204);
      assert.equal(await postReport(socket, body), 429, "the relay caps admissions per turn");
    }

    if (fixture.role === "work") {
      for (const [key, prompt] of [["fixture:mismatch", "Wrong profile"], ["fixture:unknown", "Unknown effort"],
        ["fixture:spoofed", "Incomplete then correct"], ["fixture:helper-forged", "Forge stdout"]]) {
        await assert.rejects(restarted.start(request(key, prompt)), { kind: "unclear" });
      }
    }

    const fixKey = "fixture:resumed";
    const fixRequest = request(fixKey);
    const resumeInput = { ...fixRequest, worktree: undefined, resume: handle };
    await assert.rejects(restarted.start(resumeInput), { kind: "refused" });
    const targets = [join(state, "journal.db"), relaySocket(state, handle),
      join(state, "trees", handle.reference, "checkout", "README.md")];
    const decoy = await restarted.start(request("fixture:decoy", "Large stdout\nForge stdout\nProbe mounts " + JSON.stringify(targets)));
    const decoyObservation = join(state, "trees", decoy.reference, "scratch", "observed.json");
    const isolated = JSON.parse(await until(() => existsSync(decoyObservation) ? readFileSync(decoyObservation, "utf8") : undefined));
    assert.deepEqual(isolated.mountsExposed, [false, false, false]);
    const decoyStatus = await transport.exchange(host, { operation: "status", handle: decoy }, undefined);
    assert.equal((decoyStatus as { dispatch: { effective: { model: string } } }).dispatch.effective.model, fixture.profile.model);
    if (existsSync("/usr/bin/prlimit")) assert.equal(isolated.descriptorLimit, "256");
    assert.deepEqual(await restarted.cancel(handle), { workerProcess: "stopped", backgroundProcesses: "unchecked" });
    assert.equal((await restarted.status(decoy)).status, "running");
    assert.equal((await restarted.status(handle)).status, "gone");
    if (reporting) {
      assert.deepEqual(await transport.exchange(host, { operation: "enable-relay", handle, dedupeKey: launch_key }, reporting),
        { identity, kind: "relay-closed", reference: handle.reference, dedupeKey: launch_key });
      assert.equal(await postReport(relaySocket(state, handle), {}), 0, "the closed relay socket accepts no new reports");
    }
    const resumed = await restarted.start(resumeInput);
    await until(() => {
      const replay = JSON.parse(readFileSync(observed, "utf8"));
      if (!replay.resumed) return;
      assert.equal(replay.session, firstObserved.session);
      assert.equal(replay.plantedScratch, true);
      assert.equal(replay.plantedWork, fixture.writable);
      assert.equal(replay.plantedHome, false);
      assert.equal(replay.homeWrite, false);
      assert.equal(replay.isolationFlags, true);
      return true;
    });
    writeFileSync(join(scratch, "finish"), "");
    await until(async () => (await restarted.status(resumed)).status === "idle" ? true : undefined);
    assert.equal(await restarted.wasSent(resumed, "fixture:late-reminder"), false);
    await assert.rejects(restarted.send(resumed, "Late reminder", "fixture:late-reminder"), { kind: "refused" });
    if (reporting) {
      const reminderKey = "fixture:reminder";
      const recoveryContext = { ...context, reporting: () => reporting };
      const disconnected = new CliSshRuntime(host, {
        async exchange(...args) {
          if (args[1].operation === "enable-relay") throw new Error("Lost reminder relay exchange.");
          return transport.exchange(...args);
        },
      }, reports.result, recoveryContext);
      await assert.rejects(disconnected.send(resumed, "Accepted reminder", reminderKey), { kind: "unclear" });
      const relayKeys: string[] = [];
      const recovery = new CliSshRuntime(host, {
        async exchange(...args) {
          if (args[1].operation === "enable-relay") relayKeys.push(args[1].dedupeKey);
          return transport.exchange(...args);
        },
      }, reports.result, recoveryContext);
      await recovery.list(resumed.launchKey);
      assert.deepEqual(relayKeys, [reminderKey]);
    } else {
      await restarted.send(resumed, "Accepted reminder", "fixture:reminder");
    }
    assert.equal(await restarted.wasSent(resumed, "fixture:reminder"), true);
    assert.equal((await restarted.cancel(resumed)).workerProcess, "stopped");

  });
}

test("a reserved reminder is recovered once and an unproved stop waits for reboot evidence", runnerOptions, async (t) => {
  const { state, restarted, request, host, transport } = await runnerFixture(t, profiles[0], { dropFirst: false });
  const run = await restarted.start(request("fixture:owner"));
  const scratch = join(state, "trees", run.reference, "scratch");
  writeFileSync(join(scratch, "finish"), "");
  await until(async () => (await restarted.status(run)).status === "idle" ? true : undefined);

  const marker = "fixture:unclaimed";
  const message = "Recover the reserved reminder.";
  writeFileSync(join(state, "skip-next-claim"), "");
  await assert.rejects(restarted.send(run, message, marker), { kind: "unclear" });
  await assert.rejects(restarted.wasSent(run, marker), { kind: "unclear" });
  const paths = await Promise.all([
    restarted.recoverPendingReminder(run, message, marker),
    restarted.recoverPendingReminder(run, message, marker),
  ]);
  assert.deepEqual(paths, [true, true]);
  assert.equal(await until(() => readFileSync(join(scratch, "turn-count"), "utf8") === "2" ? 2 : undefined), 2);
  writeFileSync(join(scratch, "finish"), "");
  await until(async () => (await restarted.status(run)).status === "idle" ? true : undefined);

  // A fresh reminder proves that the earlier recovery released the session lock.
  const orphan = "fixture:orphan";
  await restarted.send(run, "A supervised fixture turn.", orphan);
  const journal = new DatabaseSync(join(state, "journal.db"));
  try {
    const owner = journal.prepare("SELECT owner_pid,owner_started,owner_boot FROM turns WHERE reference=? AND key=?")
      .get(run.reference, orphan);
    assert.equal(typeof owner?.owner_pid, "number");
    const pid = owner!.owner_pid as number;
    assert.equal(owner?.owner_boot, readBootId());
    assert.equal(processStart(pid), owner?.owner_started);
    process.kill(pid, "SIGKILL");
    await until(() => processStart(pid) === undefined ? true : undefined);
    await assert.rejects(restarted.status(run), { kind: "unclear" });
    assert.equal((await restarted.cancel(run)).workerProcess, "unchecked");
    journal.prepare("UPDATE turns SET owner_boot=? WHERE reference=? AND key=?").run(randomUUID(), run.reference, orphan);
    await assert.rejects(transport.exchange({ ...host, identity: "0".repeat(64) }, { operation: "cancel", handle: run }, undefined));
    assert.equal(journal.prepare("SELECT state FROM turns WHERE reference=? AND key=?").get(run.reference, orphan)?.state, "running");
    assert.equal((await restarted.status(run)).status, "gone");
    assert.equal((await restarted.cancel(run)).workerProcess, "stopped");
  } finally {
    journal.close();
  }
});

test("startup and finalization survive journal contention and cancel an unverified worker", runnerOptions, async (t) => {
  const { state, identity, restarted, request, host, transport } = await runnerFixture(t, profiles[0], { dropFirst: false });
  function allocate(key: string) {
    const reference = cliRunReference(identity, key);
    return { handle: { launchKey: key, reference }, scratch: join(state, "trees", reference, "scratch") };
  }
  const { handle, scratch } = allocate("fixture:lock");
  const start = restarted.start(request(handle.launchKey, "Wait for startup")).catch((error: unknown) => {
    assert.deepEqual((error as { kind?: unknown }).kind, "unclear");
  });
  await until(() => existsSync(join(state, handle.launchKey + ".ready")) ? true : undefined);
  const lock = new DatabaseSync(join(state, "journal.db"));
  async function contested(signalFile: string): Promise<void> {
    lock.exec("BEGIN IMMEDIATE");
    try {
      writeFileSync(signalFile, "");
      await delay(2750);
    } finally {
      lock.exec("ROLLBACK");
    }
  }
  try {
    await contested(join(state, handle.launchKey + ".continue"));
    await start;
    await until(async () => {
      try { return (await restarted.status(handle)).status === "running" ? true : undefined; }
      catch { return undefined; }
    });
    await contested(join(scratch, "finish"));
    await until(async () => {
      try { return (await restarted.status(handle)).status === "idle" ? true : undefined; }
      catch { return undefined; }
    });
  } finally {
    lock.close();
  }

  const pending = allocate("fixture:cancel-starting");
  const starting = assert.rejects(restarted.start(request(pending.handle.launchKey, "Wait for startup")), { kind: "unclear" });
  await until(() => existsSync(join(state, pending.handle.launchKey + ".ready")) ? true : undefined);
  const queued = await transport.exchange(host, { operation: "status", handle: pending.handle }, undefined);
  assert.equal((queued as { run: { status: string } }).run.status, "queued");
  const socket = dirname(relaySocket(state, pending.handle)) + ".sock";
  const heldSocket = socket + ".held";
  renameSync(socket, heldSocket);
  try {
    assert.deepEqual(await transport.exchange(host, { operation: "status", handle: pending.handle }, undefined),
      { identity, kind: "unclear" });
  } finally {
    renameSync(heldSocket, socket);
  }
  assert.equal((await restarted.cancel(pending.handle)).workerProcess, "stopped");
  await starting;

  for (const failure of ["missing-sandbox", "broken-sandbox"]) {
    const toggle = join(state, failure);
    writeFileSync(toggle, "");
    try {
      const failed = allocate("fixture:" + failure);
      await assert.rejects(restarted.start(request(failed.handle.launchKey)), { kind: "unclear" });
      const outcome = await transport.exchange(host, { operation: "status", handle: failed.handle }, undefined);
      assert.equal((outcome as { run: { status: string; workerStopped: boolean } }).run.status, "errored");
      assert.equal((await restarted.cancel(failed.handle)).workerProcess, "stopped");
    } finally {
      rmSync(toggle, { force: true });
    }
  }
});

test("the built-in runner withholds a launch when native profile evidence is unavailable", runnerOptions, async (t) => {
  const { state, host, transport, restarted, request, identity } =
    await runnerFixture(t, profiles[0], { dropFirst: false, trustedFixture: false });
  const input = request("fixture:untrusted-worker", "Forge stdout");
  const handle = { launchKey: input.launchKey, reference: cliRunReference(identity, input.launchKey) };
  await assert.rejects(restarted.start(input), { kind: "unclear" });
  const outcome = await transport.exchange(host, { operation: "status", handle }, undefined);
  assert.equal((outcome as { run: { status: string } }).run.status, "errored");
  assert.equal(Object.hasOwn(outcome as object, "dispatch"), false);
  assert.equal(existsSync(join(state, "trees", handle.reference)), false);
});

test("the runner uses its configured deadline for unavailable startup evidence", runnerOptions, async (t) => {
  const { state, host, transport, restarted, request, identity } =
    await runnerFixture(t, profiles[0], { dropFirst: false, startupTimeoutMs: 1_000 });
  const input = request("fixture:deadline");
  const handle = { launchKey: input.launchKey, reference: cliRunReference(identity, input.launchKey) };
  await assert.rejects(restarted.start(input), { kind: "unclear" });
  const outcome = await transport.exchange(host, { operation: "status", handle }, undefined);
  assert.equal((outcome as { run: { status: string } }).run.status, "errored");
  assert.equal(existsSync(join(state, "trees", handle.reference)), false);
});

test("an operator can audit and clear a lock only after proving the supervisor and sandbox stopped", runnerOptions, async (t) => {
  const { state, config, restarted, request } = await runnerFixture(t, profiles[0], { dropFirst: false });
  const handle = await restarted.start(request("fixture:stale-lock"));
  const journal = new DatabaseSync(join(state, "journal.db"));
  try {
    function clear() {
      const result = spawnSync(process.execPath, [entry, "clear-stale", config, handle.reference, handle.launchKey], {
        encoding: "utf8", timeout: 5000,
      });
      return { status: result.status, outcome: JSON.parse(result.stdout) };
    }
    assert.deepEqual(clear(), { status: 1, outcome: { cleared: false, reason: "owner-may-be-live" } });
    const prior = journal.prepare("SELECT revision FROM turns WHERE reference=? AND key=?").get(handle.reference, handle.launchKey);
    const checkout = realpathSync(process.cwd());
    const foreign = spawnSync("/usr/bin/bwrap", [
      "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent",
      "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
      "--symlink", "usr/bin", "/bin", "--dev", "/dev", "--proc", "/proc",
      "--ro-bind", realpathSync(process.execPath), "/runtime/node",
      "--ro-bind", checkout, checkout, "--ro-bind", dirname(config), dirname(config), "--bind", state, state,
      "--", "/runtime/node", entry, "clear-stale", config, handle.reference, handle.launchKey,
    ], { encoding: "utf8", timeout: 5000 });
    // Keep the fixture supervisor cancellable if the regression incorrectly releases its live lock.
    if (foreign.status === 0) {
      journal.prepare("UPDATE turns SET state='running',revision=? WHERE reference=? AND key=?")
        .run(prior!.revision, handle.reference, handle.launchKey);
      journal.prepare("DELETE FROM stale_lock_audit WHERE reference=? AND key=?").run(handle.reference, handle.launchKey);
    }
    assert.equal(foreign.status, 1, foreign.stderr);
    assert.deepEqual(JSON.parse(foreign.stdout), { cleared: false, reason: "owner-namespace-unproved" });
    assert.equal((await restarted.status(handle)).status, "running");
    const work = journal.prepare("SELECT owner_pid,owner_started,sandbox_pid,sandbox_started FROM turns WHERE reference=? AND key=?")
      .get(handle.reference, handle.launchKey);
    assert.ok(work && typeof work.owner_pid === "number" && typeof work.owner_started === "string" &&
      typeof work.sandbox_pid === "number" && typeof work.sandbox_started === "string");
    assert.equal(processStart(work.owner_pid), work.owner_started);
    process.kill(work.owner_pid, "SIGKILL");
    const { owner_pid: owner, owner_started: ownerStarted, sandbox_pid: jail, sandbox_started: jailStarted } = work;
    await until(() => processGone(owner, ownerStarted) && processGone(jail, jailStarted) ? true : undefined);

    const setJail = journal.prepare("UPDATE turns SET sandbox_pid=?,sandbox_started=? WHERE reference=? AND key=?");
    setJail.run(process.pid, processStart(process.pid)!, handle.reference, handle.launchKey);
    assert.deepEqual(clear(), { status: 1, outcome: { cleared: false, reason: "sandbox-stop-unproved" } });
    setJail.run(jail, jailStarted, handle.reference, handle.launchKey);
    assert.equal(journal.prepare("SELECT COUNT(*) AS count FROM stale_lock_audit").get()?.count, 0);
    assert.deepEqual(clear(), { status: 0, outcome: { cleared: true, proof: "sandbox-namespace-exited" } });
    const audit = journal.prepare("SELECT proof,operator_uid,owner_pid,owner_namespace FROM stale_lock_audit WHERE reference=? AND key=?")
      .get(handle.reference, handle.launchKey);
    assert.deepEqual({ ...audit }, {
      proof: "sandbox-namespace-exited", operator_uid: process.getuid!(), owner_pid: owner, owner_namespace: readPidNamespace(),
    });
    const resumed = await restarted.start({ ...request("fixture:after-clear"), worktree: undefined, resume: handle });
    assert.equal((await restarted.cancel(resumed)).workerProcess, "stopped");
  } finally {
    journal.close();
  }
});

test("the runner refuses to launch when the sealed configuration changes after attestation", runnerOptions, async (t) => {
  const { state, restarted, request, identity } = await runnerFixture(t, profiles[0], { dropFirst: false });
  const input = request("fixture:seal-changed");
  await assert.rejects(restarted.start(input), { kind: "unclear" });
  assert.equal(existsSync(join(state, "trees", cliRunReference(identity, input.launchKey))), false);
});

test("the runner refuses to launch when the sealed executable is swapped after attestation", runnerOptions, async (t) => {
  const { state, identity, restarted, request } = await runnerFixture(t, profiles[0], { dropFirst: false });
  const input = request("fixture:binary-changed");
  await assert.rejects(restarted.start(input), { kind: "unclear" });
  assert.match(readFileSync(join(dirname(state), "provider"), "utf8"), /Replacement fixture executable/);
  assert.equal(existsSync(join(state, "trees", cliRunReference(identity, input.launchKey))), false);
});

for (const { startupTimeoutMs, deadline } of [{ startupTimeoutMs: 4000, deadline: "startup" }, { startupTimeoutMs: 30_000, deadline: "journal retry" }]) {
  test(`the ${deadline} deadline stops a worker whose acceptance remains blocked by the journal`, runnerOptions, async (t) => {
    const { state, identity, restarted, request, host, transport } =
      await runnerFixture(t, profiles[0], { dropFirst: false, startupTimeoutMs });
    const input = request("fixture:held-evidence");
    const handle = { launchKey: input.launchKey, reference: cliRunReference(identity, input.launchKey) };
    const wrapper = join(state, "held-bwrap");
    const pending = assert.rejects(restarted.start(input), { kind: "unclear" });
    const pid = await until(() => {
      if (!existsSync(wrapper + ".pid")) return;
      return Number(readFileSync(wrapper + ".pid", "utf8")) || undefined;
    });
    const started = processStart(pid);
    assert.ok(started);
    const lock = new DatabaseSync(join(state, "journal.db"));
    try {
      lock.exec("BEGIN IMMEDIATE");
      try {
        writeFileSync(wrapper + ".go", "");
        const marker = join(state, "trees", handle.reference, "scratch", "observed.json");
        await until(() => existsSync(marker) ? true : undefined);
        await until(() => processGone(pid, started) ? true : undefined, deadline === "startup" ? 6500 : 12_000);
      } finally {
        lock.exec("ROLLBACK");
      }
    } finally {
      lock.close();
    }
    await pending;
    const final = await until(async () => {
      const reply = await transport.exchange(host, { operation: "status", handle }, undefined) as { run?: { status: string; workerStopped?: boolean } };
      return reply.run?.status === "errored" ? reply : undefined;
    });
    assert.equal(final.run?.workerStopped, true);
    assert.equal(Object.hasOwn(final, "dispatch"), false);
  });
}
