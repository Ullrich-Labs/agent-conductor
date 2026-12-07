import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { GateAttempt } from "../../src/engine/gate.ts";
import { createGateRunner } from "../../src/pipeline/gate-runner.ts";

export const gateSandboxUnavailable = process.platform === "linux" && spawnSync("/usr/bin/bwrap", [
  "--unshare-all", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
  "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
  "--", "/bin/sh", "-c", "command -v node",
], { env: { PATH: "/usr/local/bin:/usr/bin:/bin" }, stdio: "ignore" }).status === 0
  ? false : "Requires Linux Bubblewrap and Node in the sandbox toolchain";

export const gateRepo = "example/tasks";
const fixtureEmail = "user.email=" + ["fixture", "github.com"].join("@");

export async function gateFixture(t: TestContext, script: string) {
  const root = await mkdtemp(join(tmpdir(), "gate-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mirror = join(root, "repo");
  const tempRoot = join(root, "scratch");
  await Promise.all([mkdir(mirror), mkdir(tempRoot)]);
  const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: mirror, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  git("init", "--quiet", "--initial-branch=main");
  await writeFile(join(mirror, "gate.js"), script);
  git("add", ".");
  git("-c", "user.name=Example", "-c", fixtureEmail, "commit", "--quiet", "-m", "candidate");
  const candidate_sha = git("rev-parse", "HEAD");
  await writeFile(join(mirror, "gate.js"), "process.exit(42);");
  git("add", ".");
  git("-c", "user.name=Example", "-c", fixtureEmail, "commit", "--quiet", "-m", "tip");
  const tip = git("rev-parse", "HEAD");
  const attempt: GateAttempt = {
    id: 1, card_id: 1, pr_number: 1, head_sha: candidate_sha, base_sha: tip, candidate_sha,
    target_branch: "main", state: "running", deadline_at: Date.now() + 10_000, invalidated_at: null,
  };
  return {
    root, mirror, tempRoot, attempt, tip, git,
    runner(timeoutMs: number, args: readonly string[] = []) {
      return createGateRunner({ projects: new Map([[gateRepo, { mirror, command: ["node", "gate.js", ...args] }]]),
        timeoutMs, tempRoot });
    },
  };
}
