#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const separator = args.indexOf("--");
const [host, command] = args.slice(separator + 1);
assert.equal(separator + 3, args.length);
assert.equal(args[args.indexOf("-F") + 1], "/dev/null");
for (const option of [
  "-n", "-T", "-a", "StrictHostKeyChecking=yes", "UpdateHostKeys=no", "BatchMode=yes",
  "ClearAllForwardings=yes", "ConnectTimeout=3", "ConnectionAttempts=1",
]) {
  assert.ok(args.slice(0, separator).includes(option));
}

const isGit = command.includes('exec git -C "$1"');
if (host === "offline.invalid") {
  console.error("synthetic connection diagnostic");
  process.exitCode = 255;
} else if (host === "limited.invalid" && command.includes("exec uptime")) {
  await new Promise((resolve) => setTimeout(resolve, 8000));
} else if (host === "limited.invalid" && command.includes("exec df")) {
  process.stderr.write("x".repeat(256 * 1024));
} else if (host === "limited.invalid") {
  process.stdout.write(Buffer.from([0xff]));
} else if (isGit && host === "local-fixture.invalid") {
  const result = spawnSync("sh", ["-c", command], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} else if (isGit && host === "partial.invalid") {
  console.error("synthetic missing tool diagnostic");
  process.exitCode = 127;
} else if (command.includes("exec uptime")) {
  console.log(host === "local-fixture.invalid"
    ? "up 3 days, load averages: 0.25 1.00 2.50"
    : "up 3 days, load average: 0.25, 1.00, 2.50");
} else if (command.includes("exec df")) {
  console.log("Filesystem 1024-blocks Used Available Capacity Mounted on");
  console.log(command.endsWith(" sh '/'")
    ? "/dev/example 1200 700 400 64% /"
    : "/dev/other 600 250 300 46% /data volume");
} else if (command.includes("exec docker")) {
  assert.ok(command.includes(" ps --all "));
  if (host === "partial.invalid") {
    console.error("synthetic socket diagnostic");
    process.exitCode = 1;
  } else if (host === "ready.invalid") {
    assert.ok(command.endsWith(" sh 'unix:///run/example.sock'"));
    console.log("123456789abc\tweb\trunning");
    console.log("abcdef012345\tworker\texited");
  }
} else if (command.includes("worktree list --porcelain -z")) {
  const lock = host === "cleanup-ready.invalid" ? [] : ["locked synthetic reason"];
  process.stdout.write([
    "worktree /data volume/repo", "HEAD " + "a".repeat(40), "branch refs/heads/main", "",
    "worktree /data volume/detached\ncheckout", "HEAD " + "b".repeat(40), "detached", ...lock, "",
    "worktree /data volume/missing", "HEAD " + "b".repeat(40), "branch refs/heads/feature/demo", "prunable", "", "",
  ].join("\0"));
} else if (command.includes("for-each-ref")) {
  console.log("feature/demo\t" + "b".repeat(40));
  console.log("main\t" + "a".repeat(40));
} else {
  process.exitCode = 1;
}
