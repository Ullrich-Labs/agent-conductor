import { spawn } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { cliRecord } from "../cli-config.ts";
import {
  CLI_LAUNCH_KEY, cliCommand, cliPermissionFor, cliRunReference, type CliSshReply, type CliEffectiveProfile,
} from "../cli-ssh.ts";
import type { RuntimeHandle } from "../runtime.ts";
import { REPORT_PATH } from "../reports.ts";
import { checkCheckout, resolveBase } from "./git.ts";
import {
  activeTurn, digest, dispatch, findRun, findTurn, latestTurn, locked, observe, openJournal, reconcileReboot, revision,
  type RunnerConfig, type RunRow, type TurnRow,
} from "./journal.ts";
import { control, controlPath } from "./wire.ts";
import type { WorkerJob } from "./worker.ts";
import { processStart } from "./platform.ts";
import { REHEARSAL_PROMPT } from "./rehearsal-transport.ts";

function pinnedHandle(value: unknown, identity: string): RuntimeHandle | undefined {
  const handle = cliRecord(value);
  if (typeof handle?.launchKey === "string" && CLI_LAUNCH_KEY.test(handle.launchKey) &&
      handle.reference === cliRunReference(identity, handle.launchKey)) {
    return { reference: handle.reference, launchKey: handle.launchKey };
  }
}

function invocation(config: RunnerConfig, value: unknown, resume: boolean) {
  const raw = cliRecord(value);
  const profile = cliRecord(raw?.expected);
  const { provider, model, effort } = config.profile;
  const permission = profile?.permissionMode;
  const readOnly = permission === "plan" || permission === "read-only";
  if (profile?.provider !== provider || profile.model !== model || profile.effort !== effort ||
      profile.speed !== "standard" || typeof raw?.stdin !== "string" || !cliPermissionFor(provider, permission)) return;
  const expected: CliEffectiveProfile = { provider, model, effort, speed: "standard", permissionMode: permission };
  const command = cliCommand(expected, raw.stdin, resume);
  if (raw.executable !== command.executable || !Array.isArray(raw.args) ||
      raw.args.length !== command.args.length || !command.args.every((part, index) => part === (raw.args as unknown[])[index])) return;
  return { command, readOnly };
}

function reserve(journal: DatabaseSync, job: WorkerJob, tree: string): void {
  journal.prepare(`INSERT INTO turns (reference,key,tree,request_digest,state,revision,base_commit)
    VALUES (?,?,?,?,'reserved',?,?)`).run(job.reference, job.key, tree, digest(job), revision(), job.base?.commit ?? null);
}

