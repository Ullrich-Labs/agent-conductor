export const privacyRules = [
  ["email address", /[\w.!#$%&'*+/=?^{}|~-]+@(?:[a-z0-9-]+\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})(?![a-z0-9-]|\.[a-z0-9-])/i],
  ["personal path", /(?:\/(?:home|Users)\/|[a-z]:\\Users\\|\/root\/)[\w.-]+/i],
  ["private host name", /\b(?:[a-z0-9-]+\.)+(?:internal|local|lan|corp|private|home\.arpa)\b|\b(?:[a-z0-9]+-)*(?:srv|vm|host)-\d{2,}\b/i],
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["access key or token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:sk-|npm_|xox[baprs]-)[A-Za-z0-9_-]{20,})\b/],
  ["access key or token", /\b(?:gl(?:pat|rt|dt|cbt)-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])/],
  ["credential assignment", /(?<![\w-])(?:[a-z][\w-]*[_-])?(?:token|secret|password|key|apikey|accesstoken|authtoken|clientsecret)\b["']?\s*[:=]\s*(?:"[^"]{12,}"|'[^']{12,}'|[^\s"'$<>{},;[\]\x60]{12,})/i],
] as const;
export const privacyUrls = /\b[a-z][a-z0-9+.-]*:\/\/([^\s"'<>\\)}\x60]+)/gi;

function normalize(value: string) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function patternFor(term: string) {
  const value = normalize(term).split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s._-]+");
  return new RegExp("(?<![\\p{L}\\p{N}])" + value + "(?![\\p{L}\\p{N}])", "u");
}

export function privateNamePatterns(terms: readonly string[]): RegExp[] {
  return terms.map((term) => term.trim()).filter(Boolean).map(patternFor);
}

export function containsPrivateName(line: string, patterns: readonly RegExp[]): boolean {
  const normalized = normalize(line);
  return patterns.some((pattern) => pattern.test(normalized));
}
