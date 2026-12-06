// The sample "world" behind the Settings screens: stored facts, the snapshot derived from them,
// the commands of docs/design/settings-screen-data.md section 4 and a scripted server with a ring
// buffer of neutral messages (section 3). Sample only: the replies are scripted, not task 9's code.
//
// Keys: the world stores only whether a key is set, when and by whom. A key value sent with
// key.replace is checked and then dropped; it is never stored, logged or sent anywhere.

import {
  AUDIT_LIMIT, ROLE_COMMANDS, ROLE_DENIED, SLOT_ROLES, type AuditEntry, type ChecklistItem, type Choices, type CommandName,
  type CommandView, type ConnectionView, type Id, type KeyView, type Ms, type Role, type RulesDefaults, type SettingsCommand,
  type SettingsMessage, type SettingsOp, type SettingsProject, type SettingsServer, type SettingsSnapshot, type SlotCounts,
  type SlotRole, type TestTarget, type TestView,
} from "../contract.ts";
import { compareConnections } from "../apply.ts";

export interface ConnectionFact {
  id: string;
  kind: ConnectionView["kind"];
  name: string;
  keys: KeyView[];
  test: TestView | null;
  /** The last finished test while a new one runs: a running test does not change the state (section 2.1). */
  lastFinished?: TestView | null;
  /** What it can do once connected, and what it needs while not set up (server-written lines). */
  okLine: string;
  setupLine: string;
  /** Sample only: the next test fails with this sentence. Replacing a key clears it. */
  failText: string | null;
  passText: string;
}

export interface ProjectFact {
  id: Id;
  repo: string;
  defaultBranch: string;
  enabled: boolean;
  rules: RulesDefaults;
  openCards: number;
  batchText: string | null;
  test: TestView | null;
  failText: string | null;
}

export interface ServerFact {
  id: Id;
  name: string;
  enabled: boolean;
  reachable: boolean;
  checkedAt: Ms | null;
  slots: SlotCounts;
  test: TestView | null;
}

export interface SettingsWorld {
  boot: string;
  seq: number;
  now: Ms;
  timezone: string;
  role: Role;
  roleRevision: number;
  /** The signed-in user's display name, for audit rows. */
  user: string;
  connections: ConnectionFact[];
  projects: ProjectFact[];
  servers: ServerFact[];
  audit: AuditEntry[];
}

export const CHOICES: Choices = {
  models: ["Model A", "Model B", "Model C", "Model D"],
  maxSlotsPerRole: 8,
  maxParallelLimit: 10,
  maxFixRounds: 10,
};

export const TEST_START_MS = 600;
export const TEST_RESULT_MS = 2_000;

// ---------------------------------------------------------------------------------------------------
// Deriving the snapshot (section 2). Commands carry only their state-based value here; personalize
// fills in the role restriction for one session (section 3, rule 7).

const RUNNING = "A test is running.";
const NOTHING = "Nothing changed.";

function command(name: CommandName, blockedText: string | null = null): CommandView {
  return { command: name, enabled: blockedText === null, disabledText: blockedText };
}

function testCommand(test: TestView | null, extra: string | null = null): CommandView {
  return command("test", test?.state === "running" ? RUNNING : extra);
}

export function connectionState(c: ConnectionFact): ConnectionView["state"] {
  if (c.keys.some((k) => !k.set)) return "not_set_up";
  const lastKey = Math.max(...c.keys.map((k) => k.updatedAt ?? 0));
  const latest = c.test?.state === "running" ? c.lastFinished ?? null : c.test;
  const finished = latest && latest.state !== "running" && latest.finishedAt !== null ? latest : null;
  if (!finished || finished.finishedAt! < lastKey) return "untested";
  return finished.state === "passed" ? "connected" : "failing";
}

