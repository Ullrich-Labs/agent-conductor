import { execFile, execFileSync, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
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
