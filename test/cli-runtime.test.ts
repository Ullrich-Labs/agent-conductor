import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createConfiguredApp, loadRuntimeConfiguration } from "../src/index.ts";
import { addCardToBatch, addSlot, getHost, getOpenRun, getOutboxByKey, getRun, insertBatch, insertCard, insertHost, insertProject,
  listCardRuns, listOpenNeedsOwner, listOutboxInState, openDatabase } from "../src/db/index.ts";
import {
  CliSshRuntime, createAgentReports, FakeT3CodeTransport, parseCliInventory, REPORT_PATH, RuntimeError,
  type CliHost, type CliSshReply, type CliSshRequest, type CliSshRun, type CliSshTransport, type RuntimeHandle, type RuntimeStart,
} from "../src/runtime/index.ts";
import type { SettingsSnapshot } from "../src/settings/contract.ts";
import { dispatch, ORIGIN, session } from "./support/server-http.ts";

const projectName = "example/work";
const inventory = { hosts: [
  { name: "worker", host: "worker.example.invalid", user: "worker", identity: "a".repeat(64),
    knownHosts: "/data/ssh/known_hosts", projects: { [projectName]: "/data/example checkout" },
    profile: { provider: "codex", model: "test-sol", effort: "high" } },
  { name: "reviewer", host: "reviewer.example.invalid", user: "reviewer", identity: "b".repeat(64),
    knownHosts: "/data/ssh/known_hosts", projects: { [projectName]: "/data/review checkout" },
    profile: { provider: "claude", model: "test-opus", effort: "medium" } },
] };
const [worker, reviewer] = parseCliInventory(inventory) as readonly [CliHost, CliHost];
const initial: RuntimeStart = { launchKey: "test:card-1:work:1", project: projectName, prompt: "Do work.", worktree: { base: "main" } };
const relayBearer = randomBytes(32).toString("base64url");
const reporter = { url: ORIGIN + REPORT_PATH, token: relayBearer };
const refusal = (kind: RuntimeError["kind"]) => ({ name: "RuntimeError", kind });

type WithCommand = Extract<CliSshRequest, { command: unknown }>;
type RunReply = Extract<CliSshReply, { kind: "run" }>;
type Evidence = NonNullable<RunReply["dispatch"]>;

interface JournalEntry {
  run: CliSshRun;
  project: string;
  session: string;
  original: Evidence;
  latest: Evidence;
  sends: Map<string, Evidence>;
}

/** Simulates the pinned SSH runner's journal and relay. Replacing the adapter leaves this state intact. */
class FakeSsh implements CliSshTransport {
  readonly journal = new Map<string, JournalEntry>();
  readonly tombstones = new Set<string>();
  readonly pending = new Set<string>();
  readonly requests: CliSshRequest[] = [];
  readonly invocations: { request: WithCommand; args: string[] }[] = [];
  readonly relays = new Map<string, RuntimeStart["reporting"]>();
  drop?: CliSshRequest["operation"];
  interruptedBeforeSpawn = false;
  dropBeforeStart = false;
  dropAfterStartLookup = false;
  reconciliationUnavailable = false;
  healthTimeout = false;
  proveStop = true;
  verifiedProfile = true;
  dispatchOverride?: Partial<Evidence["effective"]>;
  lookupDispatchKey?: string;
  refuseFollowUp?: "enable-relay" | "cancel";
  overrideReply?: unknown;
  closed = false;
  #version = 0;