function connectionView(c: ConnectionFact): ConnectionView {
  const state = connectionState(c);
  const line = state === "not_set_up" ? c.setupLine
    : state === "untested" ? ((c.test?.state === "running" ? c.lastFinished : c.test) ? "The key was replaced after the last test. Run a test." : "Not tested yet. Run a test.")
      : state === "failing" ? "The latest test failed. Fix the cause, then test again." : c.okLine;
  return {
    id: c.id, kind: c.kind, name: c.name, state, line, keys: c.keys.map((k) => ({ ...k })), test: c.test && { ...c.test },
    commands: [testCommand(c.test, state === "not_set_up" ? "Add the key first." : null), command("key.replace")],
  };
}

export const projectName = (repo: string) => repo.split("/")[1] ?? repo;

function projectView(p: ProjectFact): SettingsProject {
  const parts = p.enabled
    ? [`${p.openCards} ${p.openCards === 1 ? "card" : "cards"} open`, p.batchText].filter((x): x is string => !!x)
    : ["Disabled", "no new cards are taken"];
  return {
    id: p.id, name: projectName(p.repo), repo: p.repo, url: `https://github.com/${p.repo}`, defaultBranch: p.defaultBranch,
    enabled: p.enabled, rules: { ...p.rules }, line: parts.join(" · "), test: p.test && { ...p.test },
    commands: [testCommand(p.test), command("project.edit")],
  };
}

function serverView(s: ServerFact): SettingsServer {
  const busy = SLOT_ROLES.reduce((n, role) => n + s.slots[role].busy, 0);
  const total = SLOT_ROLES.reduce((n, role) => n + s.slots[role].total, 0);
  const state: SettingsServer["state"] = !s.enabled ? "disabled" : s.reachable ? "ok" : "unreachable";
  const runs = busy === 0 ? "No runs open" : `${busy} ${busy === 1 ? "run" : "runs"} open`;
  const line = state === "disabled"
    ? (busy > 0 ? `Disabled · ${busy === 1 ? "the open run finishes" : `${busy} open runs finish`}, no new runs start` : "Disabled · no new runs start")
    : state === "unreachable" ? `${runs} · not reachable at the last check`
      : s.checkedAt === null ? `${runs} · not checked yet` : `${runs} · ${busy} of ${total} slots busy · reachable`;
  return {
    id: s.id, name: s.name, enabled: s.enabled, state, checkedAt: s.checkedAt,
    slots: Object.fromEntries(SLOT_ROLES.map((role) => [role, { ...s.slots[role] }])) as SlotCounts,
    line, test: s.test && { ...s.test },
    commands: [testCommand(s.test), command("server.edit"), command("server.set_enabled")],
  };
}

function checklist(w: SettingsWorld): ChecklistItem[] {
  const github = w.connections.find((c) => c.kind === "github");
  const runtimes = w.connections.filter((c) => c.kind === "agent_runtime");
  const enabled = w.servers.filter((s) => s.enabled);
  const workers = enabled.filter((s) => s.slots.worker.total > 0);
  const reviewers = enabled.filter((s) => s.slots.reviewer.total > 0);
  const pair = workers.some((a) => reviewers.some((b) => b.id !== a.id));
  return [
    { id: "github", text: "GitHub connected and tested", done: !!github && connectionState(github) === "connected" },
    { id: "runtime", text: "Agent runtime connected and tested", done: runtimes.some((c) => connectionState(c) === "connected") },
    { id: "project", text: "A project added", done: w.projects.some((p) => p.enabled) },
    { id: "servers", text: "A worker slot and a reviewer slot on two different servers", done: pair },
  ];
}

const byName = <T extends { name: string; id: number }>(a: T, b: T) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id);

