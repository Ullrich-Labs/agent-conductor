import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { readJson, RequestError } from "../../src/auth/http.ts";
import { CLI_SSH_REQUEST_LIMIT } from "../../src/runtime/openssh-transport.ts";
import { REPORT_PATH } from "../../src/runtime/reports.ts";
import type { CliSshReply, CliSshRequest, CliSshRun } from "../../src/runtime/cli-ssh.ts";
import type { RuntimeHandle, RuntimeStart } from "../../src/runtime/runtime.ts";

type Start = Extract<CliSshRequest, { command: unknown; project: string }>;
type Evidence = NonNullable<Extract<CliSshReply, { kind: "run" }>["dispatch"]>;
type Reporting = NonNullable<RuntimeStart["reporting"]>;
type Submission = { identity: string; request: CliSshRequest; reporting?: Reporting };
type Transcript = { args: string[]; cwd: string; effective: Evidence["effective"]; env: Record<string, string>; session: string; stdin: string };
type Run = {
  saved: CliSshRun;
  child: ReturnType<typeof spawn>;
  stopped: Promise<void>;
  transcript: Promise<Transcript>;
  relay?: HttpServer;
};

export function stageScript(root: string, name: string, fixture: string): string {
  const destination = join(root, name);
  const source = readFileSync(new URL(`../fixtures/cli-ssh/${fixture}`, import.meta.url), "utf8");
  writeFileSync(destination, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  return destination;
}

/** This runner owns only stub processes and a fixture repo. SSH connections can come and go. */
export async function fixtureRunner(root: string, origin: string) {
  const identity = randomBytes(32).toString("hex");
  const repo = join(root, "repo");
  const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  function git(cwd: string, ...args: string[]) {
    execFileSync("git", args, { cwd, env: gitEnv, stdio: "ignore" });
  }
  git(root, "init", "--initial-branch=main", repo);
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "--allow-empty", "-m", "Fixture");
  const executables = {
    claude: stageScript(root, "claude", "stub.mjs"),
    codex: stageScript(root, "codex", "stub.mjs"),
  };
  stageScript(root, "agent-report", "report.mjs");

  const journalPath = join(root, "runner.db");
  const journal = new DatabaseSync(journalPath);
  journal.exec(`CREATE TABLE meta (identity TEXT NOT NULL);
    CREATE TABLE run (reference TEXT PRIMARY KEY, launch_key TEXT NOT NULL, state TEXT NOT NULL, dispatch TEXT);`);
  journal.prepare("INSERT INTO meta VALUES (?)").run(identity);
  const save = journal.prepare("UPDATE run SET state = ?, dispatch = COALESCE(?, dispatch) WHERE reference = ?");
  const get = journal.prepare("SELECT state, dispatch FROM run WHERE reference = ?");
  const reserve = journal.prepare("INSERT INTO run VALUES (?, ?, ?, NULL)");
  const operations: string[] = [];
  const runs = new Map<string, Run>();
  let dropStart = true;
  let reconcile = false;
  let rawReply: Buffer | undefined;

  function change(run: Run, status: CliSshRun["status"], workerStopped = false) {
    run.saved = { ...run.saved, status, workerStopped, revision: randomBytes(32).toString("hex") };
    save.run(status, null, run.saved.reference);
  }

  function start(request: Start) {
    const { command, handle } = request;
    if (!("worktree" in request) || request.project !== "example/work" || request.repository !== realpathSync(repo) ||
        request.worktree.base !== "main" || command.args.some((arg) => typeof arg !== "string")) throw new Error("unsupported fixture start");
    const { reference, launchKey } = handle;
    reserve.run(reference, launchKey, "queued");
    const worktree = join(root, `work-${runs.size + 1}`);
    git(repo, "worktree", "add", "--detach", worktree, "refs/heads/main");
    const child = spawn(executables[command.executable], command.args as string[], {
      cwd: worktree,
      env: { PATH: root, AGENT_REPORT_SOCKET: relayPath(reference), ...command.env },
      stdio: ["pipe", "pipe", "ignore", "ipc"],
    });
    const lines = createInterface({ input: child.stdout! });
    const transcript = Promise.race([
      once(lines, "line").then(([line]) => JSON.parse(line) as Transcript),
      once(child, "close").then(() => { throw new Error("fixture worker exited before evidence"); }),
    ]).finally(() => lines.close());
    const run: Run = {
      child, transcript,
      saved: { ...handle, status: "queued", revision: randomBytes(32).toString("hex") },
      stopped: once(child, "close").then(() => {
        change(run, "gone", true);
        run.relay?.close();
      }),
    };
    runs.set(reference, run);
    child.stdin!.end(command.stdin);
    return run;
  }

  function relayPath(reference: string) { return join(root, `report-${reference.slice(0, 20)}.sock`); }

  async function openRelay(run: Run, { url, token }: Reporting) {
    assert.equal(url, new URL(REPORT_PATH, origin).href);
    if (run.relay) return;
    const relay = createHttpServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/") return void res.writeHead(404).end();
      try {
        const body = await readJson(req);
        if (run.saved.status !== "running") return void res.writeHead(410).end();
        const reply = await fetch(url, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(2_000),
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        await reply.body?.cancel();
        res.writeHead(reply.status).end();
      } catch (error) {
        res.writeHead(error instanceof RequestError ? error.status : 502).end();
      }
    });
    run.relay = relay;
    await new Promise<void>((resolve, reject) => relay.once("error", reject).listen(relayPath(run.saved.reference), resolve));
  }

  async function exchange({ identity: pin, request, reporting }: Submission): Promise<CliSshReply | undefined> {
    if (pin !== identity || (reporting !== undefined) !== (request.operation === "enable-relay")) return { identity, kind: "unclear" };
    operations.push(request.operation);
    if (request.operation === "health") return { identity, kind: "unclear" };
    const { handle, operation } = request;
    const { reference, launchKey } = handle;
    if (!reconcile && (operation === "lookup" || operation === "recover")) return { identity, kind: "unclear" };
    const expected = createHash("sha256").update(JSON.stringify([identity, launchKey])).digest("hex");
    if (reference !== expected) return { identity, kind: "unclear" };
    const entry = get.get(reference);
    let run = runs.get(reference);
    if (entry?.state === "absent") return { identity, kind: "refused", reference, retained: true };
    if (!entry && operation === "lookup") {
      reserve.run(reference, launchKey, "absent");
      return { identity, kind: "absent", reference };
    }
    if (!entry && operation === "recover") return { identity, kind: "not-pending", reference };
    if (!entry && operation === "start") run = start(request);
    if (!run) return { identity, kind: "unclear" };
    if (operation === "cancel") {
      if (!run.saved.workerStopped) run.child.kill();
      await run.stopped;
    }
    if (operation === "enable-relay") {
      if (request.dedupeKey !== launchKey || run.saved.status !== "running") {
        return { identity, kind: "relay-closed", reference, dedupeKey: request.dedupeKey };
      }
      await openRelay(run, reporting!);
      return { identity, kind: "relay-open", reference, dedupeKey: launchKey };
    }
    if (operation === "send" || operation === "was-sent") return { identity, kind: "unclear" };
    const { effective, session } = await run.transcript;
    if (run.saved.status === "queued") change(run, "running");
    const dispatch = { dedupeKey: launchKey, effective };
    save.run(run.saved.status, JSON.stringify({ ...dispatch, session }), reference);
    if (operation === "start" && !entry && dropStart) {
      dropStart = false;
      return;
    }
    return { identity, kind: "run", run: run.saved, dispatch };
  }

  const server = createServer({ allowHalfOpen: true }, async (socket) => {
    socket.on("error", () => socket.destroy());
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      // Keep the writable half open for the reply when the request reaches EOF.
      for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > CLI_SSH_REQUEST_LIMIT) throw new Error("oversized fixture request");
        chunks.push(chunk);
      }
      if (rawReply) {
        const reply = rawReply;
        rawReply = undefined;
        socket.end(reply);
        return;
      }
      const submission = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as Submission;
      const reply = await exchange(submission);
      if (reply) socket.end(JSON.stringify(reply));
      else socket.end();
    } catch {
      socket.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(join(root, "runner.sock"), resolve));

  return {
    identity, repo, operations, journalPath, runs, relayPath,
    allowReconciliation() { reconcile = true; },
    replyWith(buffer: Buffer) { rawReply = buffer; },
    async submit(handle: RuntimeHandle, body: object) {
      const { child } = runs.get(handle.reference)!;
      const reply = once(child, "message", { signal: AbortSignal.timeout(3_000) });
      child.send(body);
      return (await reply)[0];
    },
    async close() {
      for (const { child, relay } of runs.values()) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        relay?.closeAllConnections();
      }
      await Promise.all([...runs.values()].map(({ stopped }) => stopped));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      journal.close();
    },
  };
}