  observe(handle: RuntimeHandle, status: CliSshRun["status"], workerStopped?: boolean) {
    const entry = this.journal.get(handle.reference)!;
    entry.run = { ...handle, status, revision: (++this.#version).toString(16).padStart(64, "0"), workerStopped };
    if (workerStopped) this.relays.delete(handle.reference);
  }

  #invoke(request: WithCommand, session: string, reporting: RuntimeStart["reporting"]) {
    assert.equal(reporting, undefined);
    this.invocations.push({ request, args: request.command.args.map((arg) => arg ?? session) });
  }

  runtime(host = worker, readReport: ConstructorParameters<typeof CliSshRuntime>[2] = () => undefined,
    recoverReporting: RuntimeStart["reporting"] = undefined) {
    return new CliSshRuntime(host, this, readReport, {
      identity: () => host.identity,
      role: (key) => key.includes(":review:") ? "review" : key.includes(":fix:") ? "fix" : "work",
      reporting: () => recoverReporting,
    });
  }

  async exchange(host: CliHost, request: CliSshRequest, reporting: RuntimeStart["reporting"], signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.requests.push(request);
    if (this.healthTimeout && request.operation === "health") throw new DOMException("transport timed out", "TimeoutError");
    if (this.dropBeforeStart && request.operation === "start") {
      this.dropBeforeStart = false;
      if (this.dropAfterStartLookup) this.drop = "lookup";
      throw new Error("connection lost before dispatch");
    }
    const reply = this.overrideReply ?? this.#perform(host, request, reporting);
    if (this.drop === request.operation) {
      this.drop = request.operation === "start" && this.dropAfterStartLookup ? "lookup" : undefined;
      throw new Error("raw SSH error " + reporting?.token);
    }
    return reply;
  }

  #perform(host: CliHost, request: CliSshRequest, reporting: RuntimeStart["reporting"]): CliSshReply {
    const { identity } = host;
    if (request.operation === "health") {
      return this.verifiedProfile
        ? { identity, kind: "ready", effective: { ...host.profile, speed: "standard" }, cancelConfirmation: this.proveStop }
        : { identity, kind: "unclear" };
    }
    const { handle, operation } = request;
    const { reference } = handle;
    if (this.reconciliationUnavailable && (operation === "lookup" || operation === "recover")) return { identity, kind: "unclear" };
    const refused = { identity, reference, kind: "refused" as const };
    if (operation === "enable-relay" && this.refuseFollowUp === operation) {
      return { ...refused, dedupeKey: request.dedupeKey };
    }
    if (operation === "cancel" && this.refuseFollowUp === operation) return refused;
    const entry = this.journal.get(reference);
    // Each journal operation below is synchronous, so start, recover and lookup serialize for the key.
    if (operation === "start" || operation === "recover") {
      if (entry) return { identity, kind: "run", run: entry.run, dispatch: entry.original };
      if (this.tombstones.has(reference)) return { ...refused, retained: true };
      if (operation === "recover" && !this.pending.has(reference)) return { identity, reference, kind: "not-pending" };
      if (this.interruptedBeforeSpawn) {
        this.interruptedBeforeSpawn = false;
        this.pending.add(reference);
        return { identity, kind: "unclear" };
      }
      if (!this.verifiedProfile) return { identity, reference, kind: "permanent" };
      let session: string = randomUUID();
      if ("resume" in request) {
        const parent = this.journal.get(request.resume.reference);
        if (!parent || parent.project !== request.project || parent.run.status !== "idle" || parent.run.workerStopped !== true) {
          return { identity, reference, kind: "resume-unavailable" };
        }
        session = parent.session;
        if (this.#sessionBusy(session)) return refused;
      }
      const dispatch = { dedupeKey: handle.launchKey, effective: { ...request.command.expected, ...this.dispatchOverride } };
      const added: JournalEntry = { run: { ...handle, status: "queued", revision: "0".repeat(64) }, session,
        project: request.project, original: dispatch, latest: dispatch, sends: new Map() };
      this.pending.delete(reference);
      this.journal.set(reference, added);
      this.#invoke(request, session, reporting);
      return { identity, kind: "run", run: added.run, dispatch };
    }
    if (!entry) {
      if (operation !== "lookup" || this.pending.has(reference)) return { identity, kind: "unclear" };
      if (this.tombstones.has(reference)) return { ...refused, retained: true };
      this.tombstones.add(reference);
      return { identity, kind: "absent", reference };
    }
    if (operation === "enable-relay") {
      assert.ok(reporting);
      const { dedupeKey } = request;
      if (entry.run.status === "queued" || entry.run.status === "running") {
        if (entry.latest.dedupeKey !== dedupeKey) return { identity, kind: "relay-closed", reference, dedupeKey };
        this.relays.set(reference, reporting);
        return { identity, kind: "relay-open", reference, dedupeKey };
      }
      return { identity, kind: "relay-closed", reference, dedupeKey };
    }
    if (operation === "send" || operation === "was-sent") {
      const { dedupeKey } = request;
      const sent = entry.sends.get(dedupeKey);
      if (sent) return { identity, kind: "sent", reference, dedupeKey, dispatch: sent };
      if (operation === "was-sent") return { identity, kind: "absent", reference, dedupeKey };
      if (entry.run.status !== "idle" || this.#sessionBusy(entry.session)) return { ...refused, dedupeKey };
      const dispatch = { dedupeKey, effective: { ...request.command.expected, ...this.dispatchOverride } };
      entry.sends.set(dedupeKey, dispatch);
      entry.latest = dispatch;
      this.#invoke(request, entry.session, reporting);
      this.observe(handle, "running");
      return { identity, kind: "sent", reference, dedupeKey, dispatch };
    }
    if (operation === "cancel" && this.proveStop && entry.run.status !== "gone") {
      this.observe(handle, "gone", true);
      this.relays.delete(reference);
    }
    const dispatch = operation === "lookup"
      ? { ...entry.original, dedupeKey: this.lookupDispatchKey ?? entry.original.dedupeKey }
      : entry.latest;
    return { identity, kind: "run", run: entry.run, dispatch };
  }

  #sessionBusy(session: string) {
    return [...this.journal.values()].some(({ run, session: saved }) =>
      saved === session && (run.status === "queued" || run.status === "running"));
  }

  close() { this.closed = true; }
}

test("CLI inventory validates destinations, checkout mappings, profiles and journal pins", () => {
  assert.equal(worker.port, 22);
  for (const change of [
    { host: "-oProxyCommand=value" }, { user: "user@relay" }, { port: 0 }, { identity: "fallback" }, { knownHosts: "relative" },
    { projects: { [projectName]: "../relative" } }, { privateMaterial: "unsupported" },
    { profile: { provider: "codex", model: "-option", effort: "high" } },
    { profile: { provider: "claude", model: "test-opus", effort: "default" } },
    { profile: { ...reviewer.profile, speed: "fast" } },
  ]) {
    assert.throws(() => parseCliInventory({ hosts: [{ ...worker, ...change }] }), { message: "Invalid CLI runtime inventory." });
  }
  assert.throws(() => parseCliInventory({ hosts: [worker, { ...reviewer, identity: worker.identity }] }));
  assert.throws(() => parseCliInventory({ hosts: [worker, { ...reviewer, name: worker.name }] }));
  assert.throws(() => parseCliInventory({ hosts: [worker, { ...reviewer, host: worker.host, user: worker.user }] }));
  assert.throws(() => parseCliInventory({ hosts: [{ ...worker, projects: { ...worker.projects, "EXAMPLE/WORK": "/data/duplicate" } }] }));
});

for (const host of [worker, reviewer]) {
  test(`${host.profile.provider} launch is keyed, uses stdin, and recovers after losing the reply`, async () => {
    const ssh = new FakeSsh();
    const runtime = ssh.runtime(host);
    const launchKey = host === worker ? initial.launchKey : "test:card-1:review:1";
    const request = { ...initial, launchKey, project: "Example/WORK", prompt: "Literal text: ' ; $value\nnext line", reporting: reporter };
    ssh.drop = "start";
    await assert.rejects(runtime.start(request), refusal("unclear"));
    assert.equal(ssh.relays.size, 0, "the reply was lost before evidence could authorize the relay");
    const restarted = ssh.runtime(host, undefined, reporter);
    const [{ handle, observation }] = await restarted.list(request.launchKey);
    assert.equal(observation.status, "queued");
    assert.deepEqual(await restarted.status(handle), observation);
    assert.deepEqual(await Promise.all([restarted.start(request), restarted.start(request)]), [handle, handle]);
    assert.equal(ssh.invocations.length, 1);
    const [{ request: sent, args }] = ssh.invocations;
    assert.equal(sent.command.executable, host.profile.provider);
    assert.deepEqual(args, host === worker
      ? ["--ask-for-approval", "never", "exec", "--json", "--model", "test-sol", "--sandbox", "workspace-write",
        "-c", 'model_reasoning_effort="high"', "-c", 'service_tier="default"', "-c", "sandbox_workspace_write.network_access=false", "-"]
      : ["--print", "--output-format", "stream-json", "--verbose", "--model", "test-opus", "--effort", "medium",
        "--permission-mode", "plan", "--permission-prompts", "none"]);
    assert.deepEqual(sent.command.env, host === worker ? undefined : { CLAUDE_CODE_DISABLE_FAST_MODE: "1" });
    assert.ok(sent.command.stdin.startsWith(request.prompt));
    assert.ok(sent.command.stdin.includes('agent-report < "$REPORT_FILE"'));
    assert.ok(!JSON.stringify(sent).includes(reporter.token));
    assert.deepEqual(ssh.relays.get(handle.reference), reporter);
    ssh.relays.clear();
    await restarted.status(handle);
    assert.deepEqual(ssh.relays.get(handle.reference), reporter);
    assert.equal(await restarted.result(handle), undefined);
  });
}

test("CLI reconciliation distinguishes authoritative absence and an unsent reservation from unknown acceptance", async () => {
  const ssh = new FakeSsh();
  const runtime = ssh.runtime();
  assert.equal(await runtime.recoverPendingStart(initial), undefined);
  const absent = { ...initial, launchKey: "test:card-2:work:1" };
  assert.deepEqual(await runtime.list(absent.launchKey), []);
  await assert.rejects(runtime.start(absent), { ...refusal("refused"), retainedStartRefusal: true });
  await assert.rejects(runtime.recoverPendingStart(absent), { ...refusal("refused"), retainedStartRefusal: true });
  await assert.rejects(runtime.list(absent.launchKey), { ...refusal("refused"), retainedStartRefusal: true });
  ssh.interruptedBeforeSpawn = true;
  await assert.rejects(runtime.start(initial), refusal("unclear"));
  await assert.rejects(runtime.list(initial.launchKey), refusal("unclear"));
  const restarted = ssh.runtime();
  const handle = await restarted.recoverPendingStart(initial);
  assert.ok(handle);
  assert.deepEqual(await restarted.start(initial), handle);
  assert.equal(ssh.invocations.length, 1);
});

test("CLI reminders reuse a session once per key and fixes get distinct cancellable handles", async () => {
  const ssh = new FakeSsh();
  const runtime = ssh.runtime();
  const parent = await runtime.start(initial);
  ssh.observe(parent, "idle", true);
  const firstIdle = await runtime.status(parent);
  assert.equal(await runtime.wasSent(parent, "reminder"), false);
  ssh.drop = "send";
  await assert.rejects(runtime.send(parent, "Report.", "reminder", undefined, reporter), refusal("unclear"));
  const restarted = ssh.runtime(worker, undefined, reporter);
  assert.equal(await restarted.wasSent(parent, "reminder"), true);
  await restarted.send(parent, "Report.", "reminder", undefined, reporter);
  assert.equal(ssh.invocations.length, 2);
  assert.equal((await restarted.status(parent)).status, "running");
  ssh.observe(parent, "idle", true);
  assert.notEqual((await restarted.status(parent)).id, firstIdle.id);
  const fix = await restarted.start({ ...initial, launchKey: "test:card-1:fix:1", worktree: undefined, resume: parent });
  assert.notEqual(parent.reference, fix.reference);
  await assert.rejects(restarted.start({ ...initial, launchKey: "test:card-1:fix:2", worktree: undefined, resume: parent }), refusal("refused"));
  const args = ssh.invocations.slice(1).map((entry) => entry.args);
  const parentSession = ssh.journal.get(parent.reference)!.session;
  assert.deepEqual(args.map((arg) => arg.slice(-3)), [["resume", parentSession, "-"], ["resume", parentSession, "-"]]);
  ssh.proveStop = false;
  assert.deepEqual(await runtime.health(), { available: true, cancelConfirmation: "unchecked", identityState: "paired" });
  assert.equal((await restarted.cancel(fix)).workerProcess, "unchecked");
  assert.equal((await restarted.status(fix)).status, "queued");
  ssh.proveStop = true;
  ssh.drop = "cancel";
  await assert.rejects(restarted.cancel(fix), refusal("unclear"));
  assert.deepEqual(await restarted.cancel(fix), { workerProcess: "stopped", backgroundProcesses: "unchecked" });
  assert.equal((await restarted.list(fix.launchKey))[0].observation.goneConfirmed, true);
  assert.equal((await restarted.status(parent)).status, "idle");
});

test("CLI rejects unsupported targets and keeps corrupt or unproved runner evidence unclear", async () => {
  const ssh = new FakeSsh();
  const runtime = ssh.runtime();
  const handle = await runtime.start(initial);
  assert.equal((await runtime.health()).available, true);
  ssh.overrideReply = { identity: worker.identity, kind: "ready",
    effective: { ...worker.profile, effort: "medium", speed: "standard" } };
  assert.equal((await runtime.health()).available, false);
  ssh.overrideReply = { identity: reviewer.identity, kind: "absent", reference: handle.reference };
  await assert.rejects(runtime.list(handle.launchKey), refusal("unclear"));
  ssh.overrideReply = { identity: worker.identity, kind: "run",
    run: { ...handle, reference: reviewer.identity, status: "gone", revision: worker.identity, workerStopped: true } };
  await assert.rejects(runtime.cancel(handle), refusal("unclear"));
  ssh.overrideReply = undefined;
  ssh.observe(handle, "gone");
  await assert.rejects(runtime.status(handle), refusal("unclear"));
  assert.equal((await runtime.cancel(handle)).workerProcess, "unchecked");
  await assert.rejects(runtime.start({ ...initial, project: "unknown/project" }), refusal("permanent"));
  await assert.rejects(runtime.start({ ...initial, model: { provider: "codex", name: "substitute" } }), refusal("permanent"));
  await assert.rejects(runtime.start({ ...initial, prompt: reporter.token, reporting: reporter }), refusal("refused"));
  const other = ssh.runtime(reviewer);
  await assert.rejects(other.start({ ...initial, launchKey: "fix", resume: handle, worktree: undefined }),
    { ...refusal("permanent"), reason: "resume-unavailable" });
  await assert.rejects(runtime.start({ ...initial, launchKey: "test:card-1:fix:2", resume: handle, worktree: undefined }),
    { ...refusal("permanent"), reason: "resume-unavailable" });
  assert.equal(ssh.invocations.length, 1);
});

test("attachment and dispatch refusals from concurrent CLI exchanges cannot cross run identities", async () => {
  const requests: { request: Extract<CliSshRequest, { handle: RuntimeHandle }>; reply(value: CliSshReply): void }[] = [];
  const transport: CliSshTransport = {
    async exchange(_host, request) {
      assert.ok("handle" in request);
      return new Promise((reply) => requests.push({ request, reply }));
    },
  };
  const runtime = new CliSshRuntime(worker, transport, () => undefined,
    { identity: () => worker.identity, role: () => "work", reporting: () => undefined });
  const starts = [initial, { ...initial, launchKey: "test:card-2:work:1" }];
  let handles: [RuntimeHandle, RuntimeHandle] | undefined;
  for (const kind of ["refused", "absent", "not-pending", "permanent"] as const) {
    const operations = starts.map((start) => {
      if (kind === "refused") return runtime.start(start);
      if (kind === "not-pending") return runtime.recoverPendingStart(start);
      return runtime.list(start.launchKey);
    });
    const [first, second] = requests.splice(0);
    handles = [first.request.handle, second.request.handle];
    const rejection = Promise.all(operations.map((operation) => assert.rejects(operation, { ...refusal("unclear"), retainedStartRefusal: undefined })));
    first.reply({ identity: worker.identity, kind, reference: second.request.handle.reference, retained: true } as CliSshReply);
    second.reply({ identity: worker.identity, kind, reference: first.request.handle.reference, retained: true } as CliSshReply);
    await rejection;
  }
  assert.ok(handles);
  const [first, second] = handles;
  const dedupeKey = "test-reminder";
  const sent = assert.rejects(runtime.send(first, "Report.", dedupeKey), refusal("unclear"));
  requests.shift()!.reply({ identity: worker.identity, kind: "sent", reference: second.reference, dedupeKey,
    dispatch: { dedupeKey, effective: { ...worker.profile, speed: "standard", permissionMode: "workspace-write" } } });
  await sent;
  const absent = assert.rejects(runtime.wasSent(first, dedupeKey), refusal("unclear"));
  requests.shift()!.reply({ identity: worker.identity, kind: "absent", reference: second.reference, dedupeKey });
  await absent;
});

test("CLI executable startup loads and validates the private inventory and refuses mixed runtime settings", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cli-ssh-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "inventory.json");
  const module = join(dir, "transport.mjs");
  writeFileSync(module, "export const createCliSshTransport = () => ({ exchange: async () => ({ kind: 'unclear' }) });");
  writeFileSync(file, JSON.stringify(inventory));
  const env = { APP_CLI_SSH_INVENTORY: file, APP_CLI_SSH_TRANSPORT_MODULE: module };
  const config = await loadRuntimeConfiguration(env);
  assert.deepEqual(config.cliSsh?.inventory, inventory);
  assert.equal(typeof config.cliSsh?.transport.exchange, "function");
  await assert.rejects(loadRuntimeConfiguration({ ...env, APP_T3CODE_TRANSPORT_MODULE: "unread.mjs" }),
    { message: "The CLI trial requires a separate app from T3 Code." });
  await assert.rejects(loadRuntimeConfiguration({ APP_CLI_SSH_INVENTORY: file }),
    { message: "The CLI trial requires a private inventory and an SSH transport module." });
  writeFileSync(file, "invalid JSON");
  await assert.rejects(loadRuntimeConfiguration(env), { message: "The CLI runtime inventory could not be read." });
  writeFileSync(file, JSON.stringify({ hosts: [] }));
  await assert.rejects(loadRuntimeConfiguration(env), { message: "Invalid CLI runtime inventory." });
});