/** The neutral snapshot: commands with their state-based value only. */
export function assembleNeutral(w: SettingsWorld): SettingsSnapshot {
  return {
    boot: w.boot, seq: w.seq, serverTime: w.now, timezone: w.timezone,
    viewer: { role: w.role, access: `sample-settings.r${w.roleRevision}` },
    checklist: checklist(w),
    connections: w.connections.map(connectionView).sort(compareConnections),
    projects: w.projects.map(projectView).sort(byName),
    servers: w.servers.map(serverView).sort(byName),
    audit: w.audit.slice().sort((a, b) => b.id - a.id).slice(0, AUDIT_LIMIT).map((a) => ({ ...a })),
    choices: structuredClone(CHOICES),
    create: { project: command("project.add"), server: command("server.add") },
  };
}

// ---- Per viewer (section 5) -------------------------------------------------------------------------

export function personalizeCommand(c: CommandView, role: Role): CommandView {
  if (ROLE_COMMANDS[role].has(c.command)) return { ...c };
  return { ...c, enabled: false, disabledText: ROLE_DENIED[role as Exclude<Role, "admin">] };
}

const withCommands = <T extends { commands: CommandView[] }>(x: T, role: Role): T =>
  ({ ...x, commands: x.commands.map((c) => personalizeCommand(c, role)) });

function personalizeCreate(create: SettingsSnapshot["create"], role: Role): SettingsSnapshot["create"] {
  return { project: personalizeCommand(create.project, role), server: personalizeCommand(create.server, role) };
}

export function personalizeOps(ops: readonly SettingsOp[], role: Role): SettingsOp[] {
  return ops.map((op) => {
    switch (op.op) {
      case "connection.put": return { ...op, connection: withCommands(op.connection, role) };
      case "project.put": return { ...op, project: withCommands(op.project, role) };
      case "server.put": return { ...op, server: withCommands(op.server, role) };
      case "create.put": return { ...op, create: personalizeCreate(op.create, role) };
      default: return op;
    }
  });
}

export function personalizeSnapshot(s: SettingsSnapshot, role: Role): SettingsSnapshot {
  return {
    ...s,
    connections: s.connections.map((c) => withCommands(c, role)),
    projects: s.projects.map((p) => withCommands(p, role)),
    servers: s.servers.map((x) => withCommands(x, role)),
    create: personalizeCreate(s.create, role),
  };
}

export function assemble(w: SettingsWorld): SettingsSnapshot {
  return personalizeSnapshot(assembleNeutral(w), w.role);
}

// ---- Diffs: every changed object becomes a put (Now contract section 3.2, rule 2) --------------------

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function diffSettings(before: SettingsSnapshot, after: SettingsSnapshot): SettingsOp[] {
  const ops: SettingsOp[] = [];
  const changed = <T>(list: readonly T[], old: readonly T[], key: (x: T) => unknown) =>
    list.filter((x) => !same(old.find((o) => key(o) === key(x)), x));
  for (const connection of changed(after.connections, before.connections, (c) => c.id)) ops.push({ op: "connection.put", connection });
  for (const project of changed(after.projects, before.projects, (p) => p.id)) ops.push({ op: "project.put", project });
  for (const server of changed(after.servers, before.servers, (s) => s.id)) ops.push({ op: "server.put", server });
  if (!same(before.checklist, after.checklist)) ops.push({ op: "checklist.put", checklist: after.checklist });
  if (!same(before.create, after.create)) ops.push({ op: "create.put", create: after.create });
  const known = new Set(before.audit.map((a) => a.id));
  for (const entry of after.audit.slice().reverse()) if (!known.has(entry.id)) ops.push({ op: "audit.add", entry });
  return ops;
}

// ---- Commands (section 4) ---------------------------------------------------------------------------

export type Write = (w: SettingsWorld) => void;

export interface CommandReply {
  status: 202 | 400 | 403 | 409 | 422;
  error: string | null;
  field: string | null;
  /** Writes to publish after the given delay, in order. */
  writes: { afterMs: number; write: Write }[];
}

const refuse = (status: CommandReply["status"], error: string, field: string | null = null): CommandReply =>
  ({ status, error, field, writes: [] });
