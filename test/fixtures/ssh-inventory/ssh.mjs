#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const args = process.argv.slice(2);
const options = [
  "-F", "/dev/null", "-n", "-T", "-a",
  "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "BatchMode=yes",
  "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=3", "-o", "ConnectionAttempts=1",
];
const [, port, , user, , host, command] = args.slice(options.length);
assert.deepEqual(args, [...options, "-p", port, "-l", user, "--", host, command]);
assert.equal(port, host === "ready.invalid" ? "2222" : "22");
assert.equal(user, "reader");
assert.match(host, /\.invalid$/);

// Match the whole invocation. Reject extra commands before the local Git fixture runs a shell.
const quoted = String.raw`'((?:[^']|'\\'')*)'`;
const invocation = new RegExp("^sh -c " + quoted + " sh " + quoted + "$").exec(command);
assert.ok(invocation);
const [script, argument] = invocation.slice(1).map((word) => word.replaceAll("'\\''", "'"));
const gitChecks = [
  "export LC_ALL=C",
  "command -v git >/dev/null 2>&1 || exit 127",
  "inventory_git() {",
  '  env -i PATH="$PATH" HOME="${HOME-}" LC_ALL=C GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 \\',
  '    GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 git -c core.fsmonitor=false -c trace2.eventTarget= "$@"',
  "}",
  'root=$(inventory_git -C "$1" rev-parse --is-inside-work-tree --is-bare-repository --show-prefix) || exit 42',
  "case \"$root\" in 'true\nfalse') ;;",
  '  "false\ntrue") [ "$(inventory_git -C "$1" rev-parse --git-dir)" = . ] || exit 42 ;;',
  "  *) exit 42 ;; esac",
].join("\n");
const allowed = new Map([
  ["export LC_ALL=C\nexec uptime", "load"],
  ['export LC_ALL=C\nexec df -Pk "$1"', "disk"],
  ["export LC_ALL=C\nunset DOCKER_CONTEXT DOCKER_HOST\n" +
    'exec docker --host "$1" ps --all --format \'{{.ID}}\t{{.Names}}\t{{.State}}\'', "containers"],
  [gitChecks + '\ninventory_git -C "$1" worktree list --porcelain -z', "worktrees"],
  [gitChecks + '\ninventory_git -C "$1" for-each-ref --format="%(refname:lstrip=2)%00%(objectname)%00" refs/heads', "branches"],
]);
// Pin the read-only path probe before allowing it to execute against local fixtures.
const pathProbeHash = "39e65f74378925cc79710449dd6d0afd5301e7400a0d66ae3b9b14fef8df4a9d";
const probe = allowed.get(script) ??
  (createHash("sha256").update(script).digest("hex") === pathProbeHash ? "checkoutPaths" : null);
const paths = probe === "checkoutPaths" ? JSON.parse(argument) : [];
assert.ok(probe, "SSH must run exactly one of the read-only probes");
if (probe === "load") assert.equal(argument, "");
else if (probe === "containers") {
  assert.equal(argument, host === "ready.invalid" ? "unix:///run/example.sock" : "unix:///var/run/docker.sock");
} else if (probe === "checkoutPaths") {
  assert.ok(Array.isArray(paths) && paths.every((path) => path.startsWith("/")));
} else assert.ok(argument.startsWith("/"));

const isGit = probe === "worktrees" || probe === "branches";
if (host === "offline.invalid") {
  console.error("synthetic connection diagnostic");
  process.exitCode = 255;
} else if (host === "timed.invalid" || (host === "limited.invalid" && probe === "load")) {
  await new Promise((resolve) => setTimeout(resolve, 8000));
} else if (host === "limited.invalid" && probe === "disk") {
  process.stderr.write("x".repeat(256 * 1024));
} else if (host === "limited.invalid") {
  process.stdout.write(Buffer.from([0xff]));
} else if ((isGit || probe === "checkoutPaths") && host === "local-fixture.invalid") {
  const result = spawnSync("sh", ["-c", command], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} else if (isGit && host === "partial.invalid") {
  console.error("synthetic missing tool diagnostic");
  process.exitCode = 127;
} else if (probe === "load") {
  console.log(host === "local-fixture.invalid"
    ? "up 3 days, load averages: 0.25 1.00 2.50"
    : "up 3 days, load average: 0.25, 1.00, 2.50");
} else if (probe === "disk") {
  console.log("Filesystem 1024-blocks Used Available Capacity Mounted on");
  console.log(argument === "/"
    ? "/dev/example 1200 700 400 64% /"
    : "/dev/other 600 250 300 46% /data volume");
} else if (probe === "containers") {
  if (host === "partial.invalid") {
    console.error("synthetic socket diagnostic");
    process.exitCode = 1;
  } else if (host === "ready.invalid") {
    console.log("123456789abc\tweb\trunning");
    console.log("abcdef012345\tworker\texited");
  }
} else if (probe === "worktrees") {
  const lock = host === "cleanup-ready.invalid" ? [] : ["locked synthetic reason"];
  const firstBranch = host === "ambiguous.invalid" ? ["branch refs/heads/other", "branch refs/heads/main"]
    : ["branch refs/heads/main"];
  const missing = host === "cleanup-ready.invalid" ? [] : [
    "worktree /data volume/missing", "HEAD " + "b".repeat(40), "branch refs/heads/feature/demo", "prunable", "",
  ];
  process.stdout.write([
    "worktree /data volume/repo", "HEAD " + "a".repeat(40), ...firstBranch, "",
    "worktree /data volume/detached\ncheckout", "HEAD " + "b".repeat(40), "detached", ...lock, "",
    ...missing, "",
  ].join("\0"));
} else if (probe === "branches") {
  process.stdout.write("feature/demo\0" + "b".repeat(40) + "\0\n");
  process.stdout.write("main\0" + "a".repeat(40) + "\0\n");
} else if (probe === "checkoutPaths") {
  console.log(JSON.stringify(paths.map((path, index) => path.endsWith("/missing") ? { path } : {
    path, realPath: path, device: "0:1", inode: String(index + 1), mountId: "1",
    mountPoint: "/", mountRoot: "/", filesystem: "ext4", hasSubmounts: false,
  })));
}