test("lookup and a concurrent start serialize, retaining an absence only when lookup wins", async () => {
  const ssh = new FakeSsh();
  const runtime = ssh.runtime();
  const lookup = runtime.list(initial.launchKey);
  const start = assert.rejects(runtime.start(initial), refusal("refused"));
  assert.deepEqual(await lookup, []);
  await start;
  const other = { ...initial, launchKey: "test:card-3:work:1" };
  const [handle, matches] = await Promise.all([runtime.start(other), runtime.list(other.launchKey)]);
  assert.deepEqual(matches[0].handle, handle);
  assert.equal(ssh.invocations.length, 1);
});

test("a healthy probe cannot authorize a launch with changed effective settings", async () => {
  for (const changed of [{ model: "wrong-model" }, { effort: "low" }, { permissionMode: "read-only" }, { speed: "fast" }] as const) {
    const ssh = new FakeSsh();
    const runtime = ssh.runtime(worker, undefined, reporter);
    assert.equal((await runtime.health()).available, true);
    ssh.dispatchOverride = changed;
    await assert.rejects(runtime.start({ ...initial, reporting: reporter }), refusal("unclear"));
    assert.equal(ssh.invocations.length, 1);
    assert.equal(ssh.relays.size, 0);
    assert.equal(ssh.requests.some(({ operation }) => operation === "enable-relay"), false);
    assert.equal((await runtime.list(initial.launchKey))[0].observation.status, "errored");
  }
});

