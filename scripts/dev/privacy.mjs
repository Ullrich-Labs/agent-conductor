import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { containsPrivateName, privateNamePatterns, privacyRules, privacyUrls } from "../../src/privacy-patterns.ts";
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

const privateFile = /(?:^|\/)(?:\.env(?:\.(?!example$)[^/]+)?|id_(?:rsa|ed25519)|[^/]+\.(?:key|p12|pfx))$/i;

function matches(line, privateNames) {
  const issues = new Set(privacyRules.filter(([, pattern]) => pattern.test(line)).map(([label]) => label));
  if (containsPrivateName(line, privateNames)) issues.add("private name or host");
  for (const [value, remainder] of line.matchAll(privacyUrls)) {
    const [authority] = remainder.split(/[/?#]/, 1);
    if (authority.includes("@")) issues.add("credentials in URL");
    const host = URL.parse(value)?.hostname.toLowerCase();
    if (host && !publicHosts.has(host)) issues.add("host outside public allowlist");
  }
  return issues;
}

export function findPrivacyIssues(root, terms = []) {
  const privateNames = privateNamePatterns(terms);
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
