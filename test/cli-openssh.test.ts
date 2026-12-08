import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { addCardToBatch, addSlot, getHost, getOpenRun, getRun, insertBatch, insertCard, insertHost, insertProject,
  listOutboxInState, openDatabase } from "../src/db/index.ts";
import { createConfiguredApp } from "../src/index.ts";
import { CliSshRuntime, createAgentReports, parseCliInventory, type RuntimeStart } from "../src/runtime/index.ts";
import { CLI_SSH_REPLY_LIMIT, CLI_SSH_REQUEST_LIMIT, createCliSshTransport } from "../src/runtime/openssh-transport.ts";
import { fixtureRunner, loopbackSsh, stageScript } from "./support/cli-ssh-trial.ts";
import { dispatch, session } from "./support/server-http.ts";

const projectName = "example/work";
const fixturePrompt = "Fixture prompt with 'quotes', $value and ;\nRésumé.";
const codex = { provider: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
const claude = { provider: "claude", model: "claude-opus-5-5", effort: "medium" } as const;
const exchangeError = { message: "The SSH runner exchange could not be confirmed." };

async function until<T>(check: () => T | undefined, message: string, timeoutMs = 5_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const result = check();
    if (result !== undefined) return result;
    assert.ok(performance.now() < deadline, message);
    await delay(20);
  }
}