test("refusal to cancel an acknowledged CLI launch leaves its acceptance unclear", async () => {
  const ssh = new FakeSsh();
  ssh.dispatchOverride = { effort: "low" };
  ssh.refuseFollowUp = "cancel";
  const runtime = ssh.runtime(worker, undefined, reporter);
  await assert.rejects(runtime.start({ ...initial, reporting: reporter }), refusal("unclear"));
  assert.equal(ssh.invocations.length, 1);
  assert.equal(ssh.requests.some(({ operation }) => operation === "cancel"), true);
  assert.equal(ssh.requests.some(({ operation }) => operation === "enable-relay"), false);
});

test("a lost CLI start reply can only be recovered with evidence for the original dispatch", async () => {
  const ssh = new FakeSsh();
  ssh.drop = "start";
  const runtime = ssh.runtime(worker, undefined, reporter);
  await assert.rejects(runtime.start({ ...initial, reporting: reporter }), refusal("unclear"));
  const [{ run: handle }] = [...ssh.journal.values()];
  ssh.lookupDispatchKey = "nudge:unrelated";
  await assert.rejects(runtime.list(initial.launchKey), refusal("unclear"));
  await assert.rejects(runtime.status(handle, undefined, "recovery"), refusal("unclear"));
  ssh.overrideReply = { identity: worker.identity, kind: "run", run: handle };
  await assert.rejects(runtime.list(initial.launchKey), refusal("unclear"));
  assert.equal(ssh.requests.some(({ operation }) => operation === "enable-relay"), false);
  ssh.overrideReply = undefined;
  ssh.lookupDispatchKey = undefined;
  assert.deepEqual((await runtime.list(initial.launchKey))[0].handle,
    { launchKey: handle.launchKey, reference: handle.reference });
  assert.equal(ssh.invocations.length, 1);
  assert.deepEqual(ssh.relays.get(handle.reference), reporter);
});