const accept = (...writes: { afterMs: number; write: Write }[]): CommandReply => ({ status: 202, error: null, field: null, writes });

export function addAudit(w: SettingsWorld, user: string, action: string, target: string, detail: string | null = null): void {
  const id = Math.max(0, ...w.audit.map((a) => a.id)) + 1;
  w.audit.push({ id, at: w.now, user, action, target, detail });
  w.audit = w.audit.sort((a, b) => b.id - a.id).slice(0, AUDIT_LIMIT);
}

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^(?!\/|.*(?:\/\/|\.\.|@\{|\/$|\.lock$))[A-Za-z0-9._/-]{1,100}$/;
const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

const isInt = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

function checkRules(rules: unknown): CommandReply | RulesDefaults {
  if (typeof rules !== "object" || rules === null) return refuse(400, "Rules defaults are missing.", "rules");
  const r = rules as Record<string, unknown>;
  if (!isInt(r.parallelLimit, 1, CHOICES.maxParallelLimit)) {
    return refuse(422, `Parallel limit must be a whole number from 1 to ${CHOICES.maxParallelLimit}.`, "parallelLimit");
  }
  if (!isInt(r.maxFixRounds, 0, CHOICES.maxFixRounds)) {
    return refuse(422, `Fix rounds must be a whole number from 0 to ${CHOICES.maxFixRounds}.`, "maxFixRounds");
  }
  if (typeof r.workModel !== "string" || !CHOICES.models.includes(r.workModel)) return refuse(422, "Pick a model for work.", "workModel");
  if (typeof r.reviewModel !== "string" || !CHOICES.models.includes(r.reviewModel)) return refuse(422, "Pick a model for review.", "reviewModel");
  return { parallelLimit: r.parallelLimit, maxFixRounds: r.maxFixRounds, workModel: r.workModel, reviewModel: r.reviewModel };
}

function checkSlots(slots: unknown, floor: SlotCounts | null): CommandReply | Record<SlotRole, number> {
  if (typeof slots !== "object" || slots === null) return refuse(400, "Slots are missing.", "slots");
  const s = slots as Record<string, unknown>;
  const out = {} as Record<SlotRole, number>;
  for (const role of SLOT_ROLES) {
    if (!isInt(s[role], 0, CHOICES.maxSlotsPerRole)) {
      return refuse(422, `${role[0].toUpperCase()}${role.slice(1)} slots must be a whole number from 0 to ${CHOICES.maxSlotsPerRole}.`, `slots.${role}`);
    }
    const busy = floor?.[role].busy ?? 0;
    if ((s[role] as number) < busy) {
      return refuse(409, `${busy} ${role} ${busy === 1 ? "slot is" : "slots are"} busy; lower it after the runs finish.`, `slots.${role}`);
    }
    out[role] = s[role] as number;
  }
  return out;
}

const COMMAND_NAMES: ReadonlySet<CommandName> = new Set<CommandName>(
  ["test", "key.replace", "project.add", "project.edit", "server.add", "server.edit", "server.set_enabled"]);
const COMMAND_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The optional commandId of a command body (section 4): the id, null when absent, undefined when malformed. */
export function commandIdOf(body: unknown): string | null | undefined {
  const id = typeof body === "object" && body !== null ? (body as Record<string, unknown>).commandId : undefined;
  if (id === undefined || id === null) return null;
  return typeof id === "string" && COMMAND_ID.test(id) ? id : undefined;
}

const isReply = (x: unknown): x is CommandReply => typeof x === "object" && x !== null && "status" in x && "writes" in x;

function rulesDiff(a: RulesDefaults, b: RulesDefaults): string[] {
  const labels: [keyof RulesDefaults, string][] = [
    ["parallelLimit", "parallel limit"], ["maxFixRounds", "fix rounds"], ["workModel", "work model"], ["reviewModel", "review model"],
  ];
  return labels.filter(([k]) => a[k] !== b[k]).map(([k, label]) => `${label} ${a[k]} → ${b[k]}`);
}

/**
 * Checks a command for the session's role and the world's state, and returns the scripted writes.
 * The caller publishes each write after its delay. `body` is untrusted JSON.
 */
export function runCommand(w: SettingsWorld, body: unknown): CommandReply {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return refuse(400, "Expected a JSON object.");
  const cmd = body as SettingsCommand & Record<string, unknown>;
  // Only a known string is used as a name: anything else (an object, "constructor") is refused here.
  if (typeof cmd.command !== "string" || !COMMAND_NAMES.has(cmd.command as CommandName)) return refuse(400, "Unknown command.");
  const name = cmd.command as CommandName;
  if (commandIdOf(body) === undefined) return refuse(400, "The command id must be 1 to 64 letters, digits, dashes or underscores.", "commandId");
  if (!ROLE_COMMANDS[w.role].has(name)) return refuse(403, ROLE_DENIED[w.role as Exclude<Role, "admin">]);
  const user = w.user;

  switch (cmd.command) {
    case "test": {
      const target = cmd.target;
      const fact = target === "connection" ? w.connections.find((c) => c.id === cmd.id)
        : target === "project" ? w.projects.find((p) => p.id === cmd.id)
          : target === "server" ? w.servers.find((s) => s.id === cmd.id) : undefined;
      if (!fact) return refuse(400, "Nothing to test with that id.");
      if (fact.test?.state === "running") return refuse(409, RUNNING);
      if (target === "connection" && (fact as ConnectionFact).keys.some((k) => !k.set)) return refuse(409, "Add the key first.");
      const find = (x: SettingsWorld) => (target === "connection" ? x.connections.find((c) => c.id === cmd.id)
        : target === "project" ? x.projects.find((p) => p.id === cmd.id) : x.servers.find((s) => s.id === cmd.id))!;
      return accept(
        { afterMs: TEST_START_MS, write: (x) => {
          const f = find(x);
          if (target === "connection") (f as ConnectionFact).lastFinished = f.test;
          f.test = { state: "running", startedAt: x.now, finishedAt: null, text: "Testing…" };
        } },
        { afterMs: TEST_RESULT_MS, write: (x) => finishTest(x, target, find(x)) },
      );
    }
    case "key.replace": {
      const connection = w.connections.find((c) => c.id === cmd.connectionId);
      const named = connection?.keys.find((k) => k.name === cmd.key);
      if (!connection || !named) return refuse(400, "No such key.");
      const value = cmd.value;
      if (typeof value !== "string" || value.length === 0) return refuse(422, "Enter the new key.", "value");
      if (value.length > 4_000 || /[\r\n]/.test(value)) return refuse(422, "The key must be one line of at most 4,000 characters.", "value");
      // The value goes no further than this check: the sample stores only that the key is set.
      const connectionId = connection.id;
      const keyName = named.name;
      return accept({ afterMs: TEST_START_MS, write: (x) => {
        const c = x.connections.find((y) => y.id === connectionId)!;
        const k = c.keys.find((y) => y.name === keyName)!;
        k.set = true; k.updatedAt = x.now; k.updatedBy = user;
        c.failText = null;
        addAudit(x, user, "Replaced key", `${c.name} ${k.label.toLowerCase()}`);
      } });
    }
    case "project.add":
    case "project.edit": {
      const editing = cmd.command === "project.edit" ? w.projects.find((p) => p.id === cmd.id) : undefined;
      if (cmd.command === "project.edit" && !editing) return refuse(400, "No such project.");
      if (cmd.command === "project.add") {
        if (typeof cmd.repo !== "string" || !REPO.test(cmd.repo.trim())) return refuse(422, "Enter the repository as owner/name.", "repo");
        if (w.projects.some((p) => p.repo.toLowerCase() === cmd.repo.trim().toLowerCase())) return refuse(409, "That repository is already a project.", "repo");
      }
      if (typeof cmd.defaultBranch !== "string" || !BRANCH.test(cmd.defaultBranch.trim())) return refuse(422, "Enter a valid branch name.", "defaultBranch");
      const rules = checkRules(cmd.rules);
      if (isReply(rules)) return rules;
      const branch = cmd.defaultBranch.trim();
      if (cmd.command === "project.add") {
        const repo = cmd.repo.trim();
        return accept({ afterMs: TEST_START_MS, write: (x) => {
          const id = Math.max(0, ...x.projects.map((p) => p.id)) + 1;
          x.projects.push({ id, repo, defaultBranch: branch, enabled: true, rules, openCards: 0, batchText: null, test: null, failText: null });
          addAudit(x, user, "Added project", repo);
        } });
      }
      if (typeof cmd.enabled !== "boolean") return refuse(400, "Enabled must be true or false.", "enabled");
      const id = editing!.id;
      const enabled = cmd.enabled;
      if (editing!.defaultBranch === branch && editing!.enabled === enabled && rulesDiff(editing!.rules, rules).length === 0) {
        return refuse(409, NOTHING);
      }
      return accept({ afterMs: TEST_START_MS, write: (x) => {
        const p = x.projects.find((y) => y.id === id)!;
        const detail = [...(p.defaultBranch !== branch ? [`branch ${p.defaultBranch} → ${branch}`] : []),
          ...(p.enabled !== enabled ? [enabled ? "enabled" : "disabled"] : []), ...rulesDiff(p.rules, rules)];
        if (detail.length === 0) return;
        p.defaultBranch = branch; p.enabled = enabled; p.rules = rules;
        addAudit(x, user, "Changed project", p.repo, detail.join(", "));
      } });
    }
    case "server.add": {
      const nameValue = typeof cmd.name === "string" ? cmd.name.trim() : "";
      if (!SERVER_NAME.test(nameValue)) return refuse(422, "Use 1 to 40 lower-case letters, digits and dashes.", "name");
      if (w.servers.some((s) => s.name === nameValue)) return refuse(409, "A server with that name exists.", "name");
      const slots = checkSlots(cmd.slots, null);
      if (isReply(slots)) return slots;
      return accept({ afterMs: TEST_START_MS, write: (x) => {
        const id = Math.max(0, ...x.servers.map((s) => s.id)) + 1;
        x.servers.push({ id, name: nameValue, enabled: true, reachable: true, checkedAt: null, test: null,
          slots: Object.fromEntries(SLOT_ROLES.map((role) => [role, { total: slots[role], busy: 0 }])) as SlotCounts });
        addAudit(x, user, "Added server", nameValue, SLOT_ROLES.map((role) => `${role} ${slots[role]}`).join(", "));
      } });
    }
    case "server.edit": {
      const server = w.servers.find((s) => s.id === cmd.id);
      if (!server) return refuse(400, "No such server.");
      const slots = checkSlots(cmd.slots, server.slots);
      if (isReply(slots)) return slots;
      if (SLOT_ROLES.every((role) => server.slots[role].total === slots[role])) return refuse(409, NOTHING);
      const id = server.id;
      return accept({ afterMs: TEST_START_MS, write: (x) => {
        const s = x.servers.find((y) => y.id === id)!;
        // The state may have moved since the check; the write re-checks rule 6 and keeps what is busy.
        const detail = SLOT_ROLES.filter((role) => s.slots[role].total !== Math.max(slots[role], s.slots[role].busy))
          .map((role) => `${role} ${s.slots[role].total} → ${Math.max(slots[role], s.slots[role].busy)}`);
        if (detail.length === 0) return;
        for (const role of SLOT_ROLES) s.slots[role].total = Math.max(slots[role], s.slots[role].busy);
        addAudit(x, user, "Changed slots", s.name, detail.join(", "));
      } });
    }
    case "server.set_enabled": {
      const server = w.servers.find((s) => s.id === cmd.id);
      if (!server) return refuse(400, "No such server.");
      if (typeof cmd.enabled !== "boolean") return refuse(400, "Enabled must be true or false.", "enabled");
      if (server.enabled === cmd.enabled) return refuse(409, NOTHING);
      const id = server.id;
      const enabled = cmd.enabled;
      return accept({ afterMs: TEST_START_MS, write: (x) => {
        const s = x.servers.find((y) => y.id === id)!;
        if (s.enabled === enabled) return;
        s.enabled = enabled;
        addAudit(x, user, enabled ? "Enabled server" : "Disabled server", s.name);
      } });
    }
  }
}

function finishTest(w: SettingsWorld, target: TestTarget,
  fact: ConnectionFact | ProjectFact | ServerFact): void {
  const started = fact.test?.startedAt ?? w.now;
  let failed: string | null;
  let passed: string;
  if (target === "server") {
    const s = fact as ServerFact;
    failed = s.reachable ? null : `No answer from ${s.name} within 10 s.`;
    passed = `${s.name} answered over SSH; the agent runtime sees it.`;
    s.checkedAt = w.now;
  } else if (target === "project") {
    const p = fact as ProjectFact;
    const github = w.connections.find((c) => c.kind === "github");
    failed = github && connectionState(github) === "not_set_up" ? "Connect GitHub first." : p.failText;
    passed = `The GitHub key can read and write issues in ${p.repo}.`;
  } else {
    const c = fact as ConnectionFact;
    failed = c.failText;
    passed = c.passText;
    c.lastFinished = null;
  }
  fact.test = { state: failed ? "failed" : "passed", startedAt: started, finishedAt: w.now, text: failed ?? passed };
}

// ---------------------------------------------------------------------------------------------------
// A scripted server: one world, neutral messages with sequence numbers, a ring buffer.

type ChangeMessage = Extract<SettingsMessage, { type: "change" }>;

export function personalizeMessage(message: ChangeMessage, role: Role): ChangeMessage {
  return { ...message, ops: personalizeOps(message.ops, role) };
}

export class ScriptedSettingsServer {
  world: SettingsWorld;
  readonly ring: ChangeMessage[] = [];
  static readonly RING_SIZE = 500;

  constructor(world: SettingsWorld) {
    this.world = structuredClone(world);
  }

  snapshot(role: Role = this.world.role): SettingsSnapshot {
    return personalizeSnapshot(assembleNeutral(this.world), role);
  }

  /** Apply one write, tagged with the command it belongs to, if any; returns the neutral message, or null when nothing shown changed. */
  change(write: Write, commandId: string | null = null): ChangeMessage | null {
    const before = assembleNeutral(this.world);
    const next = structuredClone(this.world);
    write(next);
    const ops = diffSettings(before, assembleNeutral({ ...next, seq: before.seq, now: before.serverTime }));
    this.world = next;
    if (ops.length === 0) return null;
    this.world.seq += 1;
    const message: ChangeMessage = { type: "change", boot: this.world.boot, seq: this.world.seq, at: this.world.now, ops,
      ...(commandId === null ? {} : { commandId }) };
    this.ring.push(message);
    if (this.ring.length > ScriptedSettingsServer.RING_SIZE) this.ring.shift();
    return message;
  }

  /** The messages after `after` for `role`, or null when the request must get a reload. */
  replay(boot: string, after: number, role: Role = this.world.role): ChangeMessage[] | null {
    if (boot !== this.world.boot || !Number.isInteger(after) || after > this.world.seq || after < 0) return null;
    if (after === this.world.seq) return [];
    const oldest = this.ring[0]?.seq ?? Infinity;
    if (after + 1 < oldest) return null;
    return this.ring.filter((m) => m.seq > after).map((m) => personalizeMessage(m, role));
  }
}