for (const realSsh of [false, true]) {
  test(`CLI trial across ${realSsh ? "loopback OpenSSH" : "a fake SSH executable"}`, {
    skip: realSsh && process.env.APP_TEST_OPENSSH !== "1" && "set APP_TEST_OPENSSH=1 to exercise a disposable local sshd",
    timeout: 35_000,
  }, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ac-ssh-")));
    if (!realSsh) {
      const name = "APP_REPORT_SIGNING_KEY";
      const previous = process.env[name];
      const originalPath = process.env.PATH;
      process.env[name] = "synthetic-parent-env";
      process.env.PATH = root + ":" + (originalPath ?? "/usr/bin:/bin");
      t.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      });
    }
    let app: ReturnType<typeof createConfiguredApp> | undefined;
    let db: ReturnType<typeof openDatabase> | undefined;
    const cleanup: { runner?: () => Promise<void>; ssh?: () => Promise<void> } = {};
    const http = createServer((req, res) => app?.handler(req, res));
    t.after(async () => {
      try {
        await app?.close();
        db?.close();
      } finally {
        http.closeAllConnections();
        try {
          await Promise.all([cleanup.ssh?.(), cleanup.runner?.(), new Promise<void>((resolve) => http.close(() => resolve()))]);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    });
    await new Promise<void>((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    const origin = ["http:", "", `127.0.0.1:${address.port}`].join("/");
    const runner = await fixtureRunner(root, origin);
    cleanup.runner = runner.close;
    const entry = stageScript(root, "ssh-fixture.mjs", "entry.mjs");
    const knownHosts = join(root, "known hosts % file");
    const user = realSsh ? userInfo().username : "fixture";
    const local = realSsh ? await loopbackSsh(root, entry, user, knownHosts) : undefined;
    cleanup.ssh = local?.close;

    const port = local?.port ?? 2222;
    const hostName = "trial worker";
    const inventory = { hosts: [{
      name: hostName, host: "127.0.0.1", port, user, knownHosts, identity: runner.identity,
      profile: codex, projects: { [projectName]: runner.repo },
    }] };
    const [host] = parseCliInventory(inventory);
    const transport = () => createCliSshTransport(realSsh ? undefined : entry);
    if (!realSsh) {
      writeFileSync(join(root, "expected-ssh.json"), JSON.stringify([
        "-F", "none", "-T", "-p", "2222", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile="${root}/known hosts %% file"`, "-o", "GlobalKnownHostsFile=none",
        "-o", "VerifyHostKeyDNS=no", "-o", "UpdateHostKeys=no", "-o", "ClearAllForwardings=yes",
        "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "--", "fixture@127.0.0.1", "app-cli-runner",
      ]));
      const boundary = transport();
      const health = { operation: "health" } as const;
      for (const rawReply of [Buffer.alloc(CLI_SSH_REPLY_LIMIT + 1), Buffer.from([0xff]), Buffer.from("{}\n{}"),
        Buffer.from(JSON.stringify({ identity: "0".repeat(64), kind: "ready" }))]) {
        runner.replyWith(rawReply);
        await assert.rejects(boundary.exchange(host, health, undefined), exchangeError);
      }
      const spawns = join(root, "ssh-spawns");
      const spawnCount = readFileSync(spawns).byteLength;
      await assert.rejects(boundary.exchange(host, health, undefined, AbortSignal.abort()), exchangeError);
      await assert.rejects(boundary.exchange(host, health, { url: origin, token: "fixture" }), exchangeError);
      await assert.rejects(boundary.exchange({ ...host, identity: "x".repeat(CLI_SSH_REQUEST_LIMIT) }, health, undefined), exchangeError);
      for (const path of ["${ENV}", 'host"key', "host\\key"]) {
        await assert.rejects(boundary.exchange({ ...host, knownHosts: join(root, path) }, health, undefined), exchangeError);
      }
      assert.equal(readFileSync(spawns).byteLength, spawnCount, "invalid requests must not spawn SSH");
      assert.equal(runner.operations.length, 0);
      assert.deepEqual(await boundary.exchange(host, health, undefined), { identity: runner.identity, kind: "unclear" });
      assert.deepEqual(runner.operations, ["health"]);
      await boundary.close?.();
      await assert.rejects(boundary.exchange(host, health, undefined), exchangeError);
    } else {
      const boundary = transport();
      local!.wrongPin();
      await assert.rejects(boundary.exchange(host, { operation: "health" }, undefined), exchangeError);
      assert.equal(runner.operations.length, 0, "a mismatched host key must fail before dispatch");
      local!.restorePin();
      assert.deepEqual(await boundary.exchange(host, { operation: "health" }, undefined), { identity: runner.identity, kind: "unclear" });
      assert.deepEqual(runner.operations, ["health"]);
      await boundary.close?.();
    }

    let at = 1_800_000_000_000;
    const appPath = join(root, "app.db");
    db = openDatabase(appPath);
    const admin = session(db, "trial-admin", "admin", at);
    const project = insertProject(db, { name: "trial", repo: projectName }, at);
    const card = insertCard(db, {
      project_id: project, source_key: "1", title: "SSH trial", url: "https://github.com/example/work/issues/1",
    }, at, "fixture");
    const hostId = insertHost(db, { name: hostName }, at, null);
    addSlot(db, hostId, "worker", at, null);
    const batch = insertBatch(db, { project_id: project, name: "SSH trial", parallel_limit: 1 }, at);
    addCardToBatch(db, { batch_id: batch, card_id: card, position: 0 }, at);
    const material = randomBytes(32);
    const encoded = material.toString("base64");
    const env = { APP_REPORT_SIGNING_KEY: encoded };
    const startApp = () => createConfiguredApp(db!, {
      origins: [origin], now: () => at, cliSsh: { inventory, transport: transport() },
    }, env, async () => { throw new Error("External requests are disabled for this fixture."); });
    app = startApp();
    await app.start();
    assert.equal((await dispatch(app.handler, `/api/batches/${batch}/command`, {
      ...admin, method: "POST", body: { command: "start" }, headers: { host: new URL(origin).host, origin },
    })).statusCode, 202);
    const lost = await until(() => {
      const run = getOpenRun(db!, card);
      return run?.state === "unknown" ? run : undefined;
    }, "lost start should stay unresolved");
    assert.equal(getHost(db, hostId)?.runtime_identity_fingerprint, runner.identity);
    assert.equal(runner.runs.size, 1);
    const [reference] = runner.runs.keys();
    const { launch_key } = lost;
    const handle = { reference, launchKey: launch_key };
    const report = { version: 1, report_id: randomUUID(), run_id: lost.id, card_id: card, launch_key,
      role: "work", status: "blocked", result: { reason: "Disposable fixture." } };
    assert.equal(await runner.submit(handle, report), 410, "lost dispatch evidence must leave the relay unopened");
    const { transcript } = runner.runs.get(reference)!;
    const work = await transcript;
    assert.equal(work.effective.model, codex.model);
    assert.deepEqual(work.effective, { ...codex, speed: "standard", permissionMode: "workspace-write" });
    assert.ok(work.args.includes("--ask-for-approval") && work.args.includes("never"));
    assert.ok(work.args.includes("sandbox_workspace_write.network_access=false"));
    assert.equal(work.args.at(-1), "-");
    assert.match(work.stdin, /agent-report < "\$REPORT_FILE"/);
    assert.ok(existsSync(join(work.cwd, ".git")));

    await app.close();
    const retry = listOutboxInState(db, "unknown").find((row) => row.kind === "launch")!;
    at = Math.max(at, retry.next_attempt_at ?? at);
    db.close();
    db = openDatabase(appPath);
    runner.allowReconciliation();
    app = startApp();
    await app.start();
    const recovered = await until(() => {
      const run = getOpenRun(db!, card);
      return run?.state === "running" ? run : undefined;
    }, "the restarted app should recover the original worker");
    assert.equal(recovered.id, lost.id);
    assert.equal(recovered.external_ref, reference);
    assert.equal(runner.operations.filter((operation) => operation === "start").length, 1);
    assert.equal(runner.runs.size, 1);

    const reports = createAgentReports(db, material, () => at);
    const bearer = reports.bridgeCredential(lost.id);
    assert.equal(JSON.stringify(work).includes(bearer), false);
    assert.equal(readFileSync(runner.journalPath).includes(bearer), false);
    assert.equal(await runner.submit(handle, { ...report, card_id: card + 1 }), 403);
    assert.equal(await runner.submit(handle, { ...report, result: { reason: "x".repeat(24 * 1024) } }), 413);
    assert.equal(await runner.submit(handle, report), 204);
    assert.deepEqual(reports.result(lost.launch_key), report);
    assert.equal(getRun(db, lost.id)?.report_id, report.report_id);

    const direct = transport();
    const role = (launchKey: string) => launchKey.includes(":review:") ? "review" as const : "work" as const;
    function adapter(profile: typeof claude | typeof codex) {
      return new CliSshRuntime({ ...host, profile }, direct, reports.result, {
        identity: () => runner.identity, role, reporting: () => undefined,
      });
    }
    // Start distinct turns so a crossed cancellation would be observable.
    const codexRuntime = adapter(codex);
    const claudeRuntime = adapter(claude);
    function request(launchKey: string): RuntimeStart {
      return { launchKey, project: "Example/WORK", prompt: fixturePrompt, worktree: { base: "main" } };
    }
    const delayed = request("fixture:delayed");
    assert.deepEqual(await codexRuntime.list(delayed.launchKey), []);
    await assert.rejects(codexRuntime.start(delayed), { name: "RuntimeError", kind: "refused", retainedStartRefusal: true });
    assert.equal(runner.runs.size, 1, "a retained lookup refusal must prevent a late start");
    const review = await claudeRuntime.start(request("fixture:review:1"));
    const claudeWork = await claudeRuntime.start(request("fixture:work:1"));
    const codexReview = await codexRuntime.start(request("fixture:review:2"));
    for (const [candidate, profile, permissionMode] of [
      [review, claude, "plan"], [claudeWork, claude, "acceptEdits"], [codexReview, codex, "read-only"],
    ] as const) {
      const observed = await runner.runs.get(candidate.reference)!.transcript;
      assert.deepEqual(observed.effective, { ...profile, speed: "standard", permissionMode });
      assert.equal(observed.stdin, fixturePrompt);
      assert.equal(observed.args.includes(fixturePrompt), false);
      if (profile.provider === "claude") {
        assert.ok(observed.args.includes("--print") && observed.args.includes("stream-json"));
        assert.ok(observed.args.includes("--permission-prompts") && observed.args.includes("none"));
      }
    }
    assert.deepEqual(await codexRuntime.start(request(lost.launch_key)), handle);
    assert.equal(runner.runs.size, 4);
    assert.deepEqual(await codexRuntime.cancel(handle), { workerProcess: "stopped", backgroundProcesses: "unchecked" });
    assert.equal(runner.runs.get(reference)?.saved.workerStopped, true);
    assert.equal(existsSync(runner.relayPath(reference)), false);
    assert.equal((await claudeRuntime.status(review)).status, "running");
    assert.equal((await codexRuntime.status(handle)).status, "gone");
    assert.equal(readFileSync(runner.journalPath).includes(bearer), false);
    await direct.close?.();
  });
}

const edgeHost = parseCliInventory({ hosts: [{
  name: "process fixture", host: "127.0.0.1", user: "fixture", identity: "a".repeat(64),
  knownHosts: "/tmp/fixture-host-key", profile: codex, projects: { [projectName]: "/tmp/fixture-repo" },
}] })[0];
const health = { operation: "health" } as const;

for (const mode of ["missing", "incompatible"] as const) {
  test(`configured SSH startup rejects a ${mode} deadline wrapper`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "ac-ssh-edge-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const deadlineWrapper = join(root, "timeout-fixture");
    if (mode === "incompatible") {
      writeFileSync(deadlineWrapper, '#!/bin/sh\n[ "$1" != "--foreground" ]\n', { mode: 0o700 });
    }
    const fakeSsh = join(root, "ssh-fixture");
    writeFileSync(fakeSsh, '#!/bin/sh\n: > "$0.ran"\n', { mode: 0o700 });

    const inventory = join(root, "inventory.json");
    const module = join(root, "transport.mjs");
    const appDb = join(root, "app.db");
    const builtin = new URL("../src/runtime/openssh-transport.ts", import.meta.url);
    writeFileSync(inventory, JSON.stringify({ hosts: [edgeHost] }));
    writeFileSync(module, `import { createCliSshTransport as create } from ${JSON.stringify(builtin.href)};
      export function createCliSshTransport() {
        return create(${JSON.stringify(fakeSsh)}, ${JSON.stringify(deadlineWrapper)});
      }`);
    const startupError = `The deadline wrapper ${deadlineWrapper} is missing or not coreutils-compatible. A compatible wrapper is required on this host.`;
    assert.throws(() => createCliSshTransport(fakeSsh, deadlineWrapper), {
      name: "CliSshConfigurationError", message: startupError,
    });

    const start = spawnSync(process.execPath, [fileURLToPath(new URL("../src/index.ts", import.meta.url))], {
      env: { APP_CLI_SSH_INVENTORY: inventory, APP_CLI_SSH_TRANSPORT_MODULE: module, APP_DB_FILE: appDb, NODE_NO_WARNINGS: "1" },
      encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL",
    });
    assert.equal(start.status, 1, start.stderr);
    assert.equal(start.stderr.trim(), startupError);
    assert.equal(existsSync(appDb), false);
    assert.equal(existsSync(fakeSsh + ".ran"), false);
  });
}

test("OpenSSH transport rejects stderr overflow and a broken stdin pipe", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ac-ssh-edge-"));
  const flood = createCliSshTransport(stageScript(root, "stderr-flood.mjs", "process-edge.mjs"));
  const broken = createCliSshTransport(stageScript(root, "stdin-closed.mjs", "process-edge.mjs"));
  t.after(async () => {
    await Promise.all([flood.close?.(), broken.close?.()]);
    rmSync(root, { recursive: true, force: true });
  });
  await assert.rejects(flood.exchange(edgeHost, health, undefined), exchangeError);
  const handle = { launchKey: "fixture", reference: edgeHost.identity };
  await assert.rejects(broken.exchange(edgeHost, { operation: "enable-relay", handle, dedupeKey: "fixture" },
    { url: "fixture", token: "x".repeat(512 * 1024) }), exchangeError);
});

type ProcessIds = { ssh: number; watchdog: number };

function waitForStalledSsh(root: string, mode: string) {
  const marker = join(root, mode + ".json");
  return until(() => existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) as ProcessIds : undefined,
    "the stalled SSH child should start");
}

function gone(pid: number): true | undefined {
  try {
    process.kill(pid, 0);
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
    return true;
  }
}

for (const mode of ["abort", "close"] as const) {
  test(`OpenSSH transport waits for a stalled child to exit on ${mode}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ac-ssh-edge-"));
    const transport = createCliSshTransport(stageScript(root, mode + ".mjs", "process-edge.mjs"));
    t.after(async () => {
      await transport.close?.();
      rmSync(root, { recursive: true, force: true });
    });
    const signal = new AbortController();
    const rejected = assert.rejects(transport.exchange(edgeHost, health, undefined, signal.signal), exchangeError);
    const { ssh, watchdog } = await waitForStalledSsh(root, mode);
    assert.equal(gone(ssh), undefined);
    if (mode === "abort") {
      signal.abort();
      await rejected;
    } else {
      await transport.close?.();
    }
    assert.equal(gone(ssh), true);
    assert.equal(gone(watchdog), true);
    await rejected;
  });
}

test("the independent deadline reaps a stalled SSH child after the app dies", { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ac-ssh-edge-"));
  const entry = stageScript(root, "parent-death.mjs", "process-edge.mjs");
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `
    const [module, executable, host] = process.argv.slice(1);
    const { createCliSshTransport } = await import(module);
    await createCliSshTransport(executable).exchange(JSON.parse(host), { operation: "health" }, undefined);
  `, new URL("../src/runtime/openssh-transport.ts", import.meta.url).href, entry, JSON.stringify(edgeHost)], { stdio: "ignore" });
  const exited = once(parent, "close");
  t.after(async () => {
    parent.kill("SIGKILL");
    await exited;
    rmSync(root, { recursive: true, force: true });
  });
  const { ssh } = await waitForStalledSsh(root, "parent-death");
  assert.equal(gone(ssh), undefined);
  assert.equal(parent.kill("SIGKILL"), true);
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  await until(() => gone(ssh), "the watchdog must reap SSH even with the app gone", 8_000);
});
