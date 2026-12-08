import { JSON_BODY_LIMIT } from "../auth/index.ts";
import { TRIAGE_CATEGORIES } from "../engine/triage.ts";
import { REPORT_ITEM_LIMIT, REPORT_VERSION, type AgentReportRole } from "./report-schema.ts";

const DONE_RESULT = {
  work: "After pushing the commit to the work branch used by the pull request, set result to pr_number (positive integer), head_sha (full pushed commit hash), and summary (up to 2048 UTF-8 bytes). Report blocked if you cannot publish.",
  review: `Set result to verdict (approve or changes), reviewed_sha (full commit hash), and findings
(an array of up to ${REPORT_ITEM_LIMIT} items with severity blocker, major, minor, or nit, a title, and optional location).
Each title or location is at most 512 UTF-8 bytes.`,
  fix: `After pushing the commit to the head branch of the card’s pull request, set result to head_sha (full pushed commit hash) and addressed (up to ${REPORT_ITEM_LIMIT} distinct finding IDs supplied in the task). Report blocked if you cannot publish.`,
  triage: `Set result to category (one of ${TRIAGE_CATEGORIES.join(", ")}), confidence (high, medium or low),
reason and next_step (each one line, at most 400 UTF-8 bytes). Only high confidence can support a classification. Use unknown when the evidence is inconclusive.
Describe the next step for the owner without performing it.`,
} satisfies Record<AgentReportRole, string>;

export const REPORT_COMMAND = `import {readFileSync} from "node:fs";
try {
  const response = await fetch(process.env.APP_REPORT_URL, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: {"Content-Type": "application/json", Authorization: "Bearer " + process.env.APP_REPORT_TOKEN},
    body: readFileSync(0)
  });
  console.log(response.status);
  process.exitCode = response.status === 204 ? 0 : 1;
} catch {
  console.error("Report delivery could not be confirmed.");
  process.exitCode = 1;
}`;

export function reportInstructions(run: {
  readonly run_id: number;
  readonly card_id: number;
  readonly launch_key: string;
  readonly role: AgentReportRole;
}): string {
  const { launch_key } = run;
  const envelope = {
    version: REPORT_VERSION, report_id: "<new lowercase UUID v4>", run_id: run.run_id, card_id: run.card_id,
    launch_key, role: run.role, status: "done", result: {},
  };

  return `Before ending this run, send one JSON report to the app. Use this envelope and keep its run, card, launch key, and role:
${JSON.stringify(envelope)}
Replace the report_id placeholder with a lowercase UUID v4, for example from crypto.randomUUID().
For done, ${DONE_RESULT[run.role]}
If blocked, set status to "blocked" and result to {"reason":"short explanation"} of at most 2048 UTF-8 bytes.
Use only these fields. The body can be at most ${JSON_BODY_LIMIT} UTF-8 bytes. Use a single line for the summary, reason, and titles.
${run.role === "triage" ? "Supply the JSON on stdin to the appended report command."
    : "Save the JSON outside the checkout and set REPORT_FILE to its path. Use the appended report command."}
HTTP 204 confirms receipt. On HTTP 400, fix the report and submit it again.
On HTTP 401, 403, 409, or 410, stop sending. On HTTP 5xx or an unclear reply, retry with the same report and report_id.`;
}
