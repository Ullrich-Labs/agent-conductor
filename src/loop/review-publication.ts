import { readFileSync } from "node:fs";
import { FINDING_SEVERITIES } from "../db/enums.ts";
import type { ReviewResult } from "../engine/types.ts";

const { name: brand } = JSON.parse(readFileSync(new URL("../../config/brand.json", import.meta.url), "utf8")) as { name: string };
const SUMMARY_LIMIT = 8;

/** Render report fields as literal text so findings cannot introduce mentions, links or markers. */
function literal(value: string): string {
  const text = value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

export function reviewSummary({ verdict, reviewed_sha, findings }: ReviewResult): string {
  const ordered = FINDING_SEVERITIES.flatMap((severity) => findings.filter((finding) => finding.severity === severity));
  return [
    `**${brand} agent review**`,
    `**Verdict:** ${verdict === "approve" ? "Approved" : "Changes requested"}`,
    `**Reviewed commit:** \`${reviewed_sha}\``,
    ...(ordered.length ? [
      "",
      ...ordered.slice(0, SUMMARY_LIMIT).map(({ severity, title, location }) =>
        `- **${severity}** ${literal(title)}${location ? ` at ${literal(location)}` : ""}`),
      ...(ordered.length > SUMMARY_LIMIT ? [`- ${ordered.length - SUMMARY_LIMIT} more findings in the app.`] : []),
    ] : ["", "No findings reported."]),
  ].join("\n");
}
