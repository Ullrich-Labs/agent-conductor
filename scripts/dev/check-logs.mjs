import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repositoryFiles } from "./repository-files.mjs";

const logPath = /^logs\/[^/]+\.jsonl$/;
const empty = Buffer.alloc(0);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function git(root, args) {
  return execFileSync("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
}

function logBlobs(root, args) {
  const blobs = new Map();
  for (const record of git(root, args).toString().split("\0").filter(Boolean)) {
    const separator = record.indexOf("\t");
    const file = record.slice(separator + 1);
    if (!logPath.test(file)) continue;
    const [mode, hash, stage = "0"] = record.slice(0, separator).split(" ");
    const regular = (mode === "100644" || mode === "100755") && stage === "0";
    blobs.set(file, regular ? git(root, ["cat-file", "blob", hash]) : null);
  }
  return blobs;
}

function worktreeLog(root, file) {
  if (!lstatSync(join(root, "logs"), { throwIfNoEntry: false })?.isDirectory()) return null;
  const path = join(root, file);
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path) : null;
}

function appendProblem(before, after) {
  if (!before || !after || !after.subarray(0, before.length).equals(before)) {
    return "existing log lines must be preserved";
  }
  const appended = after.subarray(before.length);
  if (!appended.length) return undefined;
  if ((before.length && before.at(-1) !== 10) || appended.at(-1) !== 10) {
    return "each appended record must be on a new line ending in a newline";
  }
  try {
    for (const line of utf8.decode(appended).slice(0, -1).split("\n")) {
      const entry = JSON.parse(line);
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return "each appended record must be a JSON object";
      }
    }
  } catch {
    return "each appended record must be a UTF-8 JSON object";
  }
}

export function findLogIssues(root, baseRef = "HEAD") {
  const revision = baseRef + "^{tree}";
  const probe = spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", revision], {
    cwd: root,
    encoding: "utf8",
  });
  if (probe.status !== 0 && !(baseRef === "HEAD" && probe.status === 1)) {
    throw new Error("Cannot resolve the log check base revision");
  }
  const base = probe.status === 0 ? logBlobs(root, [
    "ls-tree", "-r", "-z", "--full-tree", "--format=%(objectmode) %(objectname)%x09%(path)",
    probe.stdout.trim(), "--", "logs/",
  ]) : new Map();
  const index = logBlobs(root, [
    "ls-files", "-z", "--format=%(objectmode) %(objectname) %(stage)%x09%(path)", "--", "logs/",
  ]);
  const files = new Set([...base.keys(), ...index.keys(), ...repositoryFiles(root).filter((file) => logPath.test(file))]);
  const problems = [];

  for (const file of files) {
    const previous = base.has(file) ? base.get(file) : empty;
    if (base.has(file) || index.has(file)) {
      const stagedProblem = appendProblem(previous, index.get(file));
      if (stagedProblem) problems.push(JSON.stringify(file) + " (index): " + stagedProblem);
    }
    const indexed = index.has(file) ? index.get(file) : previous;
    const workingProblem = appendProblem(indexed, worktreeLog(root, file));
    if (workingProblem) problems.push(JSON.stringify(file) + " (worktree): " + workingProblem);
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const revision = process.env.LOG_BASE_REF;
  const problems = findLogIssues(root, revision && !/^0+$/.test(revision) ? revision : "HEAD");
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("append-only log check passed");
  }
}
