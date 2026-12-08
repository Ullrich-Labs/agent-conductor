// The Settings contract: docs/design/settings-screen-data.md, sections 2 to 4.
// Task 9 (the server) owns these shapes as well; a change here is a change to the contract.

import type { Id, Ms, SlotRole } from "../now/contract.ts";

export type { Id, Ms, SlotRole };

export type Role = "viewer" | "operator" | "admin";

export const SLOT_ROLES: readonly SlotRole[] = ["worker", "reviewer", "gate"];
export const AUDIT_LIMIT = 50;
export const PROJECT_TEST_PASSED = "The GitHub key can read issues in this repository.";

export interface SettingsSnapshot {
  boot: string;
  seq: number;
  serverTime: Ms;
  timezone: string;
  viewer: { role: Role; access: string };
  checklist: ChecklistItem[];
  connections: ConnectionView[];
  projects: SettingsProject[];
  servers: SettingsServer[];
  audit: AuditEntry[];
  choices: Choices;
  create: CreateCommands;
}

export interface CreateCommands { project: CommandView; server: CommandView }

export interface ChecklistItem { id: string; text: string; done: boolean }

export type CommandName =
  | "test" | "key.replace" | "project.add" | "project.edit" | "server.add" | "server.edit" | "server.set_enabled" | "server.pair"
  | "alerts.set_enabled";

export interface CommandView {
  command: CommandName;
  enabled: boolean;
  disabledText: string | null;
}

export interface TestView {
  state: "running" | "passed" | "failed";
  startedAt: Ms;
  finishedAt: Ms | null;
  text: string;
}

export interface Choices {
  models: string[];
  maxSlotsPerRole: number;
  maxParallelLimit: number;
  maxFixRounds: number;
}

export interface ConnectionView {
  id: string;
  kind: "github" | "agent_runtime" | "owner_alert";
  name: string;
  state: "not_set_up" | "untested" | "connected" | "failing";
  line: string;
  keys: KeyView[];
  test: TestView | null;
  commands: CommandView[];
  ownerAlerts?: OwnerAlertHealth;
}

export interface OwnerAlertHealth {
  enabled: boolean;
  pending: number;
  sent: number;
  failed: number;
  unconfirmed: number;
  retrying: number;
  overdue: number;
  acknowledged: number;
  lastSentAt: Ms | null;
  text: string;
}

export interface KeyView {
  name: string;
  label: string;
  set: boolean;
  updatedAt: Ms | null;
  updatedBy: string | null;
}

export interface RulesDefaults {
  parallelLimit: number;
  maxFixRounds: number;
  workModel: string;
  reviewModel: string;
}

export interface SettingsProject {
  id: Id;
  name: string;
  repo: string;
  url: string;
  defaultBranch: string;
  enabled: boolean;
  rules: RulesDefaults;
  line: string;
  test: TestView | null;
  commands: CommandView[];
}

export type SlotCounts = Record<SlotRole, { total: number; busy: number }>;

export interface SettingsServer {
  id: Id;
  name: string;
  enabled: boolean;
  state: "ok" | "unreachable" | "disabled";
  checkedAt: Ms | null;
  identityState?: "unpaired" | "paired" | "mismatch";
  slots: SlotCounts;
  line: string;
  test: TestView | null;
  commands: CommandView[];
}

export interface AuditEntry {
  id: Id;
  at: Ms;
  user: string;
  action: string;
  target: string;
  detail: string | null;
}

export type SettingsOp =
  | { op: "connection.put"; connection: ConnectionView }
  | { op: "project.put"; project: SettingsProject }
  | { op: "server.put"; server: SettingsServer }
  | { op: "checklist.put"; checklist: ChecklistItem[] }
  | { op: "create.put"; create: CreateCommands }
  | { op: "audit.add"; entry: AuditEntry };

export type SettingsMessage =
  /** `commandId`: the command this change carries out, as the screen sent it (section 4); absent otherwise. */
  | { type: "change"; boot: string; seq: number; at: Ms; ops: SettingsOp[]; commandId?: string }
  | { type: "beat"; boot: string; seq: number; serverTime: Ms }
  | { type: "reload"; boot: string };

export type TestTarget = "connection" | "project" | "server";

/** `commandId`: optional, chosen by the screen (1 to 64 of A-Z a-z 0-9 _ -); the change it causes carries it back. */
export type SettingsCommand = { commandId?: string } & (
  | { command: "test"; target: TestTarget; id: string | Id }
  | { command: "key.replace"; connectionId: string; key: string; value: string }
  | { command: "project.add"; repo: string; defaultBranch: string; rules: RulesDefaults }
  | { command: "project.edit"; id: Id; defaultBranch: string; enabled: boolean; rules: RulesDefaults }
  | { command: "server.add"; name: string; slots: Record<SlotRole, number> }
  | { command: "server.edit"; id: Id; slots: Record<SlotRole, number> }
  | { command: "server.set_enabled"; id: Id; enabled: boolean }
  | { command: "alerts.set_enabled"; enabled: boolean }
  | { command: "server.pair"; id: Id });

/** The body of a 400, 403, 409 or 422 answer (section 4.2). */
export interface CommandError { error: string; field: string | null }

/** Section 5: which commands each role may send. */
export const ROLE_COMMANDS: Record<Role, ReadonlySet<CommandName>> = {
  viewer: new Set(),
  operator: new Set(["test", "server.set_enabled", "server.pair"]),
  admin: new Set(["test", "key.replace", "project.add", "project.edit", "server.add", "server.edit", "server.set_enabled", "server.pair", "alerts.set_enabled"]),
};

export const ROLE_DENIED: Record<Exclude<Role, "admin">, string> = {
  viewer: "Viewers can look but not change settings.",
  operator: "Only an admin can change this.",
};
