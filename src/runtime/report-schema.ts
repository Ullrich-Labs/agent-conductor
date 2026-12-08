import { toUSVString } from "node:util";
import { FINDING_SEVERITIES } from "../db/enums.ts";
import type { TriageResult } from "../engine/triage.ts";
import { sanitizeTriageResult } from "../triage-evidence.ts";
import type { FixResult, ReviewResult, WorkResult } from "../engine/types.ts";

export const REPORT_VERSION = 1;
export const REPORT_ITEM_LIMIT = 100;
export const REPORT_ROLES = ["work", "review", "fix", "triage"] as const;
export type AgentReportRole = (typeof REPORT_ROLES)[number];

interface ReportEnvelope {
  readonly version: typeof REPORT_VERSION;
  readonly report_id: string;
  readonly run_id: number;
  readonly card_id: number;
  readonly launch_key: string;
}

/** A work or fix report names the pushed head. The task source supplies independent publication evidence. */
export type AgentReport = ReportEnvelope & (
  | { readonly role: "work"; readonly status: "done"; readonly result: WorkResult }
  | { readonly role: "review"; readonly status: "done"; readonly result: ReviewResult }
  | { readonly role: "fix"; readonly status: "done"; readonly result: FixResult }
  | { readonly role: "triage"; readonly status: "done"; readonly result: TriageResult }
  | { readonly role: AgentReportRole; readonly status: "blocked"; readonly result: { readonly reason: string } }
);

export function isReportRole(value: unknown): value is AgentReportRole {
  return REPORT_ROLES.some((role) => role === value);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function integerId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function text(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.trim() !== "" && Buffer.byteLength(value) <= bytes && toUSVString(value) === value;
}

function reportText(value: unknown, bytes: number): value is string {
  return text(value, bytes) && !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
}

function commit(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

function parseFindings(value: unknown): ReviewResult["findings"] | undefined {
  if (!Array.isArray(value) || value.length > REPORT_ITEM_LIMIT) return;
  const findings: ReviewResult["findings"] = [];
  for (const item of value) {
    if (!object(item) || !fields(item, Object.hasOwn(item, "location") ? ["severity", "title", "location"] : ["severity", "title"])) return;
    const severity = FINDING_SEVERITIES.find((level) => level === item.severity);
    const { title, location = null } = item;
    if (!severity || !reportText(title, 512) || (location !== null && !reportText(location, 512))) return;
    findings.push({ severity, title, location });
  }
  return findings;
}

/** Validates parsed, byte-bounded JSON and returns a canonical representation for replay detection. */
export function parseAgentReport(value: unknown): AgentReport | undefined {
  if (!object(value) || !fields(value, ["version", "report_id", "run_id", "card_id", "launch_key", "role", "status", "result"])) return;
  const { version, report_id, run_id, card_id, launch_key, role, status, result } = value;
  if (version !== REPORT_VERSION || typeof report_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(report_id) ||
    !integerId(run_id) || !integerId(card_id) || !text(launch_key, 256) || !isReportRole(role)) return;

  const envelope = { version, report_id, run_id, card_id, launch_key } as const;
  if (role === "triage" && (status === "done" || status === "blocked")) {
    return { ...envelope, role, status: "done", result: sanitizeTriageResult(status === "done" ? result : null) };
  }
  if (!object(result)) return;
  if (status === "blocked" && fields(result, ["reason"]) && reportText(result.reason, 2048)) {
    return { ...envelope, role, status, result: { reason: result.reason } };
  }
  if (status !== "done") return;

  if (role === "work") {
    const { pr_number, head_sha, summary } = result;
    if (fields(result, ["pr_number", "head_sha", "summary"]) && integerId(pr_number) && commit(head_sha) && reportText(summary, 2048)) {
      return { ...envelope, role, status, result: { pr_number, head_sha: head_sha.toLowerCase(), summary } };
    }
  } else if (role === "review") {
    const { verdict, reviewed_sha, findings: items } = result;
    if (!fields(result, ["verdict", "reviewed_sha", "findings"]) || (verdict !== "approve" && verdict !== "changes") ||
      !commit(reviewed_sha)) return;
    const findings = parseFindings(items);
    if (findings) return { ...envelope, role, status, result: { verdict, reviewed_sha: reviewed_sha.toLowerCase(), findings } };
  } else if (role === "fix") {
    const { head_sha, addressed } = result;
    if (fields(result, ["head_sha", "addressed"]) && commit(head_sha) && Array.isArray(addressed) &&
      addressed.length <= REPORT_ITEM_LIMIT && addressed.every(integerId) && new Set(addressed).size === addressed.length) {
      return { ...envelope, role, status, result: { head_sha: head_sha.toLowerCase(), addressed: [...addressed].sort((a, b) => a - b) } };
    }
  }
}
