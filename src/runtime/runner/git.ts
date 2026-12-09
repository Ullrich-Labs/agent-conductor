import { execFile, execFileSync, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync,
  readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { safeCliRef } from "../cli-ssh.ts";

const runGit = promisify(execFile);
const gitOptions = {
  maxBuffer: 16_384, encoding: "utf8",
  env: { PATH: "/usr/bin:/bin", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
} satisfies ExecFileOptionsWithStringEncoding;
const gitProgram = "/usr/bin/git";
const withoutHooks = ["-c", "core.hooksPath=/dev/null"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync(gitProgram, [...withoutHooks, ...args], {
    ...gitOptions, cwd, timeout: 3_000, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

export function checkCheckout(repo: string, base: string, branch?: string): boolean {
  return realpathSync(repo) === repo && safeCliRef(base) &&
    (branch === undefined || (branch !== "HEAD" && safeCliRef(branch)));
}

export function resolveBase(repo: string, base: string, branch?: string): string {
  if (!checkCheckout(repo, base, branch)) throw new Error("Invalid worktree.");
  if (realpathSync(git(repo, "rev-parse", "--show-toplevel")) !== repo) throw new Error("Invalid checkout.");
  const commit = git(repo, "rev-parse", "--verify", "--end-of-options", base + "^{commit}");
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error("Invalid base commit.");
  return commit;
}

export function verifyCodexTrialCheckout(repo: string, commit: string): Buffer {
  const invalid = () => new Error("Codex trial checkout no longer matches the approved README and commit.");
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || realpathSync(repo) !== repo ||
      readdirSync(repo).sort().join("\n") !== ".git\nREADME.md" || !lstatSync(join(repo, ".git")).isDirectory() ||
      resolveBase(repo, "HEAD") !== commit || git(repo, "--no-replace-objects", "cat-file", "commit", commit)
        .split("\n\n", 1)[0].split("\n").some((line) => line.startsWith("parent "))) {
    throw invalid();
  }
  const tree = /^100644 blob ([a-f0-9]+)\tREADME\.md$/.exec(git(repo, "--no-replace-objects", "ls-tree", commit));
  if (!tree) throw invalid();
  const fd = openSync(join(repo, "README.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const readme = fstatSync(fd);
    if (!readme.isFile() || readme.nlink !== 1 || !readme.size || readme.size > 8192) throw invalid();
    const buffer = Buffer.alloc(8193);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, count);
    const object = createHash(commit.length === 40 ? "sha1" : "sha256").update("blob " + bytes.length + "\0").update(bytes);
    if (bytes.length !== readme.size || object.digest("hex") !== tree[1]) throw invalid();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Only the copied file becomes a mount source. Git data stays on the host. */
export function createCodexTrialSnapshot(path: string, bytes: Buffer, expectedSha256: string): void {
  if (!bytes.length || bytes.length > 8192 || createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
    throw new Error("Invalid approved Codex trial README.");
  }
  mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(path, "README.md"), bytes, { flag: "wx", mode: 0o400 });
}

export async function makeWorktree(tree: string, repo: string, commit: string, branch: string | undefined, signal: AbortSignal): Promise<void> {
  if (realpathSync(repo) !== repo) throw new Error("Checkout changed.");
  mkdirSync(tree, { mode: 0o700 });
  mkdirSync(join(tree, "checkout"), { mode: 0o700 });
  mkdirSync(join(tree, "scratch"), { mode: 0o700 });
  const cwd = join(tree, "checkout");
  // Only use Git before handing this fresh checkout to a worker.
  const localGit = (timeout: number, ...args: string[]) =>
    runGit(gitProgram, [...withoutHooks, ...args], { ...gitOptions, cwd, timeout, killSignal: "SIGKILL", signal });
  await localGit(3_000, "init", "--template=", "--object-format=" + (commit.length === 64 ? "sha256" : "sha1"));
  await localGit(20_000, "-c", "protocol.file.allow=always", "-c", "protocol.ext.allow=never",
    "fetch", "--depth=1", "--no-tags", "--no-write-fetch-head", "--", repo, commit);
  await localGit(3_000, "checkout", "--detach", commit);
  if (branch) await localGit(3_000, "switch", "-c", branch);
}
