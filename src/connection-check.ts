/** Safe outcomes for read-only provider probes. Provider messages and causes stay out of the app's output. */
export const CHECK_OUTCOMES = ["passed", "unreachable", "credentials_error", "configuration_error", "failed"] as const;
export type CheckOutcome = typeof CHECK_OUTCOMES[number];

export function checkHttpStatus(status: number): CheckOutcome {
  if (status >= 200 && status < 300) return "passed";
  if (status === 401 || status === 403) return "credentials_error";
  if ([408, 502, 503, 504].includes(status)) return "unreachable";
  if (status >= 300 && status < 500 && status !== 429) return "configuration_error";
  return "failed";
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

function isReachabilityError(error: unknown, depth = 0): boolean {
  if (error === null || typeof error !== "object" || depth >= 4) return false;
  const { name, code, cause } = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (name === "TimeoutError" || (typeof code === "string" && NETWORK_CODES.has(code))) return true;
  if (isReachabilityError(cause, depth + 1)) return true;
  return error instanceof AggregateError && error.errors.some((item: unknown) => isReachabilityError(item, depth + 1));
}

export function checkTransportError(error: unknown): CheckOutcome {
  return isReachabilityError(error) ? "unreachable" : "failed";
}