export async function loopbackSsh(root: string, entry: string, user: string, knownHosts: string) {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  for (const filename of ["host", "client", "wrong"]) {
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(root, filename)]);
  }
  function writePin(filename: string) {
    writeFileSync(knownHosts, `[127.0.0.1]:${port} ${readFileSync(join(root, filename + ".pub"), "utf8")}`, { mode: 0o600 });
  }
  writePin("host");
  const config = join(root, "sshd.conf");
  writeFileSync(config, [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${join(root, "host")}`,
    `AuthorizedKeysFile ${join(root, "client.pub")}`, `PidFile ${join(root, "sshd.pid")}`,
    "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no", "StrictModes no",
    "PermitUserEnvironment no", "DisableForwarding yes", "PermitTTY no", "AuthenticationMethods publickey",
    `AllowUsers ${user}`, `ForceCommand ${entry}`, "",
  ].join("\n"), { mode: 0o600 });

  const socket = join(root, "agent.sock");
  const agent = spawn("/usr/bin/ssh-agent", ["-D", "-a", socket], { stdio: ["ignore", "pipe", "ignore"] });
  const daemon = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"] });
  const previousSocket = process.env.SSH_AUTH_SOCK;
  const children = [agent, daemon];
  const exits = children.map((child) => new Promise<void>((resolve) => child.once("close", () => resolve())));
  async function close() {
    if (previousSocket === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previousSocket;
    children.forEach((child) => child.kill());
    await Promise.all(exits);
  }
  async function ready(child: typeof agent | typeof daemon, output: NonNullable<typeof agent.stdout>, message: RegExp) {
    const lines = createInterface({ input: output });
    const signal = AbortSignal.timeout(3_000);
    try {
      for (;;) {
        const [line] = await Promise.race([
          once(lines, "line", { signal }),
          once(child, "close", { signal }).then(() => { throw new Error("Loopback SSH fixture did not start."); }),
        ]);
        if (message.test(line)) return;
      }
    } finally {
      lines.close();
      output.resume();
    }
  }
  try {
    await Promise.all([ready(agent, agent.stdout, /SSH_AUTH_SOCK=/), ready(daemon, daemon.stderr, /Server listening on 127/)].map(
      (check) => check.catch(() => { throw new Error("Loopback SSH fixture could not start."); }),
    ));
    process.env.SSH_AUTH_SOCK = socket;
    execFileSync("/usr/bin/ssh-add", [join(root, "client")], { stdio: "ignore" });
    return { port, wrongPin: () => writePin("wrong"), restorePin: () => writePin("host"), close };
  } catch (error) {
    await close();
    throw error;
  }
}
