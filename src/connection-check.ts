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

const BEFORE_SEND_CODES = new Set([
  "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
]);

export function isReachabilityError(error: unknown, phase: "any" | "before_send" = "any", depth = 0): boolean {
  if (error === null || typeof error !== "object" || depth >= 4) return false;
  const { name, code, cause, syscall, message } = error as {
    name?: unknown; code?: unknown; cause?: unknown; syscall?: unknown; message?: unknown;
  };
  const codes = phase === "any" ? NETWORK_CODES : BEFORE_SEND_CODES;
  if (typeof code === "string" && (codes.has(code) || (code === "ETIMEDOUT" && syscall === "connect"))) return true;
  if (code === "ECONNRESET" && (syscall === "connect" ||
      message === "Client network socket disconnected before secure TLS connection was established")) return true;
  if (phase === "any" && name === "TimeoutError") return true;
  if (isReachabilityError(cause, phase, depth + 1)) return true;
  if (!(error instanceof AggregateError) || error.errors.length === 0) return false;
  const check = (item: unknown) => isReachabilityError(item, phase, depth + 1);
  return phase === "before_send" ? error.errors.every(check) : error.errors.some(check);
}

export function checkTransportError(error: unknown): CheckOutcome {
  return isReachabilityError(error) ? "unreachable" : "failed";
}
