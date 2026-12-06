import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findPrivacyIssues, localPrivacyTerms } from "../scripts/dev/privacy.mjs";

function createRepository(t) {
  const root = mkdtempSync(join(tmpdir(), "app-privacy-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  return root;
}

test("finds private material in tracked and new files without printing its values", (t) => {
  const root = createRepository(t);
  const person = "Sample Operator";
  const email = ["contact", "example.com"].join("@");
  const personalPath = ["", "home", "sample", "projects"].join("/");
  const privateHost = ["worker", "internal"].join(".");
  const pretendKey = "ghp_" + "a".repeat(36);
  const url = ["https:", "", privateHost].join("/");
  const checkout = "tracked.md";
  writeFileSync(join(root, checkout), [person, email, personalPath, privateHost, pretendKey, url].join("\n"));
  execFileSync("git", ["add", checkout], { cwd: root });
  writeFileSync(join(root, email), "example text");
  symlinkSync(person.replace(" ", "-"), join(root, "shortcut"));

  assert.deepEqual(findPrivacyIssues(root, [person]), [
    "file path withheld: email address",
    '"shortcut":1: private name or host',
    '"tracked.md":1: private name or host',
    '"tracked.md":2: email address',
    '"tracked.md":3: personal path',
    '"tracked.md":4: private host name',
    '"tracked.md":5: access key or token',
    '"tracked.md":6: private host name',
    '"tracked.md":6: host outside public allowlist',
  ]);
});

test("allows public references, npm versions, ignored files and example environment files", (t) => {
  const root = createRepository(t);
  writeFileSync(join(root, ".gitignore"), ".env\n");
  writeFileSync(join(root, ".env"), "PASSWORD=" + "relative-example");
  writeFileSync(join(root, ".env.example"), "PASSWORD=\n");
  writeFileSync(join(root, "new.md"), "See https://github.com/ for project links.\nInstall better-sqlite3@13.2.0.\n");
  assert.deepEqual(findPrivacyIssues(root), []);
});

test("detects credentials in arbitrary URL schemes, token formats and secret assignments", (t) => {
  const root = createRepository(t);
  const authority = ["sample", "syntheticvalue"].join(":") + "@github.com";
  const schemes = ["postgresql", "custom+proto.v2", "file"];
  const credentialUrls = schemes.map((scheme) => scheme + "://" + authority);
  const tokens = ["glpat-", "AIza", "sk_live_"].map((prefix) => prefix + "x".repeat(35));
  const assignmentKeys = ["GITLAB_TOKEN", "BUILD_TOKEN", "APP_SECRET", "DB_PASSWORD", "SIGNING_KEY"];
  const assignments = assignmentKeys.map((key, index) => key + " = " + (index ? '"synthetic value long enough"' : tokens[0]));
  const lines = [...credentialUrls, ...tokens, ...assignments, "https://github.com/path/@owner"];
  writeFileSync(join(root, "sample.txt"), lines.join("\n"));

  const problems = findPrivacyIssues(root);
  for (const [start, count, rule] of [
    [1, schemes.length, "credentials in URL"],
    [schemes.length + 1, tokens.length, "access key or token"],
    [schemes.length + tokens.length + 1, assignments.length, "credential assignment"],
  ]) {
    for (let index = start; index < start + count; index++) {
      assert.ok(problems.includes('"sample.txt":' + index + ": " + rule));
    }
  }
  assert.ok(!problems.some((problem) => problem.startsWith('"sample.txt":' + lines.length + ":")));
  for (const value of [authority, ...tokens, "synthetic value long enough"]) {
    assert.ok(!problems.join("\n").includes(value));
  }
});

test("checks single-word Git authors and single-label hosts without leaking their values", (t) => {
  const root = createRepository(t);
  const author = "FixtureAuthor";
  const host = "FixtureHost";
  execFileSync("git", ["config", "user.name", author], { cwd: root });
  writeFileSync(join(root, "notes.txt"), [author.toUpperCase(), host.toLowerCase(), author + "Suffix", "Prefix" + host].join("\n"));
  writeFileSync(join(root, host + ".txt"), "fixture content");

  assert.deepEqual(findPrivacyIssues(root, localPrivacyTerms(root, host)), [
    "file path withheld: private name or host",
    '"notes.txt":1: private name or host',
    '"notes.txt":2: private name or host',
  ]);
});

test("scans a directory link without following it to read old tracked paths", (t) => {
  const root = createRepository(t);
  const link = join(root, "folder");
  const target = join(root, "ignored");
  mkdirSync(link);
  const file = "note.txt";
  writeFileSync(join(link, file), ["contact", "example.com"].join("@"));
  execFileSync("git", ["add", "folder"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "ignored/\n");
  renameSync(link, target);
  symlinkSync("ignored", link, "dir");

  assert.deepEqual(findPrivacyIssues(root), []);
});
