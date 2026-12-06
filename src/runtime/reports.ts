import { createHash } from "node:crypto";
import { createScopedTokenSigner, readJson, type BearerPost } from "../auth/index.ts";
import {
  addFinding, CLOSED_RUN_STATES, getReportReceipt, getRun, getRunByLaunchKey, listPendingReportRuns,
  markRunReportApplied, recordEvent, transaction, writeRunReport,
  type Db, type RunRow,
} from "../db/index.ts";
import type { RunReported } from "../engine/types.ts";
import { isReportRole, parseAgentReport, REPORT_VERSION, type AgentReport } from "./report-schema.ts";

export const REPORT_PATH = "/api/agent/reports";
const REPORT_CREDENTIAL = /^(?:(bridge)\.)?([1-9][0-9]{0,15})\.([\w-]{43})$/;

/** Record credential reuse without storing the bearer. */
export function bridgeReportDigest(value: string): string | undefined {
  if (REPORT_CREDENTIAL.exec(value)?.[1] === "bridge") return createHash("sha256").update(value).digest("hex");
}

function storedResult(report: AgentReport): object {
  return report.status === "blocked" ? { status: "blocked", reason: report.result.reason } : report.result;
}

/** Convert a stored report to the engine fact when the loop consumes it. */
export function reportedFact(report: AgentReport): RunReported {
  const { card_id, launch_key } = report;
  return {
    type: "RunReported",
    card_id,
    launch_key,
    result: storedResult(report),
    findings_recorded: true,
  };
}

function identity(run: RunRow): readonly (number | string)[] {
  return [run.id, run.card_id, run.launch_key, run.kind];
}

function store(db: Db, report: AgentReport, at: number, openOnly: boolean): number {
  return transaction(db, () => {
    const run = getRun(db, report.run_id);
    if (!run || run.card_id !== report.card_id || run.launch_key !== report.launch_key || run.kind !== report.role) {
      return 403;
    }
    const late = CLOSED_RUN_STATES.includes(run.state);
    if (openOnly && late) return 401;
    const hash = createHash("sha256").update(JSON.stringify(report)).digest();
    const receipt = getReportReceipt(db, report.report_id);
    if (receipt) return receipt.id === run.id && hash.equals(receipt.report_hash) ? 204 : 409;
    if (run.report_id !== null || run.state === "reserved") return 409;

    writeRunReport(db, run.id, report.report_id, hash, storedResult(report), late);
    if (!late && report.status === "done" && report.role === "review") {
      for (const finding of report.result.findings) addFinding(db, { ...finding, run_id: run.id }, at);
    }
    recordEvent(db, { kind: late ? "RunReportedLate" : "RunReported", actor: "agent", card_id: run.card_id, run_id: run.id, at });
    return 204;
  });
}

export class InvalidStoredReport extends Error {
  constructor() { super("Stored report is invalid."); }
}

export function readStoredAgentReport(run: RunRow): AgentReport {
  const payload = run.late_report_result ?? run.result;
  if (run.report_id === null || payload === null) throw new InvalidStoredReport();
  const { launch_key } = run;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new InvalidStoredReport();
  }
  const stored = parsed;
  const blocked = typeof stored === "object" && stored !== null && "status" in stored && stored.status === "blocked";
  const report = parseAgentReport({
    version: REPORT_VERSION, report_id: run.report_id, run_id: run.id, card_id: run.card_id,
    launch_key, role: run.kind, status: blocked ? "blocked" : "done",
    result: blocked && "reason" in stored ? { reason: stored.reason } : stored,
  });
  if (!report) throw new InvalidStoredReport();
  return report;
}

/** A validated receipt proves existence independently of the outcome of applying its report. */
export function hasStartReport(run: RunRow): boolean {
  if (run.report_id === null) return false;
  try {
    readStoredAgentReport(run);
    return true;
  } catch (error) {
    if (error instanceof InvalidStoredReport) return false;
    throw error;
  }
}

/** Mount route as the bearerPost of createAuthenticatedHandler. Keep the signing key outside SQLite. */
export function createAgentReports(db: Db, key: Uint8Array, now: () => number = Date.now) {
  const tokens = createScopedTokenSigner(key, "agent-report-v1");
  const bridgeTokens = createScopedTokenSigner(key, "agent-report-bridge-v1");

  function credential(runId: number): string {
    const run = getRun(db, runId);
    if (!run || !isReportRole(run.kind)) throw new Error("Report credential unavailable.");
    return `${run.id}.${tokens.sign(identity(run))}`;
  }

  function bridgeCredential(runId: number): string {
    const run = getRun(db, runId);
    if (!run || !isReportRole(run.kind) || CLOSED_RUN_STATES.includes(run.state)) {
      throw new Error("Report credential unavailable.");
    }
    return `bridge.${run.id}.${bridgeTokens.sign(identity(run))}`;
  }

  function authenticate(token: string) {
    const match = REPORT_CREDENTIAL.exec(token);
    if (!match) return;
    const [, prefix, rawId, signature] = match;
    const id = Number(rawId);
    if (!Number.isSafeInteger(id)) return;
    const run = getRun(db, id);
    if (!run || !isReportRole(run.kind)) return;
    if (prefix && CLOSED_RUN_STATES.includes(run.state)) return;
    const signer = prefix ? bridgeTokens : tokens;
    if (signer.verifies(identity(run), signature)) return { id, scope: prefix ? "bridge" : "report" };
  }

  const route: BearerPost = {
    path: REPORT_PATH,
    authenticate,
    async handle(req, res, principal) {
      const report = parseAgentReport(await readJson(req));
      if (!report) return void res.writeHead(400).end();
      if (report.run_id !== principal.id) return void res.writeHead(403).end();
      res.writeHead(store(db, report, now(), principal.scope === "bridge")).end();
    },
  };

  function result(launchKey: string): AgentReport | undefined {
    const run = getRunByLaunchKey(db, launchKey);
    return run && run.report_id !== null ? readStoredAgentReport(run) : undefined;
  }

  function pending(): AgentReport[] {
    return listPendingReportRuns(db).map(readStoredAgentReport);
  }

  function markApplied(reportId: string, at: number = now()): boolean {
    return markRunReportApplied(db, reportId, at);
  }

  return { credential, bridgeCredential, route, result, pending, markApplied };
}
