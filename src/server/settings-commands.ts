import { randomUUID } from "node:crypto";
import type { createKeyStore, RequestContext } from "../auth/index.ts";
import {
  addHostWithSlots, editHostSlots, editProject, enqueueOutbox, getHost, getOutbox, getProject, getSecretRevision, getSettingValue, insertProject,
  listActiveSlots, listHosts, listOpenLeases, listProjects, moveOutbox, recordAudit, recordEvent, run, setHostEnabled, setSetting,
  setHostRuntimeHealth, writeSettingValue, type Db,
} from "../db/index.ts";
import { SLOT_ROLES, ROLE_COMMANDS, ROLE_DENIED, type Choices, type CommandName, type RulesDefaults, type SlotRole } from "../settings/contract.ts";
import { projectName } from "../settings/projection.ts";
import { CommandRefusal, isId, refuse } from "./command-error.ts";
import { CONNECTIONS, NTFY_CONNECTION, projectRulesKey, readSettingsTests, TEST_TIMEOUT_MS, type TestOutcome, type TestRequest } from "./settings-data.ts";
import { OWNER_ALERTS_ENABLED } from "../loop/owner-alerts.ts";
import { validNtfyToken } from "./ntfy.ts";
import { NO_ALERTS, type AlertAvailability } from "./owner-alert-health.ts";

type Body = Record<string, unknown>;
const COMMAND_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COMMAND_NAMES = ROLE_COMMANDS.admin;
const NOTHING = "Nothing changed.";
const PAIR_COOLDOWN_MS = 30_000;
const PAIR_DAILY_LIMIT = 5;
const UTC_DAY_MS = 86_400_000;

export function settingsCommandId(body: Body): string | undefined {
  if (body.commandId === undefined) return;
  if (typeof body.commandId !== "string" || !COMMAND_ID.test(body.commandId)) {
    refuse(400, "Use 1 to 64 letters, digits, dashes or underscores for the command id.", "commandId");
  }
  return body.commandId;
}

function object(value: unknown, field: string): Body {
  if (value === null || typeof value !== "object" || Array.isArray(value)) refuse(400, "Expected an object.", field);
  return value as Body;
}

function string(body: Body, key: string): string {
  if (body[key] === undefined) refuse(400, "This field is required.", key);
  if (typeof body[key] !== "string") refuse(422, "Enter text.", key);
  return body[key] as string;
}

function count(body: Body, key: string, field: string, min: number, max: number): number {
  const value = body[key];
  if (value === undefined) refuse(400, "This field is required.", field);
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    refuse(422, `Enter a whole number from ${min} to ${max}.`, field);
  }
  return value;
}

function enabled(body: Body): boolean {
  if (typeof body.enabled !== "boolean") refuse(400, "Enabled must be true or false.", "enabled");
  return body.enabled;
}

function rules(body: Body, choices: Choices): RulesDefaults {
  const input = object(body.rules, "rules");
  const workModel = string(input, "workModel");
  const reviewModel = string(input, "reviewModel");
  if (!choices.models.includes(workModel)) refuse(422, "Pick a model for work.", "workModel");
  if (!choices.models.includes(reviewModel)) refuse(422, "Pick a model for review.", "reviewModel");
  return {
    parallelLimit: count(input, "parallelLimit", "parallelLimit", 1, choices.maxParallelLimit),
    maxFixRounds: count(input, "maxFixRounds", "maxFixRounds", 0, choices.maxFixRounds),
    workModel, reviewModel,
  };
}