test("CLI rejects invalid Git refs and oversized prompts before dispatch", async () => {
  const ssh = new FakeSsh();
  const runtime = ssh.runtime();
  for (const bad of ["-main", "fix\nme", "two..dots", "with space", "main~1", "refs//main", "refs/.hidden", "base.lock"]) {
    await assert.rejects(runtime.start({ ...initial, worktree: { base: bad } }), refusal("permanent"));
    await assert.rejects(runtime.start({ ...initial, worktree: { base: "main", branch: bad } }), refusal("permanent"));
  }
  await assert.rejects(runtime.start({ ...initial, worktree: { base: "HEAD", branch: "HEAD" } }), refusal("permanent"));
  await assert.rejects(runtime.start({ ...initial, prompt: "é".repeat(65_537) }), refusal("refused"));
  assert.equal(ssh.requests.length, 0);
  const handle = await runtime.start({ ...initial, launchKey: "test:card-3:review:1",
    worktree: { base: "refs/heads/review-base", branch: "fix/nested-ref" } });
  assert.equal(ssh.invocations[0].request.command.expected.permissionMode, "read-only");
  assert.equal((await runtime.status(handle)).status, "queued");
});

async function settle() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function trialFixture(t: TestContext) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  let at = 1_800_000_000_000;
  const admin = session(db, "trial-admin", "admin", at);
  const project = insertProject(db, { name: "work", repo: projectName }, at);
  const source_key = "1";
  const card = insertCard(db, { project_id: project, source_key, title: "Trial",
    url: ["https:", "", "github.com", projectName, "issues/1"].join("/") }, at, "fixture");
  const hostId = insertHost(db, { name: worker.name }, at, null);
  addSlot(db, hostId, "worker", at, null);
  const batch = insertBatch(db, { project_id: project, name: "Trial", parallel_limit: 1 }, at);
  addCardToBatch(db, { batch_id: batch, card_id: card, position: 0 }, at);
  const ssh = new FakeSsh();
  const cliSsh = { inventory, transport: ssh };
  const options = { origins: [ORIGIN], now: () => at, cliSsh };
  const material = randomBytes(32);
  const encoded = material.toString("base64");
  const env = { APP_REPORT_SIGNING_KEY: encoded };
  const startBatch = (app: ReturnType<typeof createConfiguredApp>) =>
    dispatch(app.handler, `/api/batches/${batch}/command`, { ...admin, method: "POST", body: { command: "start" } });
  return { db, admin, card, hostId, ssh, cliSsh, options, material, env, startBatch,
    advanceTo: (time: number) => { at = time; } };
}

