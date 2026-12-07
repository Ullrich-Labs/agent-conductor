import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { previewCleanup } from "../scripts/ops/cleanup-preview.mjs";
import { cleanupFixture } from "./fixtures/ssh-inventory/cleanup.mjs";

function decisions(fixture) {
  const { inventory, evidence, now } = fixture;
  return previewCleanup(inventory, evidence, now);
}

function reasons(report) {
  return Object.fromEntries(report.withheld.map((item) => [item.path ?? item.name ?? item.kind, item.reason]));
}

test("proposes independently provable worktrees and branches with owner approval and evidence", () => {
  const fixture = cleanupFixture();
  const report = decisions(fixture);
  assert.deepEqual(report.repository, { host: fixture.evidence.host, port: 22, path: fixture.evidence.repository });
  assert.deepEqual(report.proposals.map((item) => [item.kind, item.path ?? item.name]), [
    ["worktree", "/data/checkouts/finished"],
    ["worktree", "/data/checkouts/detached"],
    ["branch", "feature/finished"],
  ]);
  for (const item of report.proposals) {
    assert.equal(item.approvalRequired, true);
    assert.equal(item.evidence.activity, "inactive");
    assert.equal(item.evidence.ancestorOfDefault, true);
    assert.equal(item.evidence.protectionChecked, true);
    assert.deepEqual(item.evidence.defaultBranch, fixture.evidence.protection.defaultBranch);
  }
  assert.equal(report.proposals[0].evidence.clean, true);
  assert.equal(report.proposals[2].evidence.checkedOut, false);
  assert.deepEqual(reasons(report), {
    "/data/sample": "primary_worktree",
    "/data/checkouts/release": "protected_branch",
    main: "protected_branch",
    release: "protected_branch",
    "feature/attached": "checked_out",
    "feature/unmerged": "unmerged",
  });
});

test("protects active, dirty, locked, missing and configured worktrees", () => {
  const cases = [
    ["active", ({ evidence }) => { evidence.worktrees[1].activity = "active"; }],
    ["dirty", ({ evidence }) => { evidence.worktrees[1].dirty = true; }],
    ["locked", ({ repo }) => { repo.worktrees.data[1].locked = true; }],
    ["worktree_state_unclear", ({ repo }) => { repo.worktrees.data[1].prunable = true; }],
    ["cleanliness_unknown", ({ evidence }) => { delete evidence.worktrees[1].dirty; }],
    ["active", ({ evidence }) => { evidence.branches[2].activity = "active"; }],
    ["configured_worktree", ({ sample, repo }) => {
      sample.repositories.push({ ...repo, path: repo.worktrees.data[1].path });
    }],
    ["contains_known_checkout", ({ sample, repo }) => {
      sample.repositories.push({ path: repo.worktrees.data[1].path + "/nested" });
    }],
  ];
  for (const [reason, change] of cases) {
    const fixture = cleanupFixture();
    change(fixture);
    const report = decisions(fixture);
    assert.equal(reasons(report)["/data/checkouts/finished"], reason);
    assert.ok(!report.proposals.some(({ path }) => path === "/data/checkouts/finished"));
    assert.ok(report.proposals.some(({ path }) => path === "/data/checkouts/detached"));
  }
});

test("withholds candidates with changed, missing or negative evidence", () => {
  const fixture = cleanupFixture();
  fixture.evidence.worktrees[1].branch = "refs/heads/another";
  fixture.evidence.worktrees[2].head = "d".repeat(40);
  fixture.evidence.branches[3].activity = "active";
  let report = decisions(fixture);
  assert.deepEqual(report.proposals, []);
  assert.equal(reasons(report)["/data/checkouts/finished"], "worktree_evidence_missing_or_changed");
  assert.equal(reasons(report)["/data/checkouts/detached"], "activity_evidence_missing_or_changed");
  assert.equal(reasons(report)["feature/finished"], "active");

  const changedBase = cleanupFixture();
  changedBase.evidence.ancestry[0].baseHead = "d".repeat(40);
  report = decisions(changedBase);
  assert.deepEqual(report.proposals, []);
  assert.equal(reasons(report)["feature/finished"], "ancestry_evidence_missing_or_changed");
  assert.equal(reasons(report)["feature/unmerged"], "unmerged");

  const unmerged = cleanupFixture();
  unmerged.evidence.ancestry[0].isAncestor = false;
  assert.equal(reasons(decisions(unmerged))["/data/checkouts/finished"], "unmerged");
  unmerged.evidence.ancestry = [];
  assert.equal(reasons(decisions(unmerged))["/data/checkouts/finished"], "ancestry_evidence_missing_or_changed");
});

test("declines stale, partial and ambiguous repository inputs", () => {
  const cases = [
    ["inventory_time_missing_or_stale", (fixture) => { fixture.now += 300_000; }],
    ["inventory_time_missing_or_stale", ({ inventory }) => { delete inventory.startedAt; }],
    ["inventory_time_missing_or_stale", ({ inventory, now }) => { inventory.finishedAt = now + 1; }],
    ["evidence_time_missing_or_mismatched", ({ evidence }) => { evidence.inventoryStartedAt--; }],
    ["evidence_time_missing_or_mismatched", ({ evidence, inventory }) => { evidence.observedAt = inventory.finishedAt - 1; }],
    ["host_missing_or_ambiguous", ({ inventory, sample }) => { inventory.hosts.push(sample); }],
    ["git_inventory_incomplete", ({ repo }) => { repo.worktrees.status = "timeout"; }],
    ["git_inventory_incomplete", ({ repo }) => { repo.branches.status = "output_limit"; }],
    ["git_inventory_ambiguous", ({ repo }) => { repo.worktrees.data[1].head = "d".repeat(40); }],
    ["git_inventory_ambiguous", ({ repo }) => { repo.branches.data.push(repo.branches.data[2]); }],
    ["protection_or_default_tip_unverified", ({ evidence }) => { evidence.protection.complete = false; }],
    ["protection_or_default_tip_unverified", ({ evidence }) => { evidence.protection.defaultBranch.head = "d".repeat(40); }],
    ["protection_or_default_tip_unverified", ({ evidence }) => { evidence.protection.protectedBranches = ["release/*"]; }],
    ["activity_or_ancestry_incomplete_or_ambiguous", ({ evidence }) => { evidence.ancestry.push(evidence.ancestry[0]); }],
  ];
  for (const [reason, change] of cases) {
    const fixture = cleanupFixture();
    change(fixture);
    const report = decisions(fixture);
    assert.deepEqual(report.proposals, []);
    assert.deepEqual(report.withheld, [{ kind: "repository", reason }]);
  }
});

test("standalone entry point reads private snapshots and leaves its inputs untouched", (t) => {
  const entry = fileURLToPath(new URL("../scripts/ops/cleanup-preview.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "cleanup-preview-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { inventory, evidence } = cleanupFixture(Date.now());
  const files = [join(dir, "inventory.json"), join(dir, "evidence.json")];
  const serialized = [inventory, evidence].map((data) => JSON.stringify(data));
  files.forEach((file, index) => writeFileSync(file, serialized[index]));

  const result = spawnSync(process.execPath, [entry, ...files], { encoding: "utf8", env: { PATH: "" } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).proposals.length, 3);
  assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), serialized);

  writeFileSync(files[1], '{"private_input":');
  const failure = spawnSync(process.execPath, [entry, ...files], { encoding: "utf8" });
  assert.equal(failure.status, 2);
  assert.equal(failure.stdout, "");
  assert.doesNotMatch(failure.stderr, /private_input/);
});
