import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRepositoryText, repositoryFiles } from "./repository-files.mjs";

// Public references used by the project and its package lock.
const publicHosts = new Set([
  "api.github.com",
  "eslint.org",
  "github.com",
  "opencollective.com",
  "registry.npmjs.org",
  "typescript-eslint.io",
  "www.apache.org",
]);

const rules = [
  ["email address", /[\w.!#$%&'*+/=?^{}|~-]+@(?:[a-z0-9-]+\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})(?![a-z0-9-]|\.[a-z0-9-])/i],
  ["personal path", /(?:\/(?:home|Users)\/|[a-z]:\\Users\\|\/root\/)[\w.-]+/i],
  ["private host name", /\b(?:[a-z0-9-]+\.)+(?:internal|local|lan|corp|private|home\.arpa)\b|\b(?:[a-z0-9]+-)*(?:srv|vm|host)-\d{2,}\b/i],
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["access key or token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:sk-|npm_|xox[baprs]-)[A-Za-z0-9_-]{20,})\b/],
  ["access key or token", /\b(?:gl(?:pat|rt|dt|cbt)-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])/],
  ["credential assignment", /(?<![\w-])(?:[a-z][\w-]*[_-])?(?:token|secret|password|key|apikey|accesstoken|authtoken|clientsecret)\b["']?\s*[:=]\s*(?:"[^"]{12,}"|'[^']{12,}'|[^\s"'$<>{},;[\]\x60]{12,})/i],
];
const urls = /\b[a-z][a-z0-9+.-]*:\/\/([^\s"'<>\\)}\x60]+)/gi;
const privateFile = /(?:^|\/)(?:\.env(?:\.(?!example$)[^/]+)?|id_(?:rsa|ed25519)|[^/]+\.(?:key|p12|pfx))$/i;

function normalize(value) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function patternFor(term) {
  const value = normalize(term).split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s._-]+");
  return new RegExp("(?<![\\p{L}\\p{N}])" + value + "(?![\\p{L}\\p{N}])", "u");
}

function matches(line, privateNames) {
  const issues = new Set(rules.filter(([, pattern]) => pattern.test(line)).map(([label]) => label));
  if (privateNames.some((pattern) => pattern.test(normalize(line)))) issues.add("private name or host");
  for (const [value, remainder] of line.matchAll(urls)) {
    const [authority] = remainder.split(/[/?#]/, 1);
    if (authority.includes("@")) issues.add("credentials in URL");
    const host = URL.parse(value)?.hostname.toLowerCase();
    if (host && !publicHosts.has(host)) issues.add("host outside public allowlist");
  }
  return issues;
}

export function findPrivacyIssues(root, terms = []) {
  const privateNames = terms.map((term) => term.trim()).filter(Boolean).map(patternFor);
  const problems = [];
  for (const file of repositoryFiles(root)) {
    const pathIssues = matches(file, privateNames);
    if (privateFile.test(file)) pathIssues.add("credential file");
    for (const issue of pathIssues) problems.push("file path withheld: " + issue);

    const contents = readRepositoryText(root, file);
    if (contents === null) continue;
    const location = pathIssues.size ? "file path withheld" : JSON.stringify(file);
    contents.split("\n").forEach((line, index) => {
      for (const issue of matches(line, privateNames)) {
        problems.push(location + ":" + (index + 1) + ": " + issue);
      }
    });
  }
  return problems;
}

export function localPrivacyTerms(root, host = hostname()) {
  const author = spawnSync("git", ["config", "--get", "user.name"], { cwd: root, encoding: "utf8" }).stdout?.trim();
  return [author ?? "", host];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const terms = (process.env.PRIVACY_DENYLIST ?? "").split("\n");
  const problems = findPrivacyIssues(root, [...terms, ...localPrivacyTerms(root)]);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("privacy scan passed");
  }
}