test("configured CLI app dispatches through the engine and accepts a private report and Settings test", async (t) => {
  const { db, admin, card, hostId, ssh, options, material, env, startBatch } = trialFixture(t);
  assert.throws(() => createConfiguredApp(db, options, {}), { message: "The runtime requires an agent report signing key." });
  assert.throws(() => createConfiguredApp(db, { ...options, createTransport: () => new FakeT3CodeTransport() }, env),
    { message: "The CLI trial requires a separate app from T3 Code." });
  const app = createConfiguredApp(db, options, env);
  try {
    await app.start();
    const post = (path: string, body: unknown) => dispatch(app.handler, path, { ...admin, method: "POST", body });
    assert.equal((await post("/api/settings/command", { command: "test", target: "server", id: hostId })).statusCode, 202);
    await settle();
    const settings = (await dispatch(app.handler, "/api/settings", admin)).json<SettingsSnapshot>();
    assert.equal(settings.servers[0].test?.state, "passed");
    assert.match(settings.servers[0].line, /Agent CLI over SSH/);
    assert.ok(!JSON.stringify(settings).includes(worker.host));
    ssh.healthTimeout = true;
    assert.equal((await post("/api/settings/command", { command: "test", target: "server", id: hostId })).statusCode, 202);
    await settle();
    const timedOut = (await dispatch(app.handler, "/api/settings", admin)).json<SettingsSnapshot>();
    assert.match(timedOut.servers[0].test?.text ?? "", /unreachable/i);
    ssh.healthTimeout = false;
    assert.equal((await startBatch(app)).statusCode, 202);
    await settle();
    const run = getOpenRun(db, card)!;
    assert.equal(run.state, "running");
    const reporting = ssh.relays.get(run.external_ref!);
    assert.ok(reporting);
    assert.equal(reporting.url, ORIGIN + REPORT_PATH);
    const { launch_key } = run;
    const report = { version: 1, report_id: randomUUID(), run_id: run.id, card_id: card, launch_key,
      role: "work", status: "blocked", result: { reason: "Fixture completed." } };
    assert.equal((await dispatch(app.handler, REPORT_PATH, { method: "POST", sendOrigin: false,
      headers: { authorization: "Bearer " + reporting.token }, body: report })).statusCode, 204);
    await settle();
    assert.equal(getRun(db, run.id)?.report_id, report.report_id);
    const runtime = ssh.runtime(worker, createAgentReports(db, material).result);
    assert.deepEqual(await runtime.result({ launchKey: run.launch_key, reference: run.external_ref! }), report);
  } finally {
    await app.close();
  }
  assert.equal(ssh.closed, true);
});

