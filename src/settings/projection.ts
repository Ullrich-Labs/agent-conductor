// Project stored facts onto the Settings contract. Shared by the database and test fixtures.

import {
  AUDIT_LIMIT, ROLE_COMMANDS, ROLE_DENIED, SLOT_ROLES, type AuditEntry, type ChecklistItem, type Choices, type CommandName,
  type CommandView, type ConnectionView, type Id, type KeyView, type Ms, type Role, type RulesDefaults, type SettingsOp, type SettingsProject, type SettingsServer, type SettingsSnapshot, type SlotCounts,
  type TestView,
} from "./contract.ts";
import { compareConnections } from "./apply.ts";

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
  /** An outcome for a superseded key may be shown, but cannot establish connectivity. */
  staleTest?: boolean;
  ownerAlerts?: ConnectionView["ownerAlerts"];
  alertTestBlocked?: string | null;
  alertEnableBlocked?: string | null;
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
}

export interface ServerFact {
  id: Id;
  name: string;
  enabled: boolean;
  reachable: boolean;
  cancelConfirmation?: "configured" | "unchecked" | null;
  reportRelayWarning?: boolean;
  cliSsh?: boolean;
  identityState?: SettingsServer["identityState"];
  checkedAt: Ms | null;
  slots: SlotCounts;
  test: TestView | null;
}

export interface SettingsFacts {
  boot: string;
  seq: number;
  now: Ms;
  timezone: string;
  connections: ConnectionFact[];
  projects: ProjectFact[];
  servers: ServerFact[];
  audit: AuditEntry[];
}

const RUNNING = "A test is running.";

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
  if (!finished || c.staleTest || finished.finishedAt! < lastKey) return "untested";
  return finished.state === "passed" ? "connected" : "failing";
}

function connectionView(c: ConnectionFact): ConnectionView {
  const deliveryFailed = Boolean(c.ownerAlerts && (c.ownerAlerts.failed || c.ownerAlerts.unconfirmed ||
    c.ownerAlerts.retrying || c.ownerAlerts.overdue));
  const state = deliveryFailed ? "failing" : connectionState(c);
  const line = state === "not_set_up" ? c.setupLine
    : state === "untested" ? ((c.test?.state === "running" ? c.lastFinished : c.test) ? "The key was replaced after the last test. Run a test." : "Not tested yet. Run a test.")
      : state === "failing" ? "The latest test failed. Fix the cause, then test again." : c.okLine;
  return {
    id: c.id, kind: c.kind, name: c.name, state, line, keys: c.keys.map((k) => ({ ...k })), test: c.test && { ...c.test },
    commands: [testCommand(c.test, c.alertTestBlocked ?? (c.keys.some((k) => !k.set) ? "Add the key first." : null)),
      command("key.replace", c.alertTestBlocked ?? null),
      ...(c.ownerAlerts ? [command("alerts.set_enabled", c.alertEnableBlocked ?? null)] : [])],
    ...(c.ownerAlerts && { ownerAlerts: c.ownerAlerts }),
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
    : s.checkedAt === null ? `${runs} · not checked yet`
      : state === "unreachable" ? `${runs} · not reachable at the last check` : `${runs} · ${busy} of ${total} slots busy · reachable`;
  const details = [line];
  if (s.cliSsh) details.push("Agent CLI over SSH");
  if (s.cancelConfirmation === "unchecked") details.push("Cancel cannot be confirmed automatically");
  if (s.reportRelayWarning) details.push("Report relay recovery could not verify an open run");
  if (s.identityState === "unpaired") details.push("Pair the runtime environment to verify its identity");
  if (s.identityState === "mismatch") {
    details.push(s.cliSsh ? "The configured runner differs from the saved identity" : "The runtime answered with a different environment identity");
  }
  const commands = [testCommand(s.test), command("server.edit"), command("server.set_enabled")];
  if (!s.cliSsh && (s.identityState === "unpaired" || s.identityState === "mismatch")) {
    commands.push(command("server.pair", s.test?.state === "running" ? "A test is running." : null));
  }
  return {
    id: s.id, name: s.name, enabled: s.enabled, state, checkedAt: s.checkedAt,
    ...(s.identityState && { identityState: s.identityState }),
    slots: Object.fromEntries(SLOT_ROLES.map((role) => [role, { ...s.slots[role] }])) as SlotCounts,
    line: details.join(" · "),
    test: s.test && { ...s.test },
    commands,
  };
}

function checklist(w: SettingsFacts): ChecklistItem[] {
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
export function assembleNeutral(w: SettingsFacts, choices: Choices): SettingsSnapshot {
  return {
    boot: w.boot, seq: w.seq, serverTime: w.now, timezone: w.timezone,
    viewer: { role: "viewer", access: "" },
    checklist: checklist(w),
    connections: w.connections.map(connectionView).sort(compareConnections),
    projects: w.projects.map(projectView).sort(byName),
    servers: w.servers.map(serverView).sort(byName),
    audit: w.audit.slice().sort((a, b) => b.id - a.id).slice(0, AUDIT_LIMIT).map((a) => ({ ...a })),
    choices: structuredClone(choices),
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

function personalizeConnection(connection: ConnectionView, role: Role): ConnectionView {
  const result = withCommands(connection, role);
  if (connection.kind !== "owner_alert" || role !== "operator") return result;
  return { ...result, commands: result.commands.map((c) => c.command === "test"
    ? { ...c, enabled: false, disabledText: ROLE_DENIED.operator } : c) };
}

function personalizeCreate(create: SettingsSnapshot["create"], role: Role): SettingsSnapshot["create"] {
  return { project: personalizeCommand(create.project, role), server: personalizeCommand(create.server, role) };
}

export function personalizeOps(ops: readonly SettingsOp[], role: Role): SettingsOp[] {
  return ops.map((op) => {
    switch (op.op) {
      case "connection.put": return { ...op, connection: personalizeConnection(op.connection, role) };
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
    connections: s.connections.map((c) => personalizeConnection(c, role)),
    projects: s.projects.map((p) => withCommands(p, role)),
    servers: s.servers.map((x) => withCommands(x, role)),
    create: personalizeCreate(s.create, role),
  };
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
