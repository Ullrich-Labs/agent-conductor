type RefusalCode = "config-path" | "live-disabled" | "approval-missing" | "approval-mismatch" |
  "operator-missing" | "operator-digest" | "runtime-integrity" | "rehearsal-evidence" | "executable-digest" |
  "checkout-digest" | "provider-routes" | "known-host-entry" | "known-host-key-format" | "ssh-key-rotated" |
  "report-identity" | "report-exists" | "attempts-exhausted" | "resolver-mismatch" | "firewall-mismatch" | "namespaces" |
  "dns-pin-mismatch" | "preflight-required";

/** Only these fixed reasons may cross the operator CLI's private diagnostics boundary. */
export class CodexTrialRefusal extends Error {
  readonly code: RefusalCode;

  constructor(code: RefusalCode, message: string = code) {
    super(message);
    this.code = code;
  }
}