test("a changed runner pin leaves a lost start unresolved across app restart", async (t) => {
  const { db, admin, card, hostId, ssh, options, env, advanceTo, startBatch } = trialFixture(t);
  ssh.drop = "start";
  ssh.reconciliationUnavailable = true;
  const app = createConfiguredApp(db, options, env);
  try {
    await app.start();
    assert.equal((await startBatch(app)).statusCode, 202);
    await settle();
    assert.equal(getOpenRun(db, card)?.state, "unknown");
    assert.equal(getHost(db, hostId)?.runtime_identity_fingerprint, worker.identity);
    assert.equal(ssh.invocations.length, 1);
  } finally {
    await app.close();
  }
  const replacement = new FakeSsh();
  const changedInventory = { hosts: [{ ...worker, identity: "c".repeat(64) }, reviewer] };
  advanceTo(listOutboxInState(db, "unknown").find(({ kind }) => kind === "launch")!.next_attempt_at!);
  const restarted = createConfiguredApp(db, { ...options, cliSsh: { inventory: changedInventory, transport: replacement } }, env);
  try {
    await restarted.start();
    await settle();
    assert.equal(getOpenRun(db, card)?.state, "unknown");
    assert.equal(getHost(db, hostId)?.runtime_identity_fingerprint, worker.identity);
    assert.equal(getHost(db, hostId)?.state, "offline");
    assert.ok(listOpenNeedsOwner(db).some(({ kind }) => kind === "host_unhealthy"));
    assert.equal(replacement.requests.length, 0);
    const settings = (await dispatch(restarted.handler, "/api/settings", admin)).json<SettingsSnapshot>();
    assert.match(settings.servers[0].line, /configured runner differs from the saved identity/);
    assert.equal(settings.servers[0].commands.some(({ command }) => command === "server.pair"), false);
  } finally {
    await restarted.close();
  }
});

