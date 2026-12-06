import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendLogEntry } from "../scripts/dev/append-log.mjs";
import { findLogIssues } from "../scripts/dev/check-logs.mjs";

const log = "logs/project.jsonl";
const first = { event: "first", summary: "Original entry" };
const second = { event: "second", summary: "Another entry\nwith a line break" };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "app-log-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  mkdirSync(join(root, "logs"));
  const file = join(root, log);
  const recordCommit = () => {
    git("add", log);
    git("-c", "user.name=Fixture", "-c", "user.email=" + ["fixture", "example.test"].join("@"),
      "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "Record fixture");
    return git("rev-parse", "HEAD");
  };
  return { root, git, file, recordCommit };
}

test("appends one JSON object per line and preserves the original bytes", (t) => {
  const { file } = fixture(t);
  appendLogEntry(file, first);
  const original = readFileSync(file, "utf8");
  appendLogEntry(file, second);
  assert.equal(readFileSync(file, "utf8"), original + JSON.stringify(second) + "\n");
  assert.deepEqual(readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)), [first, second]);
  assert.throws(() => appendLogEntry(file, [second]), /JSON object/);
  writeFileSync(file, original.trimEnd());
  assert.throws(() => appendLogEntry(file, second), /end in a newline/);
  assert.equal(readFileSync(file, "utf8"), original.trimEnd());
});

test("accepts committed, staged and working-tree appends relative to the base", (t) => {
  const { root, git, file, recordCommit } = fixture(t);
  appendLogEntry(file, first);
  const base = recordCommit();
  appendLogEntry(file, second);
  recordCommit();
  appendLogEntry(file, { event: "staged" });
  git("add", log);
  appendLogEntry(file, { event: "working" });
  assert.deepEqual(findLogIssues(root, base), []);
});

test("rejects rewrites, truncated records and deletions in the worktree", (t) => {
  const { root, file, recordCommit } = fixture(t);
  appendLogEntry(file, first);
  recordCommit();
  const original = readFileSync(file);
  writeFileSync(file, JSON.stringify(second) + "\n");
  assert.deepEqual(findLogIssues(root), ['"logs/project.jsonl" (worktree): existing log lines must be preserved']);
  writeFileSync(file, Buffer.concat([original, Buffer.from(JSON.stringify(second))]));
  assert.deepEqual(findLogIssues(root), ['"logs/project.jsonl" (worktree): each appended record must be on a new line ending in a newline']);
  unlinkSync(file);
  assert.deepEqual(findLogIssues(root), ['"logs/project.jsonl" (worktree): existing log lines must be preserved']);
});

test("rejects staged rewrites, staged removals and rewrites committed after the base", (t) => {
  const { root, git, file, recordCommit } = fixture(t);
  appendLogEntry(file, first);
  const base = recordCommit();
  const original = readFileSync(file);
  writeFileSync(file, JSON.stringify(second) + "\n");
  git("add", log);
  writeFileSync(file, original);
  assert.ok(findLogIssues(root).includes('"logs/project.jsonl" (index): existing log lines must be preserved'));

  git("rm", "--cached", "--force", log);
  assert.deepEqual(findLogIssues(root), ['"logs/project.jsonl" (index): existing log lines must be preserved']);

  writeFileSync(file, JSON.stringify(second) + "\n");
  recordCommit();
  assert.deepEqual(findLogIssues(root), []);
  assert.ok(findLogIssues(root, base).includes('"logs/project.jsonl" (index): existing log lines must be preserved'));
});

test("preserves staged lines before the first commit and requires new records to be objects", (t) => {
  const { root, git, file } = fixture(t);
  appendLogEntry(file, first);
  git("add", log);
  const staged = readFileSync(file);
  writeFileSync(file, "");
  assert.deepEqual(findLogIssues(root), ['"logs/project.jsonl" (worktree): existing log lines must be preserved']);
  writeFileSync(file, Buffer.concat([staged, Buffer.from("[]\n")]));
  assert.deepEqual(findLogIssues(root), ['"logs/project.jsonl" (worktree): each appended record must be a JSON object']);
});
