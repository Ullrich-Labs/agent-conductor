import { hostname } from "node:os";
import { stripVTControlCharacters, toUSVString } from "node:util";
import { containsPrivateName, privateNamePatterns, privacyRules, privacyUrls } from "./privacy-patterns.ts";

import { normalizeTriageResult, unknownTriage, type TriageResult } from "./engine/triage.ts";

const REDACTED = "[redacted]";
const MAX_LINE = 800;
const MAX_EXCERPT = 3_200;
const MAX_TESTS = 12;
const MAX_TEST_NAME = 160;
const LOCAL_HOST = hostname();
const CREDENTIAL_ASSIGNMENT = /(?<![\w-])(?:PGPASSWORD|PASSWORD|[a-z_][\w-]*[_-](?:TOKEN|SECRET|KEY|PASSWORD))["']?\s*=/i;
const CREDENTIAL_FLAG = /(?:^|[\s'"])(?:--(?:password|passwd|token|secret|api-key|user)(?=[\s=]|$))|\bcurl\b.*\s-u(?!-)/i;
const AUTH_HEADER = /(?:^|[^a-z0-9])(?:authorization|bearer|password|passwd|secret|token|credentials?|cookie|api[_ -]?key|private[_ -]?key|clientsecret|accesstoken)\b["']?\s*[:= ]\s*\S/i;
const AUTH_VALUE = /\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:bridge\.)?\d+\.[\w-]{43})\b/;
const URL_USERINFO = /(?:^|[\s"'(=])(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s/@"'<>]+@/i;

function privateTerms() {
  return privateNamePatterns([LOCAL_HOST, ...(process.env.PRIVACY_DENYLIST ?? "").split("\n")]);
}

export function hasPrivateKeyMaterial(value: string): boolean {
  return /-----BEGIN [^\n]*PRIVATE KEY/.test(stripVTControlCharacters(value));
}

function redactLine(value: string, privateNames: readonly RegExp[]): string {
  const line = toUSVString(stripVTControlCharacters(value).replace(/\s/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "")).trim();
  if (line.length > MAX_LINE || containsPrivateName(line, privateNames) ||
    privacyRules.some(([, pattern]) => pattern.test(line)) ||
    CREDENTIAL_ASSIGNMENT.test(line) || CREDENTIAL_FLAG.test(line) || AUTH_HEADER.test(line) ||
    AUTH_VALUE.test(line) || URL_USERINFO.test(line)) return REDACTED;
  return line.replace(privacyUrls, REDACTED)
    .replace(/(?:\b[A-Z]:[\\/]|\\\\)[^\s"'<>|,;)]+|(?<![\w./-])(?:~?\/)[^\s"'<>|,;)]+/gi, REDACTED);
}

export function safeGateReason(reason: string | undefined, privateNames = privateTerms()): string | undefined {
  if (!reason) return;
  const safe = redactLine(reason, privateNames);
  return safe && safe !== REDACTED ? safe : undefined;
}

/** Bounded text retained from a failed runner. Drop whole lines before bounding their contents. */
export function gateFailureEvidence(output: string, testNames: readonly string[] = []): { failing_tests: string[]; log_excerpt: string } | undefined {
  if (hasPrivateKeyMaterial(output)) return;
  const privateNames = privateTerms();
  const redact = (line: string) => redactLine(line, privateNames);
  const lines = output.split(/\r?\n/).map(redact).filter(Boolean);
  const detected = lines.flatMap((line) => {
    const name = /^(?:not ok\s+\d+(?:\s+-)?\s+|FAIL(?:ED)?\s+|[✖×]\s+)(.+)$/.exec(line)?.[1]?.split(/\s+#\s|\s+-\s+/, 1)[0];
    return name ? [name] : [];
  });
  const failing_tests = [...new Set([...testNames.slice(0, MAX_TESTS).map(redact), ...detected]
    .filter((name) => name && Buffer.byteLength(name) <= MAX_TEST_NAME && !name.includes(REDACTED)))].slice(-MAX_TESTS);
  const excerpt: string[] = [];
  let bytes = 0;
  for (const line of lines.reverse()) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > MAX_EXCERPT) break;
    excerpt.push(line);
  }
  const log_excerpt = excerpt.reverse().join("\n");
  return failing_tests.length || log_excerpt ? { failing_tests, log_excerpt } : undefined;
}

/** Apply privacy rules before accepting or publishing an otherwise valid report. */
export function sanitizeTriageResult(value: unknown): TriageResult {
  const result = normalizeTriageResult(value);
  if (result.confidence !== "high") return result;
  const privateNames = privateTerms();
  const reason = safeGateReason(result.reason, privateNames);
  const next_step = safeGateReason(result.next_step, privateNames);
  if (!reason || !next_step) return unknownTriage();
  return { ...result, reason, next_step };
}