function branchName(body: Body): string {
  const branch = string(body, "defaultBranch").trim();
  const parts = branch.split("/");
  // Git's branch rules also apply to every slash-separated component.
  // eslint-disable-next-line no-control-regex -- Git excludes ASCII control characters.
  if (branch === "HEAD" || branch.startsWith("-") || /[\u0000-\u0020\u007f~^:?*[\\]/u.test(branch) ||
    branch.endsWith(".") || branch.includes("..") || branch.includes("@{") ||
    parts.some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"))) {
    refuse(422, "Enter a valid branch name.", "defaultBranch");
  }
  return branch;
}

function desiredSlots(body: Body, choices: Choices): Record<SlotRole, number> {
  const input = object(body.slots, "slots");
  return {
    worker: count(input, "worker", "slots.worker", 0, choices.maxSlotsPerRole),
    reviewer: count(input, "reviewer", "slots.reviewer", 0, choices.maxSlotsPerRole),
    gate: count(input, "gate", "slots.gate", 0, choices.maxSlotsPerRole),
  };
}

/** SQLite stores a unique display name. Repositories under different owners can share a basename. */
function availableProjectName(repo: string, used: ReadonlySet<string>): string {
  const name = projectName(repo);
  if (!used.has(name)) return name;
  if (!used.has(repo)) return repo;
  let suffix = 2;
  while (used.has(`${repo} (${suffix})`)) suffix++;
  return `${repo} (${suffix})`;
}

function startTest(db: Db, body: Body, at: number, commandId: string | undefined,
  pairing?: TestRequest["pairing"], alertChannel?: AlertAvailability["channel"]): void {
  const { target, id } = body;
  let keyRevision: number | null = null;
  if (target === "connection") {
    const connection = CONNECTIONS.find((c) => c.id === id);
    if (!connection) refuse(400, "No connection with that id.");
    const revision = getSecretRevision(db, alertChannel?.secretName ?? connection.secretName);
    if (revision === undefined) refuse(409, "Add the key first.");
    keyRevision = revision;
  } else if (target === "project") {
    if (!isId(id) || !getProject(db, id)) refuse(400, "No project with that id.");
  } else if (target === "server") {
    if (!isId(id) || !getHost(db, id)) refuse(400, "No server with that id.");
  } else {
    refuse(400, "Choose a target to test.", "target");
  }
  const latest = readSettingsTests(db)(target, id as string | number, alertChannel?.destination)?.latest;
  if (latest && latest.sent_at === null) refuse(409, "A test is running.");
  const request: TestRequest = { target, id: id as string | number, keyRevision, commandId, ...(pairing && { pairing }),
    ...(alertChannel && { notify: false, alertDestination: alertChannel.destination }),
  };
  enqueueOutbox(db, { kind: "settings_test", dedupe_key: `settings-test:${randomUUID()}`, payload: request }, at);
}

function limitPairing(db: Db, scope: string, at: number): CommandRefusal | undefined {
  const day = Math.floor(at / UTC_DAY_MS);
  const setting = `runtime.pairing_limit:${scope}`;
  const usage = getSettingValue<{ day: number; accepted: number; lastAcceptedAt: number; refused: number }>(db, setting);
  const usedToday = usage?.day === day ? usage.accepted : 0;
  const message = usedToday >= PAIR_DAILY_LIMIT ? "This environment reached its daily pairing limit. Try again tomorrow (UTC)."
    : usage && at - usage.lastAcceptedAt < PAIR_COOLDOWN_MS ? "Wait 30 seconds between pairing attempts for this environment." : undefined;
  if (usage && message) {
    writeSettingValue(db, setting, { ...usage, refused: usage.refused + 1 }, at, null);
    return new CommandRefusal(429, message);
  }
  writeSettingValue(db, setting, { lastAcceptedAt: at, day, accepted: usedToday + 1, refused: usage?.refused ?? 0 }, at, null);
}

/** The caller holds the write transaction from authorization through validation, writes and publication. */
export function settingsCommand(db: Db, context: RequestContext, body: Body, current: {
  projects: { id: number; rules: RulesDefaults }[];
}, choices: Choices, keyStore: ReturnType<typeof createKeyStore> | undefined, at: number,
commandId: string | undefined, hostChanged?: (id: number, enabled: boolean) => void,
pairing?: { scope(hostId: number): string | undefined; issuer: string }, alertAvailability = NO_ALERTS): CommandRefusal | void {
  const actor = context.require("viewer");
  const name = body.command as CommandName;
  if (typeof name !== "string" || !COMMAND_NAMES.has(name)) refuse(400, "Unknown command.");
  if (!ROLE_COMMANDS[actor.role].has(name)) {
    refuse(403, ROLE_DENIED[actor.role as "viewer" | "operator"]);
  }
  const by = actor.userId;
  switch (name) {
    case "test":
      if (body.target === "connection" && body.id === NTFY_CONNECTION.id) {
        context.require("admin");
        if (!alertAvailability.canTest || !alertAvailability.channel) refuse(409, "Configure the private ntfy topic first.");
        startTest(db, body, at, commandId, undefined, alertAvailability.channel);
        return;
      }
      startTest(db, body, at, commandId);
      return;
    case "alerts.set_enabled": {
      const on = enabled(body);
      const channel = alertAvailability.channel;
      if (!alertAvailability.canEnable || !channel) refuse(409, "Configure ntfy, the key store and the engine first.");
      if (on === alertAvailability.enabled()) refuse(409, NOTHING);
      if (on && getSecretRevision(db, channel.secretName) === undefined) refuse(409, "Add the access token first.");
      setSetting(db, OWNER_ALERTS_ENABLED, on ? channel.destination : null, at, by);
      if (on) {
        // Give earlier definitive refusals a fresh delivery window on opt-in.
        run(db, `UPDATE outbox SET state = 'pending', attempts = 0, next_attempt_at = :at, last_error = NULL,
            payload = json_remove(payload, '$.recoveryStartedAt')
          WHERE kind = 'alert' AND state = 'failed' AND last_error IN ('permanent', 'alert_refused', 'alert_unreachable', 'alert_token_unreadable')`, { at });
      }
      return;
    }
    case "server.pair": {
      const host = isId(body.id) ? getHost(db, body.id) : undefined;
      if (!host) refuse(400, "No server with that id.");
      const scope = pairing?.scope(host.id);
      if (!pairing || !scope) refuse(409, "Configure a runtime before pairing this server.");
      const limited = limitPairing(db, scope, at);
      if (limited) return limited;
      const reason = host.runtime_identity_state && host.runtime_identity_state !== "unpaired" ? "replace_identity" : "initial_pairing";
      startTest(db, { target: "server", id: host.id }, at, commandId, { by, reason, issuer: pairing.issuer });
      return;
    }
    case "key.replace": {
      const connection = CONNECTIONS.find((c) => c.id === body.connectionId && body.key === "token");
      if (!connection) refuse(400, "No such key.");
      const alertChannel = connection.id === NTFY_CONNECTION.id ? alertAvailability.channel : undefined;
      if (connection.id === NTFY_CONNECTION.id && !alertChannel) refuse(409, "Configure the private ntfy topic first.");
      const value = string(body, "value");
      if (!value.length || [...value].length > 4000 || /[\r\n\u2028\u2029]/u.test(value)) {
        refuse(422, "The key must be one line of 1 to 4,000 characters.", "value");
      }
      if (alertChannel && !validNtfyToken(value)) {
        refuse(422, "Enter a Latin-1 access token without control characters or surrounding whitespace.", "value");
      }
      if (commandId === value) refuse(400, "Choose a separate command id.", "commandId");
      if (!keyStore) refuse(409, "Configure the master key before replacing a key.");
      if (keyStore.replace(context, alertChannel?.secretName ?? connection.secretName, value) !== "stored") {
        throw new Error("Configured key could not be stored.");
      }
      return;
    }
    case "project.add": {
      const repo = string(body, "repo").trim();
      if (!REPO.test(repo) || [".", ".."].includes(projectName(repo))) refuse(422, "Enter the repository as owner/name.", "repo");
      const projects = listProjects(db);
      if (projects.some((p) => p.repo.toLowerCase() === repo.toLowerCase())) {
        refuse(409, "That repository is already a project.", "repo");
      }
      const branch = branchName(body);
      const defaults = rules(body, choices);
      const displayName = availableProjectName(repo, new Set(projects.map((p) => p.name)));
      const id = insertProject(db, { name: displayName, repo, default_branch: branch }, at, by);
      writeSettingValue(db, projectRulesKey(id), defaults, at, by);
      return;
    }
    case "project.edit": {
      const project = isId(body.id) ? getProject(db, body.id) : undefined;
      if (!project) refuse(400, "No such project.");
      const branch = branchName(body);
      const defaults = rules(body, choices);
      const on = enabled(body);
      const before = current.projects.find((p) => p.id === project.id)?.rules;
      if (project.default_branch === branch && Boolean(project.enabled) === on &&
        before && (Object.keys(defaults) as (keyof RulesDefaults)[]).every((key) => before[key] === defaults[key])) refuse(409, NOTHING);
      editProject(db, project.id, branch, on, at, by);
      writeSettingValue(db, projectRulesKey(project.id), defaults, at, by);
      return;
    }
    case "server.add": {
      const name = string(body, "name").trim();
      if (!SERVER_NAME.test(name)) refuse(422, "Use 1 to 40 lower-case letters, digits and dashes.", "name");
      if (listHosts(db).some((h) => h.name === name)) refuse(409, "A server with that name exists.", "name");
      const slots = desiredSlots(body, choices);
      const id = addHostWithSlots(db, name, slots, at, by);
      if (SLOT_ROLES.some((role) => slots[role] > 0)) hostChanged?.(id, true);
      return;
    }
    case "server.edit": {
      const host = isId(body.id) ? getHost(db, body.id) : undefined;
      if (!host) refuse(400, "No such server.");
      const slots = desiredSlots(body, choices);
      const all = listActiveSlots(db).filter((row) => row.host_id === host.id);
      const busy = listOpenLeases(db).filter((row) => row.host_id === host.id);
      for (const role of SLOT_ROLES) {
        const used = busy.filter((row) => row.role === role).length;
        if (slots[role] < used) refuse(409, `At least ${used} ${role} slots are busy.`, `slots.${role}`);
      }
      if (SLOT_ROLES.every((role) => all.filter((row) => row.role === role).length === slots[role])) refuse(409, NOTHING);
      editHostSlots(db, host.id, slots, at, by);
      if (host.enabled && SLOT_ROLES.some((role) => slots[role] > all.filter((row) => row.role === role).length)) {
        hostChanged?.(host.id, true);
      }
      return;
    }
    case "server.set_enabled": {
      const host = isId(body.id) ? getHost(db, body.id) : undefined;
      if (!host) refuse(400, "No such server.");
      const on = enabled(body);
      if (on === Boolean(host.enabled)) refuse(409, NOTHING);
      setHostEnabled(db, host.id, on, at, by);
      hostChanged?.(host.id, on);
      recordEvent(db, { at, kind: "host.changed", actor: `user:${by}`, data: { host_id: host.id, enabled: on } });
      return;
    }
  }
}

/** Record a sanitized outcome from the worker or the queue deadline. */
export function finishSettingsTest(db: Db, id: number, outcome: TestOutcome, at: number, verifiedIdentity?: string): string | undefined {
  const row = getOutbox(db, id);
  if (!row || row.kind !== "settings_test") return;
  const request = JSON.parse(row.payload) as TestRequest;
  if (request.pairing) {
    if (at - row.created_at >= TEST_TIMEOUT_MS) outcome = "test_timeout";
    else if (outcome === "passed" && (verifiedIdentity === undefined || verifiedIdentity !== request.pairing.expectedIdentity ||
      request.target !== "server" || typeof request.id !== "number" || !getHost(db, request.id))) outcome = "pairing_failed";
  }
  const expired = outcome === "test_timeout";
  if (expired ? !["pending", "sending", "unknown"].includes(row.state) : row.state !== "sending") return;
  const passed = outcome === "passed";
  const finishedAt = Math.max(at, row.created_at);
  if (!moveOutbox(db, id, row.state, passed ? "sent" : "failed", {
    sent_at: finishedAt, last_error: passed ? null : outcome,
  })) return;
  if ((passed || outcome === "unreachable") && request.target === "server" && typeof request.id === "number") {
    const paired = passed && request.pairing !== undefined;
    if (paired) run(db, "UPDATE host SET runtime_identity_fingerprint = :fingerprint WHERE id = :id",
      { id: request.id, fingerprint: verifiedIdentity! });
    const mismatch = getHost(db, request.id)?.runtime_identity_state === "mismatch";
    setHostRuntimeHealth(db, request.id, passed && (paired || !mismatch) ? "online" : "offline", finishedAt, undefined,
      paired ? "paired" : undefined);
  }
  if (request.pairing) {
    recordAudit(db, { at: finishedAt, user_id: request.pairing.by, action: passed ? "host.paired" : "host.pair_failed",
      target: `host:${request.id}`, detail: { reason: request.pairing.reason } });
  }
  return request.commandId;
}