function startWarden(entry: string, file: string, job: WorkerJob): void {
  const child = spawn(process.execPath, [entry, "supervise", file], {
    detached: true, stdio: ["pipe", "ignore", "ignore"],
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(job));
  child.unref();
}

async function awaitEvidence(journal: DatabaseSync, reference: string, key: string): Promise<void> {
  const end = performance.now() + 4000;
  while (performance.now() < end) {
    const state = findTurn(journal, reference, key)?.state;
    if (state !== "reserved" && state !== "starting") return;
    await delay(30);
  }
}

export async function exchange(config: RunnerConfig, envelope: unknown, entry: string, file: string): Promise<CliSshReply> {
  const { journal, identity, boot, namespace } = openJournal(config);
  try {
    return await dispatchRequest(config, journal, identity, boot, namespace, envelope, entry, file);
  } finally {
    journal.close();
  }
}

async function dispatchRequest(config: RunnerConfig, journal: DatabaseSync, identity: string, boot: string,
  namespace: string | undefined, envelope: unknown, entry: string, file: string): Promise<CliSshReply> {
  const unclear = { identity, kind: "unclear" } as const;
  const wire = cliRecord(envelope);
  const request = cliRecord(wire?.request);
  if (!request || wire?.identity !== identity ||
      Object.hasOwn(wire, "reporting") !== (request.operation === "enable-relay")) return unclear;
  reconcileReboot(journal, boot);
  const operation = request.operation;
  if (operation === "health") {
    // Availability evidence is advisory and comes from previously observed provider metadata.
    const row = journal.prepare("SELECT * FROM turns WHERE evidence IS NOT NULL ORDER BY rowid DESC LIMIT 1").get() as TurnRow | undefined;
    const effective = row && dispatch(row)?.effective;
    if (effective?.speed === "standard") {
      const { provider, model, effort, speed } = effective;
      return { identity, kind: "ready", effective: { provider, model, effort, speed }, cancelConfirmation: true };
    }
    return unclear;
  }
  const handle = pinnedHandle(request.handle, identity);
  if (!handle) return unclear;
  const { reference, launchKey } = handle;
  const reminderSend = operation === "send" || operation === "recover-reminder";
  const isReminder = reminderSend || operation === "was-sent";
  const scoped = isReminder || operation === "enable-relay";
  const key = scoped ? request.dedupeKey : launchKey;
  if (typeof key !== "string" || !CLI_LAUNCH_KEY.test(key)) return unclear;
  const address = { identity, reference, ...(scoped && { dedupeKey: key }) };
  const refused = { ...address, kind: "refused" } as const;
  const retained = { ...refused, retained: true } as const;
  if (config.offlineCodexRehearsal && (isReminder || operation === "enable-relay")) return refused;
  const notPending = { ...address, kind: "not-pending" } as const;
  if (isReminder && key === launchKey) return refused;

  function ask(turn: TurnRow, command: object): Promise<boolean> {
    if (!turn.owner || turn.owner_boot !== boot || !namespace || turn.owner_namespace !== namespace ||
        turn.owner_pid === null || !turn.owner_started ||
        processStart(turn.owner_pid) !== turn.owner_started) return Promise.resolve(false);
    return control(controlPath(config.state, turn.reference, turn.key), { ...command, owner: turn.owner });
  }

  async function observeRun(turn: TurnRow, original = turn): Promise<CliSshReply> {
    if ((turn.state === "starting" || turn.state === "running") && !await ask(turn, { operation: "ping" })) {
      const current = findTurn(journal, turn.reference, turn.key);
      if (!current || current.state === "starting" || current.state === "running") return unclear;
      turn = current;
    }
    return { identity, kind: "run", run: observe(handle!, turn), dispatch: dispatch(original),
      ...(operation === "lookup" && { currentDispatch: dispatch(turn) ?? null }) };
  }

  if (operation === "lookup") {
    const run = locked(journal, () => {
      const row = findRun(journal, reference);
      if (!row) journal.prepare("INSERT INTO runs (reference,launch_key) VALUES (?,?)").run(reference, launchKey);
      return row;
    });
    if (!run) return { identity, kind: "absent", reference };
    if (!run.tree) return retained;
    const original = findTurn(journal, reference, launchKey);
    const latest = latestTurn(journal, reference);
    return original && latest ? observeRun(latest, original) : unclear;
  }

  if (operation === "start" || operation === "recover" || reminderSend) {
    const resume = request.resume !== undefined || reminderSend;
    const target = cliRecord(request.worktree);
    const projectName = typeof request.project === "string" ? request.project : "";
    const repository = Object.hasOwn(config.projects, projectName) ? config.projects[projectName] : undefined;
    const validTarget = !resume && repository === request.repository && repository !== undefined &&
      typeof target?.base === "string" && (target.branch === undefined || typeof target.branch === "string");
    let resolved: string | undefined;
    // Existing reservations already pin a commit. Git runs outside the write transaction.
    if (operation === "start" && (config.profile.provider !== "codex" || config.offlineCodexRehearsal) &&
        validTarget && !findRun(journal, reference)) {
      try {
        resolved = resolveBase(repository, target.base as string, target.branch as string | undefined);
      } catch {
        // Recheck for a crossed tombstone or reservation before returning a refusal.
      }
    }
    const outcome = locked(journal, () => {
      const run = findRun(journal, reference);
      if (run && !run.tree) return { reply: retained };
      const existing = findTurn(journal, reference, key);
      if (existing && (existing.state !== "reserved" || operation === "start")) return {};
      if ((operation === "recover" || operation === "recover-reminder") && !existing) return { reply: notPending };
      if (reminderSend && (!run || run.cancelled || (!existing && latestTurn(journal, reference)?.state !== "idle"))) {
        return { reply: refused };
      }
      if (reminderSend && journal.prepare("SELECT 1 FROM reminder_absence WHERE reference=? AND key=?").get(reference, key)) {
        return { reply: retained };
      }
      const parsed = invocation(config, request.command, resume);
      if (!parsed || (resume && request.worktree !== undefined)) return { reply: refused };
      const { command, readOnly } = parsed;
      if (config.offlineCodexRehearsal && (resume || readOnly || command.stdin !== REHEARSAL_PROMPT ||
          (!existing && journal.prepare("SELECT 1 FROM turns LIMIT 1").get()))) return { reply: refused };
      let session: string | undefined;
      let base: WorkerJob["base"];
      let parent: RunRow | undefined;
      let project: string;
      if (resume) {
        const origin = reminderSend ? handle : pinnedHandle(request.resume, identity);
        parent = origin && findRun(journal, origin.reference);
        const turn = parent && journal.prepare("SELECT session FROM turns WHERE reference=? AND session IS NOT NULL ORDER BY rowid DESC LIMIT 1")
          .get(parent.reference) as { session: string } | undefined;
        const unavailable = { ...address, kind: "resume-unavailable" } as const;
        if (!parent?.project || !parent.tree || parent.read_only !== Number(readOnly) || !turn?.session ||
            (!reminderSend && (origin?.reference === reference || request.project !== parent.project ||
              request.repository !== config.projects[parent.project]))) return { reply: unavailable };
        if (!existing && activeTurn(journal, parent.tree)) return { reply: refused };
        project = parent.project;
        session = turn.session;
      } else {
        if (!validTarget) return { reply: refused };
        if (command.expected.provider === "codex" && !config.offlineCodexRehearsal) {
          return { reply: { ...address, kind: "permanent", reason: "codex-session-provisioner-required" } as const };
        }
        project = projectName;
        const commit = existing?.base_commit ?? resolved;
        try {
          if (!commit || !checkCheckout(repository, target.base as string, target.branch as string | undefined)) {
            return { reply: { ...address, kind: "permanent" } as const };
          }
          base = { project, ref: target.base as string, commit, branch: target.branch as string | undefined };
        } catch {
          return { reply: { ...address, kind: "permanent" } as const };
        }
      }
      const job: WorkerJob = { reference, key, command, ...(session && { session }), ...(base && { base }) };
      if (existing) return existing.request_digest === digest(job) ? { job } : { reply: unclear };
      if (!reminderSend) {
        journal.prepare("INSERT INTO runs (reference,launch_key,project,tree,read_only) VALUES (?,?,?,?,?)")
          .run(reference, launchKey, project, parent?.tree ?? reference, Number(readOnly));
      }
      reserve(journal, job, parent?.tree ?? reference);
      return { job };
    });
    if (outcome.reply) return outcome.reply;
    if (outcome.job) startWarden(entry, file, outcome.job);
    await awaitEvidence(journal, reference, key);
    const turn = findTurn(journal, reference, key);
    if (!turn) return unclear;
    const evidence = dispatch(turn);
    if (reminderSend) return evidence ? { identity, kind: "sent", reference, dedupeKey: key, dispatch: evidence } : unclear;
    return observeRun(turn);
  }

  const run = findRun(journal, reference);
  if (run && !run.tree) return retained;
  if (operation === "was-sent") {
    const turn = locked(journal, () => {
      const found = findTurn(journal, reference, key);
      if (!found) journal.prepare("INSERT OR IGNORE INTO reminder_absence VALUES (?,?)").run(reference, key);
      return found;
    });
    if (!turn) return { identity, kind: "absent", reference, dedupeKey: key };
    const evidence = dispatch(turn);
    return evidence ? { identity, kind: "sent", reference, dedupeKey: key, dispatch: evidence } : unclear;
  }
  const latest = latestTurn(journal, reference);
  if (!latest) return unclear;
  if (operation === "status") return observeRun(latest);
  if (operation === "cancel") {
    // A cancelled reservation cannot be claimed by a warden arriving after this transaction.
    locked(journal, () => {
      journal.prepare("UPDATE runs SET cancelled=1 WHERE reference=?").run(reference);
      journal.prepare("UPDATE turns SET state='gone',revision=? WHERE reference=? AND state='reserved'").run(revision(), reference);
    });
    const active = latestTurn(journal, reference)!;
    if (active.state === "running" || active.state === "starting") await ask(active, { operation: "cancel" });
    const stopped = latestTurn(journal, reference)!;
    if (stopped.state === "starting") return unclear;
    return { identity, kind: "run", run: observe(handle, stopped) };
  }
  if (operation === "enable-relay") {
    const turn = findTurn(journal, reference, key);
    if (!turn || !turn.evidence) return unclear;
    const relay = { identity, reference, dedupeKey: key };
    if (turn.state !== "running" || run?.cancelled) return { ...relay, kind: "relay-closed" };
    const reporting = cliRecord(wire.reporting);
    if (!config.reportOrigin || reporting?.url !== config.reportOrigin + REPORT_PATH ||
        typeof reporting.token !== "string" || !/^[A-Za-z0-9_.-]{1,2048}$/.test(reporting.token)) return refused;
    const { url, token } = reporting;
    return await ask(turn, { operation: "enable-relay", reporting: { url, token } })
      ? { ...relay, kind: "relay-open" } : unclear;
  }
  return unclear;
}
