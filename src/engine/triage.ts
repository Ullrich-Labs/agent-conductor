export const TRIAGE_CATEGORIES = ["change_defect", "flaky_or_infrastructure", "environment", "test_update", "unknown"] as const;
export type TriageCategory = (typeof TRIAGE_CATEGORIES)[number];

export interface TriageResult {
  category: TriageCategory;
  confidence: "high" | "medium" | "low";
  reason: string;
  next_step: string;
}

export function unknownTriage(): TriageResult {
  return {
    category: "unknown", confidence: "low",
    reason: "The triage run did not provide a confident classification.",
    next_step: "Inspect the failed gate evidence before deciding what to do.",
  };
}

function reportLine(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cf}]/u.test(value) || Buffer.byteLength(value) > 400) return;
  return value.trim();
}

/** Canonicalize untrusted advice to the closed result shape. */
export function normalizeTriageResult(value: unknown): TriageResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return unknownTriage();
  const { category, confidence, reason, next_step } = value as Partial<TriageResult>;
  const known = TRIAGE_CATEGORIES.find((candidate) => candidate === category);
  const safeReason = reportLine(reason);
  const safeNext = reportLine(next_step);
  if (Object.keys(value).length !== 4 || !known || confidence !== "high" || !safeReason || !safeNext) return unknownTriage();
  return { category: known, confidence, reason: safeReason, next_step: safeNext };
}