test("a relay refusal leaves an acknowledged CLI launch open until the original worker reconciles", async (t) => {
  const { db, card, ssh, options, env, advanceTo, startBatch } = trialFixture(t);
  ssh.refuseFollowUp = "enable-relay";
  const app = createConfiguredApp(db, options, env);
  try {
    await app.start();
    assert.equal((await startBatch(app)).statusCode, 202);
    await settle();
    assert.equal(getOpenRun(db, card)?.state, "unknown");
    assert.equal(ssh.invocations.length, 1);
    assert.equal(listCardRuns(db, card).length, 1);
    assert.equal(ssh.relays.size, 0);
  } finally {
    await app.close();
  }
  ssh.refuseFollowUp = undefined;
  advanceTo(listOutboxInState(db, "unknown").find(({ kind }) => kind === "launch")!.next_attempt_at!);
  const restarted = createConfiguredApp(db, options, env);
  try {
    await restarted.start();
    await settle();
    const run = getOpenRun(db, card)!;
    assert.equal(run.state, "running");
    assert.equal(run.external_ref, ssh.invocations[0].request.handle.reference);
    assert.equal(ssh.invocations.length, 1);
    assert.ok(ssh.relays.has(run.external_ref!));
  } finally {
    await restarted.close();
  }
});

test("CLI startup reconciles a committed start that crashed before saving the runner pin", async (t) => {
  const { db, card, hostId, ssh, options, env, startBatch } = trialFixture(t);
  const app = createConfiguredApp(db, {
    ...options,
    engine: {
      runtime: ssh.runtime(),
      checkpoint(step, row) {
        if (step !== "claim_committed" || row.kind !== "launch") return;
        void app.close();
        throw new Error("fixture crash");
      },
    },
  }, env);
  try {
    await app.start();
    assert.equal((await startBatch(app)).statusCode, 202);
    await settle();
  } finally {
    await app.close();
  }
  const first = getOpenRun(db, card)!;
  const dedupeKey = `launch:${first.launch_key}`;
  assert.equal(first.state, "starting");
  assert.equal(getOutboxByKey(db, dedupeKey)?.state, "sending");
  assert.equal(getHost(db, hostId)?.runtime_identity_fingerprint, null);
  assert.equal(ssh.invocations.length, 0);

  const restarted = createConfiguredApp(db, options, env);
  try {
    await restarted.start();
    await settle();
    assert.equal(getHost(db, hostId)?.runtime_identity_fingerprint, worker.identity);
    assert.equal(getOutboxByKey(db, dedupeKey)?.state, "failed");
    assert.equal(ssh.tombstones.size, 1);
    assert.equal(getOpenRun(db, card)?.state, "running");
    assert.equal(ssh.invocations.length, 1);
    assert.notEqual(ssh.invocations[0].request.handle.launchKey, first.launch_key);
  } finally {
    await restarted.close();
  }
});

test("a kept CLI refusal resolves the engine's unknown launch without reusing the launch key", async (t) => {
  const { db, card, ssh, options, env, startBatch } = trialFixture(t);
  ssh.dropBeforeStart = true;
  ssh.dropAfterStartLookup = true;
  const app = createConfiguredApp(db, options, env);
  try {
    await app.start();
    assert.equal((await startBatch(app)).statusCode, 202);
    await settle();
    const [first] = listCardRuns(db, card);
    const requests = ssh.requests.filter((request) => "handle" in request && request.handle.launchKey === first.launch_key);
    assert.equal(ssh.tombstones.size, 1);
    assert.equal(first.error_class, "refused_transient");
    assert.equal(listOutboxInState(db, "failed").find(({ kind }) => kind === "launch")?.last_error, "transient");
    assert.deepEqual(requests.map(({ operation }) => operation), ["start", "lookup", "recover"]);
    assert.ok(ssh.invocations.every(({ request }) => request.handle.launchKey !== first.launch_key));
  } finally {
    await app.close();
  }
});
